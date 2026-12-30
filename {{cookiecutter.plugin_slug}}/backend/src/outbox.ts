// The example of a used service: this plugin sends test messages to applications that receive email.
//
// It uses the platform interface fp.mail.receiver with `"providers": "many"`, so an administrator chooses among all
// applications that provide it. The pattern for every call without a member:
//
// 1. The page finds the providers and their destinations, and an administrator requests a grant there. The grant
//    works only after it is confirmed in the Administrative Shell.
// 2. A message is stored first and sent by a worker, so nothing is lost when the other application is away.
// 3. The same message keeps the same deliveryId, so repeating it after a lost answer has one effect.
//
// The plugin starts, stays healthy and keeps its work when no provider exists or answers.

import type { SQL } from "bun";
import { createHash } from "node:crypto";
import { type Authority, UUID, member } from "./auth";
import { Fault, body } from "./fault";
import { validate } from "./greeting";
import { PLUGIN } from "./plugin";
import { type Answer, type GrantState, ServiceError, type Services, strictObject } from "./services";

const INTERFACE = "fp.mail.receiver";
const MAJOR = 1;
export const WORKERS = 2;
const IDLE_MS = 2000;
// Longer than one call can take, so that a second worker never repeats a call that still runs.
const CLAIM_SECONDS = 60;
const MAX_PAUSE = 86400;
const CODE = /^[A-Z][A-Z_]{0,63}$/; // As in the contract. PostgreSQL could not store every text.

export interface Message {
  organization: string;
  id: string;
  grant_id: string;
  body: string;
  created_at: Date;
  attempts: number;
}

/** The request body, the same for every attempt. */
export function delivery(message: Message): Uint8Array {
  return Buffer.from(JSON.stringify({
    deliveryId: message.id, contentDigest: createHash("sha256").update(message.body).digest("hex"),
    messageId: message.id, routeId: message.grant_id, routeRevision: 1,
    receivedAt: message.created_at.toISOString(), test: true, hops: 0,
    envelope: { routedAddress: "example@plugin.invalid" }, headers: { subject: "Test message" },
    security: { senderVerified: false, checks: [] },
    text: { value: message.body, bytes: Buffer.byteLength(message.body) }, attachments: [], attachmentsOmitted: false,
  }));
}

type State = "accepted" | "failed" | "held" | "queued";

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** The new state and code for an answer of the provider. */
export function outcome(message: string, status: number, value: unknown): [State, string | null] {
  const given = field(value, "code");
  const code = typeof given === "string" && CODE.test(given) ? given : "UNEXPECTED_ANSWER";
  const disposition = field(value, "disposition");
  if (status === 200 && field(value, "deliveryId") === message
      && (disposition === "accepted" || disposition === "already-accepted")) {
    return ["accepted", null];
  }
  if (status === 409 || status === 422) return ["failed", code];
  return [status === 404 ? "held" : "queued", code];
}

/** The pause in seconds that the provider asked for, in the body or the header, or 0. */
export function askedPause(header: string | undefined, value: unknown): number {
  const seconds = field(value, "retryAfterSeconds");
  return Math.min(MAX_PAUSE, Math.max(
    header !== undefined && /^\d{1,9}$/.test(header) ? Number(header) : 0,
    typeof seconds === "number" && Number.isInteger(seconds) ? seconds : 0));
}

export interface Outcome {
  state: State;
  code: string | null;
  pause: number;
  /** The provider may have stored the message although nobody knows. */
  uncertain: boolean;
}

/** What one attempt means: the new state, a code, and the pause before the next attempt. */
export function concluded(services: Pick<Services, "retryPause">, message: Message, result: Answer | ServiceError): Outcome {
  if (result instanceof ServiceError) {
    // A decision is final, except that a requested grant can still be confirmed. After anything else, also after a lost
    // answer, this interface allows a repeat with the same deliveryId.
    return {
      state: result.kind === "refused" && result.code !== "NOT_CONFIRMED" ? "held" : "queued", code: result.code,
      pause: services.retryPause(message.attempts, result), uncertain: result.kind === "unknown",
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(result.body));
  } catch {
    value = null;
  }
  const [state, code] = outcome(message.id, result.status, value);
  return {
    state, code, pause: Math.max(services.retryPause(message.attempts), askedPause(result.retryAfter, value)),
    uncertain: code === "UNEXPECTED_ANSWER",
  };
}

/**
 * Take one due message, send it and store the result. False when there is none.
 * A message that is still marked as being sent had an attempt without a stored result, so it may have arrived.
 */
async function step(db: SQL, services: Services): Promise<boolean> {
  const [message] = await db<Message[]>`
    UPDATE outbox SET attempts = attempts + 1, sending = true, uncertain = uncertain OR sending,
        due_at = clock_timestamp() + make_interval(secs => ${CLAIM_SECONDS}::float8)
    WHERE (organization, id) = (SELECT organization, id FROM outbox
        WHERE state = 'queued' AND due_at <= clock_timestamp()
        ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING organization, id, grant_id, body, created_at, attempts`;
  if (!message) return false;
  let answer: Answer | ServiceError;
  try {
    answer = await services.call(message.grant_id,
      { method: "POST", operation: "/deliveries", body: delivery(message), contentType: "application/json" });
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    answer = error;
  }
  const result = concluded(services, message, answer);
  // Nothing is given up without a person: after its time, a message is held.
  await db`
    UPDATE outbox SET
        state = CASE WHEN ${result.state}::text = 'queued' AND try_until < clock_timestamp() THEN 'held' ELSE ${result.state}::text END,
        code = ${result.code}::text, due_at = clock_timestamp() + make_interval(secs => ${result.pause}::float8),
        sending = false, uncertain = ${result.state}::text <> 'accepted' AND (uncertain OR ${result.uncertain}::boolean)
    WHERE organization = ${message.organization} AND id = ${message.id}::uuid AND attempts = ${message.attempts}::int`;
  return true;
}

/** Send due messages until the plugin stops. A failure here never stops the plugin. */
export async function work(db: SQL, services: Services): Promise<never> {
  for (;;) {
    try {
      if (await step(db, services)) continue;
    } catch (error) {
      console.warn(`sending failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    await Bun.sleep(IDLE_MS);
  }
}

/**
 * The state of a grant now. A grant for anything else than this provider and destination counts as unknown:
 * the ID came from a page, and an ID alone says nothing about what the grant is for.
 */
export async function grantState(services: Pick<Services, "grantStates">, grant: string, provider: string, destination: string)
  : Promise<{ state: GrantState; reason: string | null }> {
  const [found] = (await services.grantStates([grant])).grants;
  const target = found?.target;
  // Every grant has the direction "call". Compare its directions too if your plugin needs "return".
  if (!found || !target || target.consumer !== PLUGIN || target.provider !== provider || target.interface !== INTERFACE
      || target.major !== MAJOR || target.destinationId !== destination) {
    return { state: "unknown", reason: "GRANT_UNKNOWN" };
  }
  return { state: found.state, reason: found.reason ?? null };
}

interface Connection {
  grant_id: string;
  provider: string;
  destination: string;
}

interface Listed {
  id: string;
  body: string;
  state: string;
  code: string | null;
  attempts: number;
  uncertain: boolean;
}

/**
 * The organization's connection, with the state of its grant now, the messages that wait for a
 * person (the oldest first), and the newest others.
 */
export async function overview(db: SQL, authority: Authority, services: Services, request: Request): Promise<Response> {
  const who = await member(authority, request.headers);
  const [chosen] = await db<Connection[]>`
    SELECT grant_id, provider, destination FROM connection WHERE organization = ${who.organization}`;
  let connection = null;
  if (chosen) {
    const { provider, destination } = chosen;
    let now: { state: GrantState | null; reason: string | null };
    try {
      now = await grantState(services, chosen.grant_id, provider, destination);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      now = { state: null, reason: error.code }; // Says nothing about the grant.
    }
    connection = { provider, destination, ...now };
  }
  const rows = await db<Listed[]>`
    (SELECT id, body, state, code, attempts, uncertain FROM outbox
         WHERE organization = ${who.organization} AND state = 'held' ORDER BY created_at, id LIMIT 100)
    UNION ALL
    (SELECT id, body, state, code, attempts, uncertain FROM outbox
         WHERE organization = ${who.organization} AND state <> 'held' ORDER BY created_at DESC, id LIMIT 20)`;
  return Response.json({
    connection,
    messages: rows.map(({ body: text, uncertain, ...row }) => ({ ...row, text, mayHaveArrived: uncertain })),
  });
}

/**
 * Remember which grant the organization uses. The grant is the authority; this is only the choice, and it decides
 * which application receives the organization's new messages. In your plugin, give it its own route and permission if
 * not every member may choose (skill add-permission).
 */
export async function connect(db: SQL, authority: Authority, services: Services, request: Request): Promise<Response> {
  const who = await member(authority, request.headers);
  const { grantId, provider, destination } = strictObject(await body(request), "grantId", "provider", "destination");
  const printable = /^[ -~]{1,128}$/;
  if (typeof grantId !== "string" || !UUID.test(grantId) || typeof provider !== "string" || !printable.test(provider)
      || typeof destination !== "string" || !printable.test(destination)) {
    throw new Fault("INVALID_REQUEST");
  }
  let now: Awaited<ReturnType<typeof grantState>>;
  try {
    now = await grantState(services, grantId.toLowerCase(), provider, destination);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    console.warn(`the state of a grant is unavailable: ${error.kind} ${error.code}`);
    throw new Fault("UNAVAILABLE");
  }
  if (now.state === "unknown" || now.state === "withdrawn") throw new Fault("INVALID_REQUEST");
  await db`
    INSERT INTO connection (organization, grant_id, provider, destination)
    VALUES (${who.organization}, ${grantId}::uuid, ${provider}, ${destination})
    ON CONFLICT (organization) DO UPDATE SET grant_id = EXCLUDED.grant_id, provider = EXCLUDED.provider,
        destination = EXCLUDED.destination`;
  return Response.json({ provider, destination, ...now });
}

function identifier(message: string): string {
  if (!UUID.test(message)) throw new Fault("INVALID_REQUEST");
  return message.toLowerCase();
}

/** Store one message for sending. The page chooses the ID, so repeating the request sends nothing twice. */
export async function submit(db: SQL, authority: Authority, request: Request, message: string): Promise<Response> {
  const who = await member(authority, request.headers);
  const id = identifier(message);
  const given = strictObject(await body(request), "text").text;
  // Half of a surrogate pair would be stored as another character.
  if (typeof given !== "string" || !given.isWellFormed()) throw new Fault("INVALID_REQUEST");
  const text = validate(given);
  // The message keeps the grant of this moment. A later choice never redirects a waiting message.
  await db`
    INSERT INTO outbox (organization, id, grant_id, body)
    SELECT organization, ${id}::uuid, grant_id, ${text}::text FROM connection WHERE organization = ${who.organization}
    ON CONFLICT (organization, id) DO NOTHING`;
  const [stored] = await db<{ body: string; state: string }[]>`
    SELECT body, state FROM outbox WHERE organization = ${who.organization} AND id = ${id}::uuid`;
  // No connection yet, or the ID was used for another text.
  if (stored?.body !== text) throw new Fault("INVALID_REQUEST");
  return Response.json({ id, state: stored.state });
}

/**
 * What a person decides about a held message: try it again, or give it up. Trying again keeps the grant and the
 * deliveryId, so it has one effect also when an earlier attempt arrived after all.
 */
export async function decide(db: SQL, authority: Authority, request: Request, message: string): Promise<Response> {
  const who = await member(authority, request.headers);
  const id = identifier(message);
  const wanted = strictObject(await body(request), "state").state;
  if (wanted !== "queued" && wanted !== "discarded") throw new Fault("INVALID_REQUEST");
  const [changed] = await db<{ state: string }[]>`
    UPDATE outbox SET state = ${wanted}, due_at = clock_timestamp(), try_until = clock_timestamp() + interval '7 days'
    WHERE organization = ${who.organization} AND id = ${id}::uuid AND state = 'held' RETURNING state`;
  if (!changed) throw new Fault("INVALID_REQUEST");
  return Response.json({ id, state: changed.state });
}

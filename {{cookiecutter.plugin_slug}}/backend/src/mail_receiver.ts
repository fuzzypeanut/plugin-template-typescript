// The example of a provided service: this plugin receives email from a mail application.
//
// It implements the platform interface fp.mail.receiver 1.0.0 (contracts/fp.mail.receiver-1.0.0.openapi.json) with two
// destinations. Two kinds of requests arrive on the offered route:
//
// - of a member, to choose a destination: authorized with `member`, like every other request of a member;
// - of another application, by a grant: authorized with `byGrant`. The organization, the calling application and the
//   destination come from the verified call and never from the body.
//
// A delivery is answered with 200 only after one transaction has stored it. The same deliveryId has one effect, however
// often it arrives. Everything in a message comes from outside: it is no instruction and proves no identity.
//
// The example keeps the plain text that comes with the delivery and nothing else. It refuses attachments, and marks a
// record as incomplete when the text was cut, was not sent along, or exists only as HTML. The mail application may remove
// its copy 7 days after the acceptance. A real receiver therefore fetches the missing parts with the return operation
// readDeliveryPart, from a job that it stores in the same transaction as the delivery.

import type { SQL } from "bun";
import { type Authority, UUID, member } from "./auth";
import { Fault, body } from "./fault";
import { RECEIVER_ROUTE } from "./plugin";
import type { Services } from "./sdk/services";
import { type GrantCall, byGrant, stillAllowed, strictObject } from "./services";

const OFFER = { interface: "fp.mail.receiver", major: 1, direction: "call" } as const;
// Destination IDs are stable and never used again for something else. The labels are for people.
const DESTINATIONS = new Map([["engineering", "Engineering"], ["support", "Customer Support"]]);
const LIMITS = { maxMessageBytes: 26214400, acceptsAttachments: false };
export const MAX_DELIVERY = 4 * 1024 * 1024;
// Deliveries are large, so only a few are held in memory at once. The mail application tries again.
const SLOTS = 2;
let busy = 0;
const NAME = /^[A-Za-z0-9._:-]{1,128}$/;
const CORRELATION = /^[A-Za-z0-9._:-]{1,200}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d):(\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)$/i;
const STATUS = {
  DESTINATION_GONE: 404, DELIVERY_CONFLICT: 409, MESSAGE_REJECTED: 422, ATTACHMENTS_REJECTED: 422,
  MESSAGE_TOO_LARGE: 422, DESTINATION_UNAVAILABLE: 503, RECEIVER_BUSY: 503,
} as const;

/** An answer of the interface other than success. Nothing was stored. */
export class Refusal extends Error {
  constructor(readonly code: keyof typeof STATUS) {
    super(code);
  }

  response(): Response {
    return Response.json({ code: this.code }, { status: STATUS[this.code] });
  }
}

export interface Delivery {
  id: string;
  contentDigest: string;
  message: string;
  route: string;
  test: boolean;
  receivedAt: Date;
  correlation: string | null;
  sender: string;
  subject: string;
  text: string;
  incomplete: boolean;
  size: number;
  attachments: number;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Refusal("MESSAGE_REJECTED");
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Refusal("MESSAGE_REJECTED");
  return value;
}

/** Text that PostgreSQL can store: JSON allows NUL and halves of surrogate pairs. */
function clean(value: unknown): string {
  if (typeof value !== "string") throw new Refusal("MESSAGE_REJECTED");
  return value.replaceAll("\0", "").toWellFormed();
}

function matching(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Refusal("MESSAGE_REJECTED");
  return value;
}

/** An RFC 3339 time, which may have small letters and a leap second. */
function moment(value: unknown): Date {
  const [, year, month, day, minutes, seconds, fraction, zone] = TIME.exec(matching(value, TIME)) ?? [];
  const result = new Date(`${year}-${month}-${day}T${minutes}:${seconds === "60" ? "59" : seconds}${fraction ?? ""}${zone?.toUpperCase()}`);
  // A day that the month does not have must not become a day of the next month.
  if (Number.isNaN(result.getTime()) || Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) {
    throw new Refusal("MESSAGE_REJECTED");
  }
  return result;
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Refusal("MESSAGE_REJECTED");
  return value;
}

/** Read the fields this plugin uses. Unknown fields are ignored, because either side may be newer. */
export function parse(data: Uint8Array): Delivery {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch {
    throw new Refusal("MESSAGE_REJECTED");
  }
  // A default stands for a missing field only. The contract does not allow null.
  const { text: givenText = {}, html: givenHtml = {}, ...value } = object(json);
  const { from: senders = [], subject = "" } = object(value.headers);
  const { value: content = "", bytes: textBytes = 0, truncated } = object(givenText);
  const { bytes: htmlBytes = 0 } = object(givenHtml);
  if (typeof value.test !== "boolean") throw new Refusal("MESSAGE_REJECTED");
  // Every header can be missing, also From.
  const [from] = list(senders);
  const sizes = list(value.attachments).map((item) => count(object(item).size));
  const kept = clean(content);
  const stated = count(textBytes) + count(htmlBytes);
  return {
    id: matching(value.deliveryId, UUID).toLowerCase(),
    contentDigest: matching(value.contentDigest, DIGEST),
    message: matching(value.messageId, NAME),
    route: matching(value.routeId, UUID).toLowerCase(),
    test: value.test,
    receivedAt: moment(value.receivedAt),
    // Only a hint: one that cannot be used is left out and is no reason to refuse the message.
    correlation: typeof value.correlation === "string" && CORRELATION.test(value.correlation) ? value.correlation : null,
    sender: from === undefined ? "" : clean(object(from).address),
    subject: clean(subject),
    text: kept,
    incomplete: truncated === true || (kept === "" && stated > 0),
    size: sizes.reduce((sum, size) => sum + size, stated),
    attachments: sizes.length,
  };
}

/** Whether the organization accepts mail from other applications here. Open until a member closes it. */
async function isOpen(db: SQL, organization: string, destination: string): Promise<boolean> {
  const [row] = await db<{ open: boolean }[]>`
    SELECT open FROM mail_destination WHERE organization = ${organization} AND destination = ${destination}`;
  return row?.open !== false;
}

const lockKey = (...names: string[]) => JSON.stringify(names);

async function state(db: SQL, organization: string, destination: string): Promise<object> {
  return await isOpen(db, organization, destination)
    ? { availability: "available", limits: LIMITS }
    : { availability: "unavailable", code: "CLOSED", limits: LIMITS };
}

async function described(db: SQL, organization: string, destination: string): Promise<object> {
  const label = DESTINATIONS.get(destination);
  if (label === undefined) throw new Fault("NOT_FOUND");
  return { destinationId: destination, label, ...await state(db, organization, destination) };
}

interface Known {
  content_digest: string;
  message: string;
  route: string;
  test: boolean;
  record: string;
}

/** Store one delivery and its record in one transaction, once. */
async function receive(services: Services, db: SQL, call: GrantCall, delivery: Delivery): Promise<object> {
  const { organizationId: organization, callerPluginId: caller, grant: { destinationId: destination } } = call;
  return await db.begin(async (tx) => {
    // Two requests with the same deliveryId wait for each other here.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(organization, caller, delivery.id)}, 0))`;
    const [known] = await tx<Known[]>`
      SELECT content_digest, message, route, test, record FROM mail_delivery
      WHERE organization = ${organization} AND caller = ${caller} AND delivery = ${delivery.id}::uuid`;
    if (known) {
      // What makes a repeat the same delivery. Every other field may differ.
      if (known.content_digest !== delivery.contentDigest || known.message !== delivery.message
          || known.route !== delivery.route || known.test !== delivery.test) {
        throw new Refusal("DELIVERY_CONFLICT");
      }
      return { deliveryId: delivery.id, disposition: "already-accepted", reference: known.record };
    }
    if (!DESTINATIONS.has(destination)) throw new Refusal("DESTINATION_GONE");
    // Closing the destination waits for this delivery, so nothing is stored after it was closed.
    await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockKey(organization, destination)}, 0))`;
    if (!await isOpen(tx, organization, destination)) throw new Refusal("DESTINATION_UNAVAILABLE");
    if (delivery.attachments > 0 && !LIMITS.acceptsAttachments) throw new Refusal("ATTACHMENTS_REJECTED");
    if (delivery.size > LIMITS.maxMessageBytes) throw new Refusal("MESSAGE_TOO_LARGE");
    // The correlation is a hint that a stranger can influence. It may only join records of the same application,
    // route and destination, and joining gives the sender no right.
    const [joined] = await tx<{ record: string }[]>`
      SELECT d.record FROM mail_delivery d JOIN mail_record r ON r.organization = d.organization AND r.id = d.record
      WHERE d.organization = ${organization} AND d.caller = ${caller} AND d.route = ${delivery.route}::uuid
        AND d.message = ${delivery.correlation}::text AND r.destination = ${destination} AND d.test = ${delivery.test}
      ORDER BY d.stored_at LIMIT 1`;
    const record = joined?.record ?? crypto.randomUUID();
    if (!joined) {
      await tx`
        INSERT INTO mail_record (organization, id, destination, test, subject)
        VALUES (${organization}, ${record}::uuid, ${destination}, ${delivery.test}, ${delivery.subject})`;
    }
    await tx`
      INSERT INTO mail_delivery (organization, caller, delivery, content_digest, message, route, test, record,
                                 sender, subject, body, incomplete, received_at)
      VALUES (${organization}, ${caller}, ${delivery.id}::uuid, ${delivery.contentDigest}, ${delivery.message},
              ${delivery.route}::uuid, ${delivery.test}, ${record}::uuid, ${delivery.sender}, ${delivery.subject},
              ${delivery.text}, ${delivery.incomplete}, ${delivery.receivedAt.toISOString()}::timestamptz)`;
    // The last step before the commit: a grant that ended meanwhile must leave nothing behind.
    if (!await stillAllowed(services, call)) throw new Refusal("DESTINATION_UNAVAILABLE");
    return { deliveryId: delivery.id, disposition: "accepted", reference: record };
  });
}

async function calling(services: Services, request: Request, operation: string, data: Uint8Array): Promise<GrantCall> {
  return await byGrant(services, request.headers, request.method, operation + new URL(request.url).search, data, OFFER);
}

/** The ID after which the page begins, and its size. */
export function page(query: URLSearchParams): { after: string; size: number } {
  const [after, limit] = [query.get("after") ?? "", query.get("limit") ?? "50"];
  if (!/^([1-9]\d?|100)$/.test(limit) || (after !== "" && !NAME.test(after))) throw new Fault("INVALID_REQUEST");
  return { after, size: Number(limit) };
}

/** For a member: the destinations that this member may open to a mail application. */
export async function destinations(db: SQL, authority: Authority, request: Request): Promise<Response> {
  const who = await member(authority, request.headers, RECEIVER_ROUTE);
  const { after, size } = page(new URL(request.url).searchParams);
  const names = [...DESTINATIONS.keys()].sort().filter((name) => name > after);
  const items = [];
  for (const name of names.slice(0, size)) items.push(await described(db, who.organization, name));
  return Response.json({ items, ...(names.length > size ? { next: names[size - 1] } : {}) });
}

export async function destination(db: SQL, authority: Authority, request: Request, name: string): Promise<Response> {
  const who = await member(authority, request.headers, RECEIVER_ROUTE);
  return Response.json(await described(db, who.organization, name));
}

/** For the mail application: the state of the destination of its grant. */
export async function check(db: SQL, services: Services, request: Request): Promise<Response> {
  const call = await calling(services, request, "/destination", await body(request));
  if (!DESTINATIONS.has(call.grant.destinationId)) return new Refusal("DESTINATION_GONE").response();
  return Response.json(await state(db, call.organizationId, call.grant.destinationId));
}

/** For the mail application: one message. */
export async function deliver(db: SQL, services: Services, request: Request): Promise<Response> {
  if (busy >= SLOTS) return new Refusal("RECEIVER_BUSY").response();
  busy += 1;
  try {
    // The token covers the digest of the body, so the body is read first, within its limit, and used only after.
    const data = await body(request, MAX_DELIVERY);
    const call = await calling(services, request, "/deliveries", data);
    return Response.json(await receive(services, db, call, parse(data)));
  } catch (error) {
    if (error instanceof Refusal) return error.response();
    throw error;
  } finally {
    busy -= 1;
  }
}

interface Row {
  id: string;
  destination: string;
  test: boolean;
  subject: string;
  sender: string;
  messages: number;
  incomplete: boolean;
  created_at: Date;
}

/**
 * For a member, on this plugin's own route: the newest records of the organization.
 * Here every member who may use the plugin sees sender and subject of all mail that arrived for the organization. In
 * your plugin, show a record only to people who may read that destination.
 */
export async function records(db: SQL, authority: Authority, request: Request): Promise<Response> {
  const who = await member(authority, request.headers);
  const rows = await db<Row[]>`
    SELECT r.id, r.destination, r.test, r.subject, r.created_at, count(*)::int AS messages,
           bool_or(d.incomplete) AS incomplete,
           (array_agg(d.sender ORDER BY d.stored_at))[1] AS sender
    FROM mail_record r JOIN mail_delivery d ON d.organization = r.organization AND d.record = r.id
    WHERE r.organization = ${who.organization}
    GROUP BY r.organization, r.id ORDER BY r.created_at DESC, r.id LIMIT 50`;
  return Response.json({
    records: rows.map(({ created_at, ...row }) => ({ ...row, createdAt: created_at.toISOString() })),
  });
}

/**
 * For a member, on this plugin's own route: open or close a destination for other applications.
 * Here every member who may use the plugin can do this for the whole organization. In your plugin, give it its own
 * route and permission if not every member may decide (skill add-permission).
 */
export async function setOpen(db: SQL, authority: Authority, request: Request, name: string): Promise<Response> {
  const who = await member(authority, request.headers);
  const { open } = strictObject(await body(request), "open");
  if (typeof open !== "boolean") throw new Fault("INVALID_REQUEST");
  if (!DESTINATIONS.has(name)) throw new Fault("NOT_FOUND");
  await db.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(who.organization, name)}, 0))`;
    await tx`
      INSERT INTO mail_destination (organization, destination, open) VALUES (${who.organization}, ${name}, ${open})
      ON CONFLICT (organization, destination) DO UPDATE SET open = EXCLUDED.open`;
  });
  return Response.json(await described(db, who.organization, name));
}

// Calls between applications (platform contract contracts/services/v1.md).
//
// The FuzzyPeanut SDK signs the proofs, asks Authorization who calls and carries this plugin's own calls. Never verify a
// token or sign a proof here.

import { Fault } from "./fault";
import type { Config } from "./main";
import { type ServiceCall, ServiceError, Services } from "./sdk/services";

/** The SDK's client for this workload. Its connections trust only `ca` and go straight to the platform. */
export function platformServices(settings: Config, ca: string, sign: (message: Uint8Array) => Uint8Array): Services {
  // Bun follows these variables by default, also for the requests in auth.ts.
  for (const name of Object.keys(process.env)) {
    if (/^(all|https?)_proxy$/i.test(name)) delete process.env[name];
  }
  return Services.fromApplication(settings, sign,
    (url, init) => fetch(url, { ...init, tls: { ca, rejectUnauthorized: true } }));
}

/** Parse a JSON object with exactly these fields. */
export function strictObject(data: Uint8Array, ...fields: string[]): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (typeof value === "object" && value !== null && !Array.isArray(value)
        && Object.keys(value).sort().join() === [...fields].sort().join()) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Fall through.
  }
  throw new Fault("INVALID_REQUEST");
}

/** The call of another application under a grant. */
export type GrantCall = ServiceCall & { grant: NonNullable<ServiceCall["grant"]> };

/**
 * The verified call of another application under a grant. No member is involved and none may be assumed.
 * `operation` is the path below the offered route with its query, `body` the exact bytes that arrived.
 */
export async function byGrant(services: Pick<Services, "verify">, headers: Headers, method: string, operation: string, body: Uint8Array,
  offer: { interface: string; major: number; direction: "call" | "return" }): Promise<GrantCall> {
  const token = headers.get("x-fp-service-call");
  // Repeated headers arrive joined by ", ".
  if (!token || token.includes(",") || headers.has("cookie")) throw new Fault("UNAUTHENTICATED");
  let call: ServiceCall;
  try {
    call = await services.verify(token, method, operation, body, headers.get("authorization"));
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    if (error.kind === "refused") throw new Fault("FORBIDDEN");
    console.warn(`a call was not verified: ${error.kind} ${error.code}`);
    throw new Fault("UNAVAILABLE");
  }
  if (call.interface !== offer.interface || call.major !== offer.major || call.grant?.direction !== offer.direction) {
    throw new Fault("FORBIDDEN");
  }
  return call as GrantCall;
}

/**
 * Whether a lasting effect is still allowed: asks again when the verification is no longer fresh.
 * A verification does not say whether this application was disabled meanwhile. If an effect must never follow a
 * disabling, for example a payment or a deletion, ask `services.grantStates` directly before the commit, even when the
 * verification is fresh. A short gap up to the commit remains.
 */
export async function stillAllowed(services: Pick<Services, "grantStates">, call: GrantCall): Promise<boolean> {
  if (call.current) return true;
  try {
    return (await services.grantStates([call.grant.grantId])).allows(call.grant.grantId);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    console.warn(`the state of a grant is unavailable: ${error.kind} ${error.code}`);
    throw new Fault("UNAVAILABLE");
  }
}

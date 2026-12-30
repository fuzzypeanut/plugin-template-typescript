// Calls between applications (platform contract contracts/services/v1.md).
//
// The FuzzyPeanut SDK signs the proofs, asks Authorization who calls and carries this plugin's own calls. Never verify a
// token or sign a proof here.

import { Fault } from "./fault";
import type { Config } from "./main";

// UNFINISHED: the TypeScript SDK for calls between applications does not exist yet. Until it does, these types name what
// this plugin needs from it, with the meaning of the Python and Rust SDKs, and `platformServices` refuses to start.

/** The verified call of another application. Without a grant it acts for a member. */
export interface ServiceCall {
  organizationId: string;
  callerPluginId: string;
  interface: string;
  major: number;
  grant?: { grantId: string; destinationId: string; direction: "call" | "return" };
  /** Whether the verification is still fresh. */
  readonly current: boolean;
}

export type GrantState = "requested" | "valid" | "paused" | "withdrawn" | "unknown";

export interface GrantTarget {
  consumer: string;
  provider: string;
  interface: string;
  major: number;
  destinationId: string;
}

export interface GrantStates {
  grants: { grantId: string; state: GrantState; reason?: string; target?: GrantTarget }[];
  allows(grantId: string): boolean;
}

export interface Answer {
  status: number;
  body: Uint8Array;
  retryAfter?: string;
}

/** Why a call has no answer. `unknown`: the provider may have done it. */
export class ServiceError extends Error {
  constructor(readonly kind: "retry" | "unavailable" | "refused" | "unknown", readonly code: string) {
    super(code);
  }
}

export interface Services {
  verify(token: string, method: string, operation: string, body: Uint8Array, authorization: string | null): Promise<ServiceCall>;
  call(grantId: string, request: { method: string; operation: string; body: Uint8Array; contentType: string }): Promise<Answer>;
  grantStates(grantIds: string[]): Promise<GrantStates>;
  /** Seconds to wait before attempt `attempts` + 1. */
  retryPause(attempts: number, error?: ServiceError): number;
}

export function platformServices(_settings: Config, _ca: string, _sign: (message: Uint8Array) => Uint8Array): Services {
  throw new Error("calls between applications need the TypeScript SDK, which does not support them yet");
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
export async function byGrant(services: Services, headers: Headers, method: string, operation: string, body: Uint8Array,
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
export async function stillAllowed(services: Services, call: GrantCall): Promise<boolean> {
  if (call.current) return true;
  try {
    return (await services.grantStates([call.grant.grantId])).allows(call.grant.grantId);
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    console.warn(`the state of a grant is unavailable: ${error.kind} ${error.code}`);
    throw new Fault("UNAVAILABLE");
  }
}

// The controller's readiness challenge. The workload answers with a short-lived EdDSA proof bound to
// its workload identity; Identity verifies it, and the plugin is activated only after that succeeds.

import { type KeyObject, createPrivateKey, sign } from "node:crypto";
import { Fault } from "./fault";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readinessKey(pkcs8: Uint8Array): KeyObject {
  const key = createPrivateKey({ key: Buffer.from(pkcs8), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("The readiness key must be Ed25519");
  return key;
}

/** Parse `{"challenge": "<uuid>"}` and nothing else. */
export function challenge(body: string): string {
  try {
    const value: unknown = JSON.parse(body);
    if (typeof value === "object" && value !== null && Object.keys(value).join() === "challenge"
        && "challenge" in value && typeof value.challenge === "string" && UUID.test(value.challenge)) {
      return value.challenge.toLowerCase();
    }
  } catch {
    // Fall through.
  }
  throw new Fault("INVALID_REQUEST");
}

export function readinessProof(key: KeyObject, principal: string, jti: string, now: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const message = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
    iss: principal, sub: principal, aud: "fp.identity", iat: now, nbf: now,
    exp: now + 5, jti, scope: "identity:workload-readiness",
  })}`;
  return `${message}.${sign(null, Buffer.from(message), key).toString("base64url")}`;
}

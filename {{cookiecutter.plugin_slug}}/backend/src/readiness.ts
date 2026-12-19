// The controller's readiness challenge. The workload answers with a short-lived EdDSA proof bound to
// its workload identity; Identity verifies it, and the plugin is activated only after that succeeds.

import { type KeyObject, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { Fault } from "./fault";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Ed25519 PKCS#8 DER: v1 is the prefix and the 32-byte seed; v2 (RFC 5958, as the controller's ring
// library writes it) adds the 32-byte public key as [1] IMPLICIT BIT STRING after V2_PUBLIC.
const V1_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const V2_PREFIX = Buffer.from("3051020101300506032b657004220420", "hex");
const V2_PUBLIC = Buffer.from("812100", "hex");

export function readinessKey(pkcs8: Uint8Array): KeyObject {
  let der = Buffer.from(pkcs8);
  let embedded: Buffer | undefined;
  // Bun's BoringSSL reads only v1, so a v2 key is rewritten as v1 and its public key checked below.
  if (der.length === 83 && der.subarray(0, 16).equals(V2_PREFIX) && der.subarray(48, 51).equals(V2_PUBLIC)) {
    embedded = der.subarray(51);
    der = Buffer.concat([V1_PREFIX, der.subarray(16, 48)]);
  }
  const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("The readiness key must be Ed25519");
  if (embedded && !createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).equals(embedded)) {
    throw new Error("The readiness key's public key does not match its private key");
  }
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

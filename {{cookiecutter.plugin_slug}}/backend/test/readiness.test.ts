import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { Fault } from "../src/fault";
import { challenge, readinessKey, readinessProof } from "../src/readiness";

test("readiness proof is signed and bound to the challenge", () => {
  const pkcs8 = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" });
  const key = readinessKey(pkcs8);
  const jti = "00000000-0000-0000-0000-000000000007";
  const proof = readinessProof(key, "fp.workload.abc", jti, 1000);
  const [header, body, signature] = proof.split(".");
  expect(verify(null, Buffer.from(`${header}.${body}`), createPublicKey(key), Buffer.from(signature ?? "", "base64url")))
    .toBe(true);
  const claims = JSON.parse(Buffer.from(body ?? "", "base64url").toString());
  expect(claims).toMatchObject({ jti, iss: "fp.workload.abc", sub: "fp.workload.abc", aud: "fp.identity", exp: 1005 });
});

// The controller writes PKCS#8 v2 with the public key (ring's generate_pkcs8); BoringSSL alone refuses it.
function v2(seedFrom = generateKeyPairSync("ed25519"), publicFrom = seedFrom): Buffer {
  const v1 = seedFrom.privateKey.export({ format: "der", type: "pkcs8" });
  const pub = publicFrom.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return Buffer.concat([Buffer.from("3051020101300506032b657004220420", "hex"), v1.subarray(-32),
    Buffer.from("812100", "hex"), pub]);
}

test("reads the controller's PKCS#8 v2 key", () => {
  // Written by ring 0.17.14's Ed25519KeyPair::generate_pkcs8 (test-only key).
  const ring = Buffer.from("3051020101300506032b6570042204207ce85f8fa409a363135dc7da4c82c796a9820f21d9e3626d39068d2"
    + "6c722768e812100199430ad30366286b07a75d3ab608fc973f540d0b6de4fa2fdfdff9f7ae90eac", "hex");
  expect(createPublicKey(readinessKey(ring)).export({ format: "der", type: "spki" }).subarray(-32))
    .toEqual(ring.subarray(-32));

  const pair = generateKeyPairSync("ed25519");
  const key = readinessKey(v2(pair));
  expect(createPublicKey(key).export({ format: "der", type: "spki" }))
    .toEqual(pair.publicKey.export({ format: "der", type: "spki" }));
});

test("refuses a v2 key whose public key is not its own, and a non-Ed25519 key", () => {
  expect(() => readinessKey(v2(generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")))).toThrow();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "der", type: "pkcs8" });
  expect(() => readinessKey(ec)).toThrow();
});

test("accepts only a UUID challenge", () => {
  expect(challenge('{"challenge":"6F1C2B9E-0D4A-4C1E-9A57-3B8E2D7F4A10"}')).toBe("6f1c2b9e-0d4a-4c1e-9a57-3b8e2d7f4a10");
  expect(() => challenge('{"challenge":"nope"}')).toThrow(Fault);
  expect(() => challenge('{"challenge":"6f1c2b9e-0d4a-4c1e-9a57-3b8e2d7f4a10","x":1}')).toThrow(Fault);
});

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

test("accepts only a UUID challenge", () => {
  expect(challenge('{"challenge":"6F1C2B9E-0D4A-4C1E-9A57-3B8E2D7F4A10"}')).toBe("6f1c2b9e-0d4a-4c1e-9a57-3b8e2d7f4a10");
  expect(() => challenge('{"challenge":"nope"}')).toThrow(Fault);
  expect(() => challenge('{"challenge":"6f1c2b9e-0d4a-4c1e-9a57-3b8e2d7f4a10","x":1}')).toThrow(Fault);
});

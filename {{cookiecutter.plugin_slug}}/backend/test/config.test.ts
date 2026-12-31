import { expect, test } from "bun:test";
import { config } from "../src/main";

// The members the deployment controller writes to application.json when it enrolls the workload.
const written = {
  authorizationOrigin: "https://authorization:8443",
  databaseUrl: "postgres://fp_plugin_r:secret@postgres:5432/fp_plugin",
  workloadIdentity: "fp.workload.0123",
};

test("reads the application.json the deployment controller writes", () => {
  expect(config(JSON.stringify(written))).toEqual(written);
});

test("rejects snake_case, missing, extra or non-string members", () => {
  const snake = { authorization_origin: written.authorizationOrigin, database_url: written.databaseUrl,
    workload_identity: written.workloadIdentity };
  expect(() => config(JSON.stringify(snake))).toThrow("invalid application.json");
  const { databaseUrl: _, ...missing } = written;
  expect(() => config(JSON.stringify(missing))).toThrow("invalid application.json");
  expect(() => config(JSON.stringify({ ...written, extra: "x" }))).toThrow("invalid application.json");
  expect(() => config(JSON.stringify({ ...written, databaseUrl: 7 }))).toThrow("invalid application.json");
  expect(() => config("[]")).toThrow("invalid application.json");
});

test("accepts the services entry and nothing else in it", () => {
  const services = { origin: "https://gateway:8445" };
  expect(config(JSON.stringify({ ...written, services })).services).toEqual(services);
  for (const wrong of [{}, { origin: 1 }, { ...services, extra: "x" }, services.origin, null, []]) {
    expect(() => config(JSON.stringify({ ...written, services: wrong }))).toThrow("invalid application.json");
  }
});

test("accepts the audit writer of the service and nothing else in it", () => {
  const audit = { origin: "https://audit:8443", issuer: written.workloadIdentity, key: "key" };
  const known = { ...written, organization: "org-a", audit };
  expect(config(JSON.stringify(known))).toEqual(known);
  for (const wrong of [{ audit: { ...audit, extra: "x" } }, { audit: { ...audit, key: 1 } }, { audit: { key: "key" } },
    { audit: null }, { audit: true }, { organization: 1 }, { organization: null }]) {
    expect(() => config(JSON.stringify({ ...known, ...wrong }))).toThrow("invalid application.json");
  }
});

test("rejects an identity that is not a workload identity", () => {
  expect(() => config(JSON.stringify({ ...written, workloadIdentity: "fp.user.0123" }))).toThrow("invalid workload identity");
});

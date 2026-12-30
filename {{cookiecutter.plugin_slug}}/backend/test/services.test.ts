import { expect, test } from "bun:test";
import { rootCertificates } from "node:tls";
import { platformServices } from "../src/services";

const CA = rootCertificates[0]!; // Any certificate: these tests end before one is checked.
const IDS = { databaseUrl: "", workloadIdentity: "fp.workload.test" };

test("a call goes straight to the platform and to nobody else", async () => {
  const reached: string[] = [];
  const listen = (name: string) => Bun.listen({
    hostname: "127.0.0.1", port: 0, socket: { open(socket) { reached.push(name); socket.end(); }, data() {} },
  });
  const platform = listen("platform"), proxy = listen("proxy");
  try {
    process.env.HTTPS_PROXY = process.env.all_proxy = `http://127.0.0.1:${proxy.port}`;
    const origin = `https://127.0.0.1:${platform.port}`;
    const services = platformServices({ ...IDS, authorizationOrigin: origin, services: { origin } }, CA, () => new Uint8Array(64));
    await expect(services.providers("fp.mail.receiver", 1)).rejects.toThrow("PLATFORM_UNAVAILABLE");
    expect(reached).toEqual(["platform"]);
  } finally {
    platform.stop(true);
    proxy.stop(true);
  }
});

test("without an entry of the platform the calls are unavailable", async () => {
  const services = platformServices({ ...IDS, authorizationOrigin: "https://authorization:8443" }, CA, () => new Uint8Array(64));
  await expect(services.providers("fp.mail.receiver", 1)).rejects.toThrow("PROVIDER_UNAVAILABLE");
});

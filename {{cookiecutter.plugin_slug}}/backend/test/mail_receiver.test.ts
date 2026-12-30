import { expect, test } from "bun:test";
import { Fault } from "../src/fault";
import { page, parse } from "../src/mail_receiver";
import { type GrantStates, type ServiceCall, ServiceError } from "../src/sdk/services";
import { byGrant, stillAllowed } from "../src/services";

const DELIVERY = {
  deliveryId: crypto.randomUUID(), contentDigest: "a".repeat(64), messageId: "m1", routeId: crypto.randomUUID(),
  routeRevision: 1, receivedAt: "2026-01-02T03:04:05Z", test: false, hops: 0,
  envelope: { routedAddress: "support@example.test" }, headers: {}, attachmentsOmitted: false,
  security: { senderVerified: false, checks: [] }, attachments: [],
};
const encode = (text: string) => new TextEncoder().encode(text);
const read = (changes: object) => parse(encode(JSON.stringify({ ...DELIVERY, ...changes })));

test("every header and the text can be missing", () => {
  const delivery = read({});
  expect([delivery.sender, delivery.subject, delivery.text, delivery.size]).toEqual(["", "", "", 0]);
});

test("unknown fields are ignored", () => {
  expect(read({ later: { a: 1 } })).toEqual(read({}));
});

test("the size counts text, html and attachments", () => {
  const attachment = { attachmentId: "a1", mediaType: "text/plain", size: 5, sha256: "0".repeat(64), scanned: false };
  expect(read({ text: { value: "ab", bytes: 2 }, html: { bytes: 3 }, attachments: [attachment] }).size).toBe(10);
});

test("refuses what the contract does not allow", () => {
  for (const changes of [
    { deliveryId: "x" }, { contentDigest: "A".repeat(64) }, { contentDigest: 1 }, { messageId: "a b" }, { test: "false" },
    { receivedAt: "2026-01-02T03:04:05" }, { receivedAt: "2026-02-30T03:04:05Z" }, { receivedAt: 1 }, { attachments: null },
    { headers: [] }, { text: { value: 1 } }, { text: { bytes: -1 } }, { text: null },
    { headers: { subject: null } },
  ]) {
    expect(() => read(changes)).toThrow("MESSAGE_REJECTED");
  }
  for (const data of [encode(""), encode("[]"), encode("1"), new Uint8Array([255]), encode("[".repeat(100000))]) {
    expect(() => parse(data)).toThrow("MESSAGE_REJECTED");
  }
});

test("a correlation is only a hint", () => {
  expect(read({ correlation: "c".repeat(200) }).correlation).toBe("c".repeat(200));
  for (const correlation of ["c".repeat(201), "", "a b", 1, null]) expect(read({ correlation }).correlation).toBeNull();
});

test("missing content is marked", () => {
  expect(read({}).incomplete).toBe(false);
  expect(read({ text: { value: "ab", bytes: 2 }, html: { bytes: 9 } }).incomplete).toBe(false);
  expect(read({ text: { value: "ab", bytes: 9, truncated: true } }).incomplete).toBe(true);
  expect(read({ text: { bytes: 9 } }).incomplete).toBe(true);
  expect(read({ html: { value: "<p>ab</p>", bytes: 9 } }).incomplete).toBe(true);
});

test("every form of an RFC 3339 time is accepted", () => {
  for (const receivedAt of ["2026-01-02t03:04:05z", "2016-12-31T23:59:60Z", "2016-12-31T23:59:60.5+00:00", "2026-01-02T03:04:05.123Z"]) {
    expect(Number.isNaN(read({ receivedAt }).receivedAt.getTime())).toBe(false);
  }
});

test("text that PostgreSQL cannot store is cleaned", () => {
  const half = String.fromCharCode(0xd800);
  const subject = read({ headers: { subject: "a" + String.fromCharCode(0) + half + "b" } }).subject;
  expect(subject.startsWith("a")).toBe(true);
  expect(subject.length).toBe(3);
  expect(subject.isWellFormed()).toBe(true);
});

test("a page has 1 to 100 destinations", () => {
  expect(page(new URLSearchParams(""))).toEqual({ after: "", size: 50 });
  expect(page(new URLSearchParams("after=support&limit=100"))).toEqual({ after: "support", size: 100 });
  for (const query of ["limit=0", "limit=101", "limit=05", "limit=x", "after=a b"]) {
    expect(() => page(new URLSearchParams(query))).toThrow(Fault);
  }
});

const OFFER = { interface: "fp.mail.receiver", major: 1, direction: "call" } as const;
const CALL: ServiceCall = {
  callId: crypto.randomUUID(), depth: 1,
  organizationId: "org-a", callerPluginId: "org.example.mail", interface: "fp.mail.receiver", major: 1, current: true,
  grant: { grantId: crypto.randomUUID(), revision: 1, destinationId: "support", direction: "call" },
};

function platform(verified: ServiceCall | ServiceError, states?: GrantStates | ServiceError) {
  const give = async <T>(value: T | ServiceError | undefined): Promise<T> => {
    if (value === undefined || value instanceof ServiceError) throw value ?? new Error("not expected");
    return value;
  };
  return { verify: () => give(verified), grantStates: () => give(states) };
}

const asked = (services: ReturnType<typeof platform>, headers: Record<string, string>) =>
  byGrant(services, new Headers(headers), "GET", "/destination", new Uint8Array(), OFFER);

test("only a verified call under a grant for this interface is let in", async () => {
  const token = { "x-fp-service-call": "one" };
  expect((await asked(platform(CALL), token)).grant.destinationId).toBe("support");
  for (const headers of [{}, { "x-fp-service-call": "one, two" }, { ...token, cookie: "a=b" }]) {
    await expect(asked(platform(CALL), headers)).rejects.toThrow("UNAUTHENTICATED");
  }
  const { grant, ...ofMember } = CALL;
  for (const other of [ofMember, { ...CALL, major: 2 }, { ...CALL, interface: "fp.other" }, { ...CALL, grant: { ...grant!, direction: "return" as const } }]) {
    await expect(asked(platform(other), token)).rejects.toThrow("FORBIDDEN");
  }
  await expect(asked(platform(new ServiceError("refused", "NO")), token)).rejects.toThrow("FORBIDDEN");
  await expect(asked(platform(new ServiceError("unavailable", "AWAY")), token)).rejects.toThrow("UNAVAILABLE");
});

test("a verification that is no longer fresh is asked again before a lasting effect", async () => {
  const old = { ...CALL, current: false, grant: CALL.grant! };
  const states = (allowed: boolean): GrantStates => ({ applicationActive: true, current: true, grants: [], allows: (id) => allowed && id === old.grant.grantId });
  expect(await stillAllowed(platform(CALL), { ...old, current: true })).toBe(true);
  expect(await stillAllowed(platform(CALL, states(true)), old)).toBe(true);
  expect(await stillAllowed(platform(CALL, states(false)), old)).toBe(false);
  await expect(stillAllowed(platform(CALL, new ServiceError("retry", "AWAY")), old)).rejects.toThrow("UNAVAILABLE");
});

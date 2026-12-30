import { expect, test } from "bun:test";
import { type Message, askedPause, concluded, delivery, grantState, outcome } from "../src/outbox";
import { PLUGIN } from "../src/plugin";
import { type Answer, type GrantStates, ServiceError } from "../src/sdk/services";

const MESSAGE: Message = {
  organization: "org-a", id: crypto.randomUUID(), grant_id: crypto.randomUUID(), body: "Hello",
  created_at: new Date("2026-01-02T00:00:00Z"), attempts: 1,
};
const answer = (status: number, body: unknown): Answer => ({ status, body: Buffer.from(JSON.stringify(body)) });

test("every attempt sends the same delivery", () => {
  expect(delivery({ ...MESSAGE, attempts: 9 })).toEqual(delivery(MESSAGE));
  const value = JSON.parse(new TextDecoder().decode(delivery(MESSAGE)));
  expect(value.deliveryId).toBe(MESSAGE.id);
  expect(value.contentDigest).toBe("185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969");
});

test("every answer has a state", () => {
  for (const [result, state, code] of [
    [answer(200, { deliveryId: MESSAGE.id, disposition: "accepted" }), "accepted", null],
    [answer(200, { deliveryId: MESSAGE.id, disposition: "already-accepted" }), "accepted", null],
    [answer(200, { deliveryId: crypto.randomUUID(), disposition: "accepted" }), "queued", "UNEXPECTED_ANSWER"],
    [{ status: 200, body: Buffer.from("not json") }, "queued", "UNEXPECTED_ANSWER"],
    [answer(503, { code: "RECEIVER_BUSY" }), "queued", "RECEIVER_BUSY"],
    [answer(404, { code: "DESTINATION_GONE" }), "held", "DESTINATION_GONE"],
    [answer(409, { code: "DELIVERY_CONFLICT" }), "failed", "DELIVERY_CONFLICT"],
    [answer(422, { code: "MESSAGE_REJECTED" }), "failed", "MESSAGE_REJECTED"],
    [new ServiceError("retry", "CALL_LIMIT"), "queued", "CALL_LIMIT"],
    [new ServiceError("unavailable", "PROVIDER_INACTIVE"), "queued", "PROVIDER_INACTIVE"],
    [new ServiceError("unknown", "OUTCOME_UNKNOWN"), "queued", "OUTCOME_UNKNOWN"],
    [new ServiceError("refused", "NOT_CONFIRMED"), "queued", "NOT_CONFIRMED"],
    [new ServiceError("refused", "GRANT_WITHDRAWN"), "held", "GRANT_WITHDRAWN"],
  ] as const) {
    const found = concluded(MESSAGE, result);
    expect([found.state, found.code]).toEqual([state, code]);
    expect(found.uncertain).toBe(code === "OUTCOME_UNKNOWN" || code === "UNEXPECTED_ANSWER");
  }
});

test("the provider can ask for a longer pause", () => {
  expect(askedPause("30", null)).toBe(30);
  expect(askedPause("30", { retryAfterSeconds: 60 })).toBe(60);
  expect(askedPause(undefined, {})).toBe(0);
  expect(askedPause("x", { retryAfterSeconds: "60" })).toBe(0);
  expect(askedPause("999999999", {})).toBe(86400);
  expect(concluded(MESSAGE, answer(503, { code: "RECEIVER_BUSY", retryAfterSeconds: 600 })).pause).toBe(600);
});

test("a code from outside is bounded", () => {
  for (const value of [{ code: "X".repeat(65) }, { code: "A" + String.fromCharCode(0) }, { code: "" }, []]) {
    expect(outcome(MESSAGE.id, 503, value)).toEqual(["queued", "UNEXPECTED_ANSWER"]);
  }
});

test("a grant for anything else counts as unknown", async () => {
  const target = { consumer: PLUGIN, provider: "org.example.desk", interface: "fp.mail.receiver", major: 1, destinationId: "support",
    revision: 1, directions: ["call" as const] };
  const state = (changes: object) => {
    const states: GrantStates = { applicationActive: true, current: true, allows: () => true,
      grants: [{ grantId: "g", state: "valid", target: { ...target, ...changes } }] };
    return grantState({ grantStates: async () => states }, "g", "org.example.desk", "support");
  };
  expect((await state({})).state).toBe("valid");
  for (const changes of [{ consumer: "org.other" }, { provider: "org.other" }, { interface: "fp.other" }, { major: 2 }, { destinationId: "sales" }]) {
    expect(await state(changes)).toEqual({ state: "unknown", reason: "GRANT_UNKNOWN" });
  }
});

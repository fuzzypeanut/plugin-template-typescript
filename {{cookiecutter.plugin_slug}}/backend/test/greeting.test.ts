import { expect, test } from "bun:test";
import { Fault } from "../src/fault";
import { MAX_CHARS, update, validate } from "../src/greeting";

const rejects = (action: () => unknown) => expect(action).toThrow(Fault);

test("validates greetings", () => {
  expect(validate("  Hi there  ")).toBe("Hi there");
  rejects(() => validate("   "));
  rejects(() => validate("line\nbreak"));
  expect(validate("é".repeat(MAX_CHARS))).toBe("é".repeat(MAX_CHARS));
  rejects(() => validate("é".repeat(MAX_CHARS + 1)));
});

test("accepts only a JSON object with one string message", () => {
  const request = (type: string) => new Request("https://plugin/", { method: "PUT", headers: { "content-type": type } });
  expect(update(request("application/json; charset=utf-8"), '{"message":"hi"}')).toBe("hi");
  rejects(() => update(request("text/plain"), '{"message":"hi"}'));
  rejects(() => update(request("application/json"), "not json"));
  rejects(() => update(request("application/json"), '{"message":"hi","extra":1}'));
  rejects(() => update(request("application/json"), '{"message":7}'));
  rejects(() => update(request("application/json"), '["hi"]'));
});

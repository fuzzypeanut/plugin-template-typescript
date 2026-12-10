import { describe, expect, test } from "bun:test";
import { type AuthorizationCheck, claims, member, proof } from "../src/auth";
import { Fault } from "../src/fault";
import { PERMISSION, PLUGIN } from "../src/plugin";

const encode = (value: string) => Buffer.from(value).toString("base64url");
const token = (body: string) => `e30.${encode(body)}.c2ln`;
const ALICE = "7d1f8a52-6c0e-4f7e-9b1e-2f5d4c3b2a10";

function code(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof Fault ? error.code : "not a fault";
  }
  return undefined;
}

describe("proof", () => {
  test("accepts one bearer proof", () => {
    expect(proof(new Headers({ authorization: "Bearer a.b.c" }))).toBe("a.b.c");
  });

  test("rejects missing, duplicate, non-bearer or cookie credentials", () => {
    expect(code(() => proof(new Headers()))).toBe("UNAUTHENTICATED");
    const duplicate = new Headers();
    duplicate.append("authorization", "Bearer a.b.c");
    duplicate.append("authorization", "Bearer d.e.f");
    expect(code(() => proof(duplicate))).toBe("UNAUTHENTICATED");
    expect(code(() => proof(new Headers({ authorization: "Bearer a.b.c", cookie: "session=1" })))).toBe("UNAUTHENTICATED");
    expect(code(() => proof(new Headers({ authorization: "Basic a.b.c" })))).toBe("UNAUTHENTICATED");
    expect(code(() => proof(new Headers({ authorization: `Bearer a.${"b".repeat(4096)}.c` })))).toBe("UNAUTHENTICATED");
  });
});

describe("claims", () => {
  test("reads claims from a three-part proof", () => {
    expect(claims(token(JSON.stringify({ sub: ALICE, organization_id: "org-1" }))))
      .toEqual({ organization: "org-1", subject: ALICE });
    expect(code(() => claims("only.two"))).toBe("UNAUTHENTICATED");
    expect(code(() => claims(token(JSON.stringify({ sub: "not-a-uuid", organization_id: "org-1" }))))).toBe("UNAUTHENTICATED");
  });
});

describe("member", () => {
  const headers = new Headers({ authorization: `Bearer ${token(JSON.stringify({ sub: ALICE, organization_id: "org-1" }))}` });

  test("asks Authorization about this plugin's route and permission", async () => {
    let asked: AuthorizationCheck | undefined;
    const who = await member(async (_, check) => {
      asked = check;
      return true;
    }, headers);
    expect(who).toEqual({ organization: "org-1", subject: ALICE });
    expect(asked).toEqual({
      organizationId: "org-1",
      action: PERMISSION,
      resource: { organizationId: "org-1", owner: PLUGIN, type: "platform.route", id: "api", capabilityVersion: "1.0.0" },
    });
  });

  test("a deny is FORBIDDEN and an authority failure propagates", async () => {
    await expect(member(async () => false, headers)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(member(async () => { throw new Fault("UNAVAILABLE"); }, headers)).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});

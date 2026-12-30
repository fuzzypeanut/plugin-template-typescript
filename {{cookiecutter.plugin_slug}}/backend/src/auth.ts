// Request authorization. Every application request must pass `member` before it touches data.
//
// The Gateway authenticates the browser session and forwards one scoped delegation proof as
// `Authorization: Bearer <proof>`. The plugin never trusts that proof on its own: it asks the
// platform Authorization service, which verifies the signature, expiry, organization, route and
// current policy for this exact proof. Only after an `allow` does the plugin use the claims.

import { Fault } from "./fault";
import { PERMISSION, PLUGIN, ROUTE } from "./plugin";

/** The authenticated member a request acts for, valid only after Authorization allowed it. */
export interface Member {
  organization: string;
  subject: string;
}

/** The Authorization contract's check request (POST /api/v1/authorization/check). */
export interface AuthorizationCheck {
  organizationId: string;
  action: string;
  resource: {
    organizationId: string;
    owner: string;
    type: string;
    id: string;
    capabilityVersion: string;
  };
}

/** Asks Authorization about one proof. Resolves to the decision; rejects with a Fault otherwise. */
export type Authority = (proof: string, check: AuthorizationCheck) => Promise<boolean>;

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extract exactly one bearer proof. Cookies must never reach a workload; reject them.
 * Repeated Authorization headers arrive joined by ", ", which the pattern rejects.
 */
export function proof(headers: Headers): string {
  const match = BEARER.exec(headers.get("authorization") ?? "");
  if (!match?.[1] || match[1].length > 4096 || headers.has("cookie")) {
    throw new Fault("UNAUTHENTICATED");
  }
  return match[1];
}

/** Read the unverified claims, only to know what to ask Authorization about. */
export function claims(token: string): Member {
  try {
    const body: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (typeof body === "object" && body !== null && "sub" in body && "organization_id" in body) {
      const { sub, organization_id } = body;
      if (typeof sub === "string" && UUID.test(sub) && typeof organization_id === "string" && organization_id) {
        return { organization: organization_id, subject: sub.toLowerCase() };
      }
    }
  } catch {
    // Fall through: a proof we cannot read is unauthenticated.
  }
  throw new Fault("UNAUTHENTICATED");
}

/**
 * Verify the delegation with the platform and return the member it authorizes. A handler that is mounted under another
 * route registration of plugin.json names that route and its permission.
 */
export async function member(authority: Authority, headers: Headers, route = ROUTE, permission = PERMISSION): Promise<Member> {
  const token = proof(headers);
  const who = claims(token);
  const allowed = await authority(token, {
    organizationId: who.organization,
    action: permission,
    resource: {
      organizationId: who.organization,
      owner: PLUGIN,
      type: "platform.route",
      id: route,
      capabilityVersion: "1.0.0",
    },
  });
  if (!allowed) throw new Fault("FORBIDDEN");
  return who;
}

/**
 * The real Authority: HTTPS to the platform Authorization service, trusting only the provisioned CA.
 * Redirects are refused. A 401 or 403 means no; anything unexpected fails closed as UNAVAILABLE.
 */
export function platformAuthority(origin: string, ca: string): Authority {
  const url = new URL("/api/v1/authorization/check", origin);
  if (url.protocol !== "https:") throw new Error("An HTTPS Authorization origin is required");
  return async (token, check) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(check),
        redirect: "manual",
        signal: AbortSignal.timeout(4000),
        tls: { ca, rejectUnauthorized: true },
      });
    } catch {
      throw new Fault("UNAVAILABLE");
    }
    if (response.status === 401 || response.status === 403) throw new Fault("FORBIDDEN");
    if (response.status !== 200) throw new Fault("UNAVAILABLE");
    const decision: unknown = await response.json().catch(() => null);
    if (typeof decision !== "object" || decision === null || !("decision" in decision)
        || (decision.decision !== "allow" && decision.decision !== "deny")) {
      throw new Fault("UNAVAILABLE");
    }
    return decision.decision === "allow";
  };
}

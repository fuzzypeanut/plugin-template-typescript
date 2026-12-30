// The example feature: each member keeps one greeting per organization.
// Replace it with your own; keep the shape: authorize first, then scope every query
// to the member's organization (and user, for personal data).

import type { SQL } from "bun";
import { type Authority, member } from "./auth";
import { Fault, body } from "./fault";

export const DEFAULT = "Hello, world!";
export const MAX_CHARS = 200;

interface Row {
  message: string;
  revision: string | number | bigint;
  updated_at: Date;
}

function greeting(row: Row | undefined): Response {
  return Response.json(row
    ? { message: row.message, revision: Number(row.revision), updatedAt: row.updated_at.toISOString() }
    : { message: DEFAULT, revision: 0, updatedAt: null });
}

/** Trim and validate a greeting: 1 to 200 characters, no control characters. */
export function validate(message: string): string {
  const trimmed = message.trim();
  const length = [...trimmed].length;
  if (length === 0 || length > MAX_CHARS || /\p{Cc}/u.test(trimmed)) throw new Fault("INVALID_REQUEST");
  return trimmed;
}

/** Parse `{"message": string}` and nothing else. */
export function update(request: Request, body: string): string {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "application/json") throw new Fault("INVALID_REQUEST");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Fault("INVALID_REQUEST");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)
      || Object.keys(value).join() !== "message" || !("message" in value) || typeof value.message !== "string") {
    throw new Fault("INVALID_REQUEST");
  }
  return validate(value.message);
}

export async function read(db: SQL, authority: Authority, request: Request): Promise<Response> {
  const who = await member(authority, request.headers);
  const [row] = await db<Row[]>`
    SELECT message, revision, updated_at FROM greeting
    WHERE organization = ${who.organization} AND subject = ${who.subject}`;
  return greeting(row);
}

export async function write(db: SQL, authority: Authority, request: Request): Promise<Response> {
  // Authorize before reading the body, so unauthenticated callers learn nothing from validation errors.
  const who = await member(authority, request.headers);
  const message = update(request, new TextDecoder().decode(await body(request)));
  const [row] = await db<Row[]>`
    INSERT INTO greeting (organization, subject, message) VALUES (${who.organization}, ${who.subject}, ${message})
    ON CONFLICT (organization, subject) DO UPDATE
        SET message = EXCLUDED.message, revision = greeting.revision + 1, updated_at = clock_timestamp()
    RETURNING message, revision, updated_at`;
  return greeting(row);
}

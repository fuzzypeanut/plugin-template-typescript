// Every failure maps to one status and a stable code. Never put internal detail in a response.

const STATUS = {
  INVALID_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  UNAVAILABLE: 503,
} as const;

export const MAX_BODY = 16 * 1024;

export type Code = keyof typeof STATUS;

export class Fault extends Error {
  constructor(readonly code: Code) {
    super(code);
  }

  response(): Response {
    return Response.json({ code: this.code }, { status: STATUS[this.code] });
  }
}

/** Run a handler; known faults become their response, anything else becomes UNAVAILABLE. */
export async function guarded(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    return (error instanceof Fault ? error : new Fault("UNAVAILABLE")).response();
  }
}

/** Read at most `limit` bytes of request body. */
export async function body(request: Request, limit = MAX_BODY): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > limit) throw new Fault("PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Every failure maps to one status and a stable code. Never put internal detail in a response.

const STATUS = {
  INVALID_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  UNAVAILABLE: 503,
} as const;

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

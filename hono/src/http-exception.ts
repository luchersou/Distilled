/**
 * An error that knows which HTTP response it should become.
 *
 * Throwing lets code deep inside a handler (or a helper it calls) abort the
 * request without threading a Response back up through every return. The
 * default error handler turns it into its response; any other error becomes
 * a generic 500 so internal details never leak to the client.
 */
export interface HTTPExceptionOptions {
  readonly message?: string
  /** A complete response to send instead of a plain-text one. */
  readonly res?: Response
  readonly cause?: unknown
}

export class HTTPException extends Error {
  readonly status: number
  readonly res: Response | undefined

  constructor(status = 500, options: HTTPExceptionOptions = {}) {
    super(options.message, { cause: options.cause })
    this.status = status
    this.res = options.res
  }

  getResponse(): Response {
    return this.res ?? new Response(this.message, { status: this.status })
  }
}

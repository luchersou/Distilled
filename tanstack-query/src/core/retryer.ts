/**
 * Runs an async function with retries, cancellation and pausing.
 *
 * Network requests fail for transient reasons, so a failed attempt is
 * retried (3 times by default) with exponential backoff. While waiting, the
 * device may go offline; instead of burning retries on a dead connection,
 * the Retryer *pauses* and resumes when the connection comes back.
 *
 * The Retryer only knows about one promise. It reports what happens through
 * callbacks (`onFail`, `onPause`, `onContinue`), and the Query turns those
 * into state changes the UI can show (`failureCount`, `fetchStatus: 'paused'`).
 */
import type { RetryDelayValue, RetryValue } from './types.ts'
import { sleep } from './utils.ts'

export interface CancelOptions {
  /** Restore the state from before the fetch started. */
  revert?: boolean
  /** Do not surface the cancellation as an error (a newer fetch replaced this one). */
  silent?: boolean
}

export class CancelledError extends Error {
  readonly revert: boolean
  readonly silent: boolean

  constructor(options: CancelOptions = {}) {
    super('CancelledError')
    this.revert = options.revert ?? false
    this.silent = options.silent ?? false
  }
}

export interface RetryerConfig<TData, TError> {
  fn: () => TData | Promise<TData>
  /** Called on cancel, e.g. to abort the HTTP request. */
  abort?: () => void
  onFail?: (failureCount: number, error: TError) => void
  onPause?: () => void
  onContinue?: () => void
  retry?: RetryValue<TError>
  retryDelay?: RetryDelayValue<TError>
  /** Whether attempts may run now (false while offline). */
  canRun: () => boolean
}

/** 1s, 2s, 4s, 8s... capped at 30s. */
export function defaultRetryDelay(failureCount: number): number {
  return Math.min(1000 * 2 ** failureCount, 30_000)
}

export class Retryer<TData, TError = Error> {
  readonly promise: Promise<TData>
  readonly #config: RetryerConfig<TData, TError>
  #resolve!: (value: TData) => void
  #reject!: (error: unknown) => void
  #failureCount = 0
  #isResolved = false
  #isRetryCancelled = false
  #continueFn: (() => void) | undefined

  constructor(config: RetryerConfig<TData, TError>) {
    this.#config = config
    this.promise = new Promise<TData>((resolve, reject) => {
      this.#resolve = resolve
      this.#reject = reject
    })
    if (config.canRun()) this.#run()
    else void this.#pause().then(() => this.#run())
  }

  get isPaused(): boolean {
    return this.#continueFn !== undefined
  }

  cancel(options?: CancelOptions): void {
    if (this.#isResolved) return
    this.#settle(() => this.#reject(new CancelledError(options)))
    this.#config.abort?.()
  }

  /** Lets the current attempt finish but stops further retries (nobody is waiting anymore). */
  cancelRetry(): void {
    this.#isRetryCancelled = true
  }

  continueRetry(): void {
    this.#isRetryCancelled = false
  }

  /** Resumes a paused retryer, if it is allowed to run now. */
  continue(): Promise<TData> {
    this.#continueFn?.()
    return this.promise
  }

  #run(): void {
    if (this.#isResolved) return
    let result: TData | Promise<TData>
    try {
      result = this.#config.fn()
    } catch (error) {
      result = Promise.reject(error)
    }
    Promise.resolve(result).then(
      (value) => this.#settle(() => this.#resolve(value)),
      (error: TError) => this.#onError(error),
    )
  }

  #onError(error: TError): void {
    if (this.#isResolved) return

    const { retry = 3, retryDelay = defaultRetryDelay } = this.#config
    const shouldRetry =
      retry === true ||
      (typeof retry === 'number' && this.#failureCount < retry) ||
      (typeof retry === 'function' && retry(this.#failureCount, error))

    if (this.#isRetryCancelled || !shouldRetry) {
      this.#settle(() => this.#reject(error))
      return
    }

    const delay = typeof retryDelay === 'function' ? retryDelay(this.#failureCount, error) : retryDelay
    this.#failureCount++
    this.#config.onFail?.(this.#failureCount, error)

    void sleep(delay)
      .then(() => (this.#config.canRun() ? undefined : this.#pause()))
      .then(() => {
        if (this.#isRetryCancelled) this.#settle(() => this.#reject(error))
        else this.#run()
      })
  }

  #pause(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#continueFn = () => {
        if (this.#isResolved || this.#config.canRun()) resolve()
      }
      this.#config.onPause?.()
    }).then(() => {
      this.#continueFn = undefined
      if (!this.#isResolved) this.#config.onContinue?.()
    })
  }

  #settle(settle: () => void): void {
    if (this.#isResolved) return
    this.#isResolved = true
    this.#continueFn?.()
    settle()
  }
}

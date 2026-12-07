/**
 * Backoff: how long to wait before the next attempt of a failed job.
 *
 * Retrying at once is often useless (the API that failed is still down) and
 * can make things worse (every client retries in lockstep). A backoff spreads
 * the retries out; jitter spreads them out between jobs too.
 *
 *   fixed        delay, delay, delay...
 *   exponential  delay, 2·delay, 4·delay...  (2^(attempt-1) · delay)
 *   custom       a function given to the worker; -1 means "do not retry"
 */
import type { Job } from './job.ts'

export interface BackoffOptions {
  readonly type: 'fixed' | 'exponential' | (string & {})
  readonly delay?: number
  /** 0..1: the delay becomes a random value in [delay·(1-jitter), delay]. */
  readonly jitter?: number
}

/** A custom strategy, set on the worker as `settings.backoffStrategy`. */
export type BackoffStrategy = (
  attemptsMade: number,
  type: string,
  error: Error,
  job: Job,
) => number | Promise<number>

const builtin: Record<string, (delay: number, jitter: number) => (attemptsMade: number) => number> = {
  fixed: (delay, jitter) => () => withJitter(delay, jitter),
  exponential: (delay, jitter) => (attemptsMade) => withJitter(Math.round(2 ** (attemptsMade - 1) * delay), jitter),
}

function withJitter(delay: number, jitter: number): number {
  if (jitter <= 0) return delay
  const minDelay = delay * (1 - jitter)
  return Math.floor(Math.random() * delay * jitter + minDelay)
}

/** A bare number means a fixed backoff of that many milliseconds. */
export function normalizeBackoff(backoff: number | BackoffOptions | undefined): BackoffOptions | undefined {
  if (typeof backoff === 'number') return { type: 'fixed', delay: backoff }
  return backoff
}

/** The delay before attempt number `attemptsMade + 1`, or undefined when there is no backoff. */
export function calculateBackoff(
  backoff: BackoffOptions | undefined,
  attemptsMade: number,
  error: Error,
  job: Job,
  customStrategy?: BackoffStrategy,
): number | Promise<number> | undefined {
  if (backoff === undefined) return undefined
  const strategy = builtin[backoff.type]
  if (strategy) return strategy(backoff.delay ?? 0, backoff.jitter ?? 0)(attemptsMade)
  if (customStrategy) return customStrategy(attemptsMade, backoff.type, error, job)
  throw new Error(`Unknown backoff strategy ${backoff.type}. Give a custom one in the worker's settings.`)
}

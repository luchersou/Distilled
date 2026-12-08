/**
 * The key layout: what a queue looks like inside Redis.
 *
 * A queue is not an object anywhere. It is a family of keys that share a
 * prefix, `bull:<queue name>:`, and every client that knows the name can
 * find them. The state of a job is simply *which structure holds its id*:
 *
 *   bull:emails:id             string  counter that hands out job ids
 *   bull:emails:<id>           hash    the job itself: name, data, opts, timestamps, result...
 *   bull:emails:<id>:lock      string  the token of the worker that owns it, with a TTL
 *
 *   bull:emails:wait           list    ready to run, FIFO: LPUSH in, RPOPLPUSH out
 *   bull:emails:prioritized    zset    ready to run, by priority (lower score first)
 *   bull:emails:delayed        zset    waiting for a timestamp (the score)
 *   bull:emails:active         list    taken by a worker
 *   bull:emails:completed      zset    finished, scored by finish time
 *   bull:emails:failed         zset    gave up, scored by finish time
 *   bull:emails:waiting-children  zset parents waiting for their children (flows)
 *
 *   bull:emails:marker         zset    wakes blocked workers: "a job is ready" or "a delayed job is due at T"
 *   bull:emails:stalled        set     active jobs suspected dead, checked on the next round
 *   bull:emails:stalled-check  string  a TTL key, so only one worker checks for stalled jobs at a time
 *   bull:emails:limiter        string  jobs started in the current rate-limit window, with a TTL
 *   bull:emails:pc             string  priority counter, to keep FIFO order within one priority
 *   bull:emails:meta           hash    queue settings: paused, global concurrency, rate limit
 *   bull:emails:events         stream  everything that happened, read by QueueEvents
 *
 * The original builds the same names in `queue-keys.ts`.
 */

export interface QueueKeys {
  /** `bull:<name>`. Parents in flows store this to find their queue. */
  readonly queueKey: string
  readonly id: string
  readonly wait: string
  readonly prioritized: string
  readonly delayed: string
  readonly active: string
  readonly completed: string
  readonly failed: string
  readonly waitingChildren: string
  readonly marker: string
  readonly stalled: string
  readonly stalledCheck: string
  readonly limiter: string
  readonly pc: string
  readonly meta: string
  readonly events: string
  /** `bull:<name>:<jobId>` */
  job(jobId: string): string
}

export function queueKeysFor(queueKey: string): QueueKeys {
  const key = (suffix: string) => `${queueKey}:${suffix}`
  return {
    queueKey,
    id: key('id'),
    wait: key('wait'),
    prioritized: key('prioritized'),
    delayed: key('delayed'),
    active: key('active'),
    completed: key('completed'),
    failed: key('failed'),
    waitingChildren: key('waiting-children'),
    marker: key('marker'),
    stalled: key('stalled'),
    stalledCheck: key('stalled-check'),
    limiter: key('limiter'),
    pc: key('pc'),
    meta: key('meta'),
    events: key('events'),
    job: key,
  }
}

export function queueKeys(name: string, prefix = 'bull'): QueueKeys {
  return queueKeysFor(`${prefix}:${name}`)
}

/** `bull:emails:42` → `{ queueKey: 'bull:emails', jobId: '42' }` */
export function splitJobKey(jobKey: string): { queueKey: string; jobId: string } {
  const index = jobKey.lastIndexOf(':')
  return { queueKey: jobKey.slice(0, index), jobId: jobKey.slice(index + 1) }
}

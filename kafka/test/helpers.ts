import { afterEach, beforeEach, vi } from 'vitest'
import { Cluster, type ClusterOptions } from '../src/index.ts'

/**
 * Fake clock and timers: the tests jump over session timeouts, lingers and
 * transaction timeouts. `setImmediate` stays real so promise chains can run.
 */
export function useFakeTime(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(1_700_000_000_000)
  })
  afterEach(() => {
    vi.useRealTimers()
  })
}

/** Moves the clock forward, firing timers and letting their promises settle. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
}

/** Runs the clock in small steps until the promise settles (or `maxMs` of fake time passes). */
export async function settle<T>(promise: Promise<T>, maxMs = 120_000, stepMs = 10): Promise<T> {
  let state: { ok: true; value: T } | { ok: false; error: unknown } | undefined
  promise.then(
    (value) => (state = { ok: true, value }),
    (error: unknown) => (state = { ok: false, error }),
  )
  for (let elapsed = 0; elapsed <= maxMs && !state; elapsed += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
  if (!state) throw new Error(`Did not settle within ${maxMs}ms of fake time`)
  if (!state.ok) throw state.error
  return state.value
}

/** Advances the clock until `condition` holds. */
export async function until(condition: () => boolean, maxMs = 60_000, stepMs = 10): Promise<void> {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += stepMs) {
    if (condition()) return
    await vi.advanceTimersByTimeAsync(stepMs)
  }
  throw new Error(`Condition not met within ${maxMs}ms of fake time`)
}

/** Faster settings than Kafka's defaults, so failures are noticed in fake seconds rather than minutes. */
export const FAST: ClusterOptions = {
  broker: {
    brokerHeartbeatIntervalMs: 100,
    replicaFetchBackoffMs: 50,
    replicaLagTimeMaxMs: 1000,
    groupInitialRebalanceDelayMs: 100,
  },
  controller: { brokerSessionTimeoutMs: 600 },
}

/** A started cluster per test, closed after it, with clients registered to close too. */
export function useCluster(options: ClusterOptions = FAST) {
  const context = {
    cluster: undefined as unknown as Cluster,
    closers: [] as Array<{ close(): Promise<void> }>,
    track<T extends { close(): Promise<void> }>(item: T): T {
      context.closers.push(item)
      return item
    },
  }
  beforeEach(async () => {
    context.closers = []
    context.cluster = await settle(Cluster.start(options))
  })
  afterEach(async () => {
    await settle(Promise.all(context.closers.map((item) => item.close().catch(() => {}))))
    await settle(context.cluster.close())
  })
  return context
}

/** The leader of a partition, according to the controller. */
export function leaderOf(cluster: Cluster, topic: string, partition = 0): number {
  return cluster.describe(topic)[partition]!.leader
}

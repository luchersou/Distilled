/**
 * The real timers, captured when this module is first imported.
 *
 * A test may install fake timers (`vi.useFakeTimers()`), which replace
 * `globalThis.setTimeout` and friends. The runner still needs real ones: a
 * test timeout must fire after 5 real seconds even while the test has frozen
 * time. So the runner never calls the globals; it calls these. Vitest does
 * the same with `getSafeTimers()`.
 */
const timers = {
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  setImmediate: globalThis.setImmediate.bind(globalThis),
  DateNow: Date.now.bind(Date),
  performanceNow: performance.now.bind(performance),
}

export function getSafeTimers(): typeof timers {
  return timers
}

/** Waits for the macrotask queue: everything already scheduled runs first. */
export const nextMacrotask = (): Promise<void> => new Promise((resolve) => timers.setImmediate(resolve))

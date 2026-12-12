/**
 * What a test file imports: `import { describe, it, expect, vi } from 'vitest'`.
 *
 * In a run started by this model, the worker maps the specifier `vitest` to
 * this file (node/worker.ts), so test files look the same as with the real
 * thing.
 */
import { addMatchers, globalExpect } from './expect/index.ts'
import { snapshotMatchers } from './snapshot/matchers.ts'

addMatchers(snapshotMatchers)

export const expect = globalExpect
export { createExpect } from './expect/index.ts'
export { describe, it, suite, test } from './runner/suite.ts'
export { afterAll, afterEach, beforeAll, beforeEach, onTestFailed, onTestFinished } from './runner/hooks.ts'
export { vi } from './integrations/vi.ts'

// The pieces, for tests and for drivers other than the CLI.
export { startTests } from './runner/run.ts'
export { collectTests } from './runner/collect.ts'
export { VitestTestRunner } from './runtime/test-runner.ts'
export type { File, Suite, Task, Test, TestContext, TaskResult } from './runner/types.ts'
export type { Mock } from './spy/index.ts'

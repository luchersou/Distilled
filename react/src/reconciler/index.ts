/**
 * The reconciler's public API, what a renderer builds on
 * (the `react-reconciler` package; ReactFiberReconciler.js).
 *
 *   const root = createContainer(container, hostConfig)
 *   updateContainer(<App />, root)     // root.render(<App />)
 *   updateContainer(null, root)        // root.unmount()
 */
import type { ReactNode } from '../react/element.ts'
import { createFiberRoot, enqueueRootUpdate, type FiberRoot } from './fiber.ts'
import type { HostConfig } from './host-config.ts'
import { markUpdateLaneFromFiberToRoot, requestUpdateLane, scheduleUpdateOnFiber } from './work-loop.ts'

export interface RootOptions {
  /** Errors thrown while rendering (the tree is cleared) or in effects. Default: reportError. */
  onUncaughtError?: (error: unknown) => void
}

export function createContainer(containerInfo: unknown, host: HostConfig, options: RootOptions = {}): FiberRoot {
  return createFiberRoot(containerInfo, host, options.onUncaughtError)
}

/** Queues a new element for the root, like a setState on the HostRoot fiber. */
export function updateContainer(element: ReactNode, root: FiberRoot): void {
  const current = root.current
  const lane = requestUpdateLane(current)
  enqueueRootUpdate(current, { lane, element })
  markUpdateLaneFromFiberToRoot(current, lane)
  scheduleUpdateOnFiber(root, current, lane)
}

export { flushSync, flushPassiveEffects, setCurrentUpdatePriority, getCurrentUpdatePriority } from './work-loop.ts'
export {
  ContinuousEventPriority,
  DefaultEventPriority,
  DiscreteEventPriority,
  type EventPriority,
} from './lanes.ts'
export type { Fiber, FiberRoot } from './fiber.ts'
export { HostComponent, HostText } from './fiber.ts'
export type { HostConfig } from './host-config.ts'

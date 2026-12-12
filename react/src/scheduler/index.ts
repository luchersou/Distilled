/**
 * The scheduler: a priority queue of tasks, run in short slices so the
 * browser can paint and handle input in between.
 *
 *   scheduleCallback(priority, cb)                     host macrotask (MessageChannel / setImmediate)
 *        │ expirationTime = now + timeout(priority)           │
 *        ▼                                                    ▼
 *   taskQueue (min-heap by expirationTime) ──► workLoop: run tasks in order until
 *                                              the 5 ms slice is used up, then yield
 *
 * It knows nothing about React. The reconciler gives it one task per root:
 * "render this root". That task checks `shouldYield()` between fibers, and
 * when it must stop it returns a *continuation*, a function to call next
 * time. The task keeps its place in the queue and resumes in the next
 * slice, unless a more urgent task arrived in the meantime.
 *
 * Priorities become deadlines. A task's sort key is `now + timeout`, so an
 * old Normal task eventually sorts before a new UserBlocking one, and a task
 * past its deadline runs even when the slice is over: nothing starves.
 *
 * This file is a model of packages/scheduler/src/forks/Scheduler.js. It drops
 * delayed tasks (the timer queue), profiling and `isInputPending`.
 */
import { peek, pop, push } from './min-heap.ts'

export type PriorityLevel = 1 | 2 | 3 | 4 | 5
export const ImmediatePriority = 1
export const UserBlockingPriority = 2
export const NormalPriority = 3
export const LowPriority = 4
export const IdlePriority = 5

/** Milliseconds until a task of each priority expires. Immediate is already late. */
const maxSigned31BitInt = 1073741823
const timeouts: Record<PriorityLevel, number> = {
  [ImmediatePriority]: -1,
  [UserBlockingPriority]: 250,
  [NormalPriority]: 5000,
  [LowPriority]: 10000,
  [IdlePriority]: maxSigned31BitInt,
}

/** How long one slice may run before yielding to the host (the browser's frame budget). */
export const frameInterval = 5

/**
 * A task's callback. It receives whether the task is past its deadline,
 * and may return a function to continue later: the work is unfinished.
 */
export type Callback = (didTimeout: boolean) => Callback | null | undefined | void

export interface Task {
  id: number
  callback: Callback | null
  priorityLevel: PriorityLevel
  expirationTime: number
  sortIndex: number
}

/** Where the scheduler gets time and macrotasks from. Tests swap in a mock (./mock.ts). */
export interface SchedulerHost {
  now(): number
  /** Call `flush` in a new macrotask, after the host had a chance to paint and handle input. */
  requestHostCallback(flush: () => void): void
}

const defaultHost: SchedulerHost = {
  now: () => performance.now(),
  requestHostCallback(flush) {
    // Browsers: MessageChannel, not setTimeout(0), which is clamped to 4 ms.
    if (typeof setImmediate === 'function') setImmediate(flush)
    else {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        flush()
      }
      channel.port2.postMessage(null)
    }
  },
}

let host: SchedulerHost = defaultHost
const taskQueue: Task[] = []
let taskIdCounter = 1
let currentTask: Task | null = null
let isHostCallbackScheduled = false
let isPerformingWork = false
let startTime = -1

export function setSchedulerHost(next: SchedulerHost | null): void {
  host = next ?? defaultHost
  taskQueue.length = 0
  isHostCallbackScheduled = false
  isPerformingWork = false
}

export function now(): number {
  return host.now()
}

export function scheduleCallback(priorityLevel: PriorityLevel, callback: Callback): Task {
  const currentTime = now()
  const expirationTime = currentTime + timeouts[priorityLevel]
  const task: Task = {
    id: taskIdCounter++,
    callback,
    priorityLevel,
    expirationTime,
    sortIndex: expirationTime,
  }
  push(taskQueue, task)
  // One macrotask runs many tasks: ask for one only if none is pending.
  if (!isHostCallbackScheduled && !isPerformingWork) {
    isHostCallbackScheduled = true
    host.requestHostCallback(performWorkUntilDeadline)
  }
  return task
}

/** Removing from the middle of a heap is costly: the task stays, with no callback, and is skipped. */
export function cancelCallback(task: Task): void {
  task.callback = null
}

/** True once this slice has used its 5 ms. Long-running tasks check it between units of work. */
export function shouldYield(): boolean {
  return now() - startTime >= frameInterval
}

export function getCurrentTask(): Task | null {
  return currentTask
}

/** The host macrotask: one slice of work. Asks for another macrotask if work remains. */
function performWorkUntilDeadline(): void {
  isHostCallbackScheduled = false
  startTime = now()
  let hasMoreWork = true
  try {
    hasMoreWork = workLoop(startTime)
  } finally {
    if (hasMoreWork && !isHostCallbackScheduled) {
      isHostCallbackScheduled = true
      host.requestHostCallback(performWorkUntilDeadline)
    }
  }
}

function workLoop(initialTime: number): boolean {
  let currentTime = initialTime
  isPerformingWork = true
  try {
    currentTask = peek(taskQueue)
    while (currentTask !== null) {
      // Out of time, and this task can still wait: give the host its turn.
      if (currentTask.expirationTime > currentTime && shouldYield()) break

      const callback = currentTask.callback
      if (typeof callback === 'function') {
        currentTask.callback = null
        const didTimeout = currentTask.expirationTime <= currentTime
        const continuation = callback(didTimeout)
        currentTime = now()
        if (typeof continuation === 'function') {
          // Unfinished: keep the task (and its place in the queue) and yield
          // right away, whatever time is left in the slice.
          currentTask.callback = continuation
          return true
        }
        if (currentTask === peek(taskQueue)) pop(taskQueue)
      } else {
        pop(taskQueue) // cancelled
      }
      currentTask = peek(taskQueue)
    }
    return currentTask !== null
  } finally {
    currentTask = null
    isPerformingWork = false
  }
}

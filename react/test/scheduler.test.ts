import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  cancelCallback,
  IdlePriority,
  ImmediatePriority,
  NormalPriority,
  scheduleCallback,
  shouldYield,
  UserBlockingPriority,
  type Callback,
} from '../src/scheduler/index.ts'
import { pop, push, type HeapNode } from '../src/scheduler/min-heap.ts'
import { installMockScheduler, type MockScheduler } from '../src/scheduler/mock.ts'

let scheduler: MockScheduler
beforeEach(() => {
  scheduler = installMockScheduler()
})
afterEach(() => scheduler.uninstall())

describe('min-heap', () => {
  test('pops by sortIndex, ties by insertion id', () => {
    const heap: HeapNode[] = []
    const values = [5, 1, 4, 1, 3, 9, 2]
    values.forEach((sortIndex, id) => push(heap, { id, sortIndex }))
    const order: string[] = []
    while (heap.length) {
      const node = pop(heap)!
      order.push(`${node.sortIndex}#${node.id}`)
    }
    expect(order).toEqual(['1#1', '1#3', '2#6', '3#4', '4#2', '5#0', '9#5'])
  })
})

describe('scheduler', () => {
  test('runs tasks by deadline: priority becomes now + timeout', () => {
    const log: string[] = []
    scheduleCallback(NormalPriority, () => void log.push('normal'))
    scheduleCallback(IdlePriority, () => void log.push('idle'))
    scheduleCallback(UserBlockingPriority, () => void log.push('user-blocking'))
    scheduleCallback(ImmediatePriority, () => void log.push('immediate'))
    expect(log).toEqual([]) // nothing runs synchronously
    scheduler.runSlice()
    expect(log).toEqual(['immediate', 'user-blocking', 'normal', 'idle'])
  })

  test('an old Normal task eventually sorts before a new UserBlocking one', () => {
    const log: string[] = []
    scheduleCallback(NormalPriority, () => void log.push('old normal'))
    scheduler.advanceTime(4900) // its deadline (5000) is now closer than 250 ms away
    scheduleCallback(UserBlockingPriority, () => void log.push('new user-blocking'))
    scheduler.runSlice()
    expect(log).toEqual(['old normal', 'new user-blocking'])
  })

  test('yields after 5 ms and continues in the next macrotask', () => {
    const log: string[] = []
    for (const name of ['a', 'b', 'c']) {
      scheduleCallback(NormalPriority, () => {
        log.push(name)
        scheduler.advanceTime(3)
      })
    }
    scheduler.runSlice()
    expect(log).toEqual(['a', 'b']) // 6 ms used: shouldYield() before c
    expect(scheduler.hasPendingWork()).toBe(true)
    scheduler.runSlice()
    expect(log).toEqual(['a', 'b', 'c'])
    expect(scheduler.hasPendingWork()).toBe(false)
  })

  test('a task that returns a function continues later, keeping its place', () => {
    const log: string[] = []
    let remaining = 5
    const work: Callback = () => {
      while (remaining > 0) {
        log.push(`unit ${remaining--}`)
        scheduler.advanceTime(2)
        if (shouldYield()) return work // out of time: continue in the next slice
      }
    }
    scheduleCallback(NormalPriority, work)
    scheduleCallback(NormalPriority, () => void log.push('next task'))
    scheduler.runSlice()
    expect(log).toEqual(['unit 5', 'unit 4', 'unit 3'])
    scheduler.runSlice()
    expect(log).toEqual(['unit 5', 'unit 4', 'unit 3', 'unit 2', 'unit 1', 'next task'])
  })

  test('cancelled tasks are skipped', () => {
    const log: string[] = []
    const task = scheduleCallback(NormalPriority, () => void log.push('cancelled'))
    scheduleCallback(NormalPriority, () => void log.push('kept'))
    cancelCallback(task)
    scheduler.runSlice()
    expect(log).toEqual(['kept'])
  })

  test('an expired task runs even when the slice is used up, and is told it timed out', () => {
    const log: string[] = []
    scheduleCallback(ImmediatePriority, (didTimeout) => {
      log.push(`first ${didTimeout}`)
      scheduler.advanceTime(10)
    })
    scheduleCallback(ImmediatePriority, (didTimeout) => void log.push(`second ${didTimeout}`))
    scheduler.runSlice()
    expect(log).toEqual(['first true', 'second true'])
  })
})

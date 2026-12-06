import { describe, expect, it } from 'vitest'
import { hashKey, partialMatchKey, replaceEqualDeep } from '../src/core/utils.ts'

describe('hashKey', () => {
  it('ignores the order of object keys', () => {
    expect(hashKey(['todos', { page: 1, done: true }])).toBe(hashKey(['todos', { done: true, page: 1 }]))
  })

  it('keeps array order significant', () => {
    expect(hashKey(['todos', 1])).not.toBe(hashKey([1, 'todos']))
  })
})

describe('partialMatchKey', () => {
  it('matches array prefixes', () => {
    expect(partialMatchKey(['todos', 1], ['todos'])).toBe(true)
    expect(partialMatchKey(['todos'], ['todos', 1])).toBe(false)
    expect(partialMatchKey(['users', 1], ['todos'])).toBe(false)
  })

  it('matches object subsets', () => {
    expect(partialMatchKey(['todos', { done: true, page: 2 }], ['todos', { done: true }])).toBe(true)
    expect(partialMatchKey(['todos', { done: false }], ['todos', { done: true }])).toBe(false)
  })
})

describe('replaceEqualDeep', () => {
  it('returns the previous value when nothing changed', () => {
    const previous = { todos: [{ id: 1, title: 'a' }], total: 1 }
    const next = { todos: [{ id: 1, title: 'a' }], total: 1 }
    expect(replaceEqualDeep(previous, next)).toBe(previous)
  })

  it('reuses unchanged subtrees and replaces changed ones', () => {
    const previous = { todos: [{ id: 1, title: 'a' }, { id: 2, title: 'b' }], meta: { page: 1 } }
    const next = { todos: [{ id: 1, title: 'a' }, { id: 2, title: 'B' }], meta: { page: 1 } }
    const result = replaceEqualDeep(previous, next)

    expect(result).toEqual(next)
    expect(result).not.toBe(previous)
    expect(result.meta).toBe(previous.meta)
    expect(result.todos[0]).toBe(previous.todos[0])
    expect(result.todos[1]).not.toBe(previous.todos[1])
  })

  it('detects added and removed keys', () => {
    const previous = { a: 1, b: 2 }
    expect(replaceEqualDeep(previous, { a: 1 })).not.toBe(previous)
    expect(replaceEqualDeep(previous, { a: 1, b: 2, c: 3 })).not.toBe(previous)
    expect(replaceEqualDeep([1, 2], [1, 2, 3])).toEqual([1, 2, 3])
  })

  it('leaves non-plain objects alone', () => {
    const date = new Date(0)
    expect(replaceEqualDeep(new Date(0), date)).toBe(date)
  })
})

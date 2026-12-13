// The state machine on its own: the MVCC store, watch, and leases.

import { describe, expect, it } from 'vitest'
import { ErrNotPrimary, Lessor } from '../src/lease/lessor.ts'
import { ErrCompacted, ErrFutureRev, KVStore, prefixEnd } from '../src/mvcc/kvstore.ts'
import { type WatchResponse, WatchableStore } from '../src/mvcc/watchable.ts'
import { applyRequest } from '../src/server/apply.ts'

function put(store: KVStore, key: string, value: string, lease = 0): number {
  const txn = store.write()
  txn.put(key, value, lease)
  return txn.end()
}

function del(store: KVStore, key: string, end?: string): number {
  const txn = store.write()
  txn.deleteRange(key, end)
  return txn.end()
}

describe('MVCC store', () => {
  it('every write transaction gets the next revision; keys keep version and create revision', () => {
    const s = new KVStore()
    expect(s.currentRev).toBe(1)
    expect(put(s, 'a', '1')).toBe(2)
    expect(put(s, 'b', '1')).toBe(3)
    expect(put(s, 'a', '2')).toBe(4)
    expect(s.range('a').kvs[0]).toEqual({ key: 'a', value: '2', createRevision: 2, modRevision: 4, version: 2, lease: 0 })
  })

  it('reads the past: the store at any revision not compacted', () => {
    const s = new KVStore()
    put(s, 'a', '1')
    put(s, 'a', '2')
    del(s, 'a')
    put(s, 'a', '3')
    expect(s.range('a', { rev: 2 }).kvs[0]?.value).toBe('1')
    expect(s.range('a', { rev: 3 }).kvs[0]?.value).toBe('2')
    expect(s.range('a', { rev: 4 }).kvs).toEqual([])
    // A key deleted and created again starts a new generation: version 1.
    expect(s.range('a').kvs[0]).toMatchObject({ value: '3', version: 1, createRevision: 5 })
    expect(() => s.range('a', { rev: 99 })).toThrow(ErrFutureRev)
  })

  it('ranges and prefixes come back sorted by key', () => {
    const s = new KVStore()
    for (const k of ['b/2', 'a', 'b/1', 'c']) put(s, k, k)
    expect(s.range('b/', { end: prefixEnd('b/') }).kvs.map((kv) => kv.key)).toEqual(['b/1', 'b/2'])
    expect(s.range('\0', { end: '\0' }).kvs.map((kv) => kv.key)).toEqual(['a', 'b/1', 'b/2', 'c'])
    expect(s.range('a', { end: 'c' }).count).toBe(3)
  })

  it('all changes in one transaction share a revision; reads inside it see them', () => {
    const s = new KVStore()
    const txn = s.write()
    txn.put('x', '1')
    txn.put('y', '1')
    expect(txn.range('x').kvs[0]?.value).toBe('1')
    expect(txn.end()).toBe(2)
    expect(s.range('x').kvs[0]?.modRevision).toBe(s.range('y').kvs[0]?.modRevision)
  })

  it('a transaction that changes nothing does not move the revision', () => {
    const s = new KVStore()
    expect(del(s, 'missing')).toBe(1)
  })

  it('compaction drops history before a revision, but keeps the latest value of every key', () => {
    const s = new KVStore()
    put(s, 'a', '1') // 2
    put(s, 'a', '2') // 3
    put(s, 'b', '1') // 4
    del(s, 'b') // 5
    s.compact(4)
    expect(() => s.range('a', { rev: 2 })).toThrow(ErrCompacted)
    expect(s.range('a', { rev: 4 }).kvs[0]?.value).toBe('2')
    expect(s.range('a').kvs[0]?.value).toBe('2')
    s.compact(5)
    expect(s.range('b').kvs).toEqual([])
    expect(s.eventsSince(0).map((e) => e.rev)).toEqual([3, 5]) // b's tombstone is the last change: kept
  })

  it('a snapshot restores the whole store, history included', () => {
    const s = new KVStore()
    put(s, 'a', '1')
    put(s, 'a', '2')
    const copy = new KVStore()
    copy.restore(s.snapshot())
    expect(copy.currentRev).toBe(3)
    expect(copy.range('a', { rev: 2 }).kvs[0]?.value).toBe('1')
    expect(put(copy, 'a', '3')).toBe(4)
  })
})

describe('watch', () => {
  it('sends each transaction’s changes in the range, with the revision', () => {
    const s = new WatchableStore()
    const got: WatchResponse[] = []
    s.watch('k/', { end: prefixEnd('k/') }, (r) => got.push(r))
    put(s, 'k/1', 'a')
    put(s, 'other', 'x')
    del(s, 'k/1')
    expect(got.map((r) => [r.revision, ...r.events.map((e) => `${e.type} ${e.kv.key}`)])).toEqual([
      [2, 'PUT k/1'],
      [4, 'DELETE k/1'],
    ])
  })

  it('a watch from a past revision replays history first, then follows live', () => {
    const s = new WatchableStore()
    put(s, 'a', '1')
    put(s, 'a', '2')
    const values: string[] = []
    s.watch('a', { startRev: 2 }, (r) => values.push(...r.events.map((e) => e.kv.value)))
    expect(values).toEqual(['1', '2'])
    put(s, 'a', '3')
    expect(values).toEqual(['1', '2', '3'])
  })

  it('a watch for compacted history is told so, and canceled', () => {
    const s = new WatchableStore()
    put(s, 'a', '1')
    put(s, 'a', '2')
    put(s, 'a', '3')
    s.compact(3)
    const got: WatchResponse[] = []
    s.watch('a', { startRev: 2 }, (r) => got.push(r))
    expect(got).toEqual([{ watchId: 1, events: [], revision: 4, compactRevision: 3 }])
    put(s, 'a', '4')
    expect(got).toHaveLength(1)
  })

  it('after a snapshot replaces the state, watchers catch up on what they missed', () => {
    const leader = new WatchableStore()
    const follower = new WatchableStore()
    const values: string[] = []
    follower.watch('a', {}, (r) => values.push(...r.events.map((e) => e.kv.value)))
    put(leader, 'a', '1')
    put(leader, 'a', '2')
    follower.restore(leader.snapshot())
    expect(values).toEqual(['1', '2'])
  })

  it('a canceled watch hears nothing more', () => {
    const s = new WatchableStore()
    const got: WatchResponse[] = []
    const id = s.watch('a', {}, (r) => got.push(r))
    s.cancel(id)
    put(s, 'a', '1')
    expect(got).toEqual([])
  })
})

describe('transactions', () => {
  it('compare, then one branch or the other, atomically', () => {
    const s = new WatchableStore()
    const lessor = new Lessor(() => 0)
    s.setLessor(lessor)
    put(s, 'lock', '')
    const acquire = () =>
      applyRequest(
        {
          type: 'txn',
          compare: [{ key: 'owner', target: 'version', result: '=', value: 0 }],
          success: [{ type: 'put', key: 'owner', value: 'me' }],
          failure: [{ type: 'range', key: 'owner' }],
        },
        s,
        lessor,
      )
    const first = acquire()
    expect(first.succeeded).toBe(true)
    const second = acquire()
    expect(second.succeeded).toBe(false)
    expect(second.responses?.[0]).toMatchObject({ type: 'range', kvs: [{ value: 'me' }] })
    expect(second.revision).toBe(first.revision) // a failed txn that only reads writes nothing
  })
})

describe('leases', () => {
  it('revoking a lease deletes its keys', () => {
    const s = new WatchableStore()
    const lessor = new Lessor(() => 0)
    s.setLessor(lessor)
    lessor.setRangeDeleter((keys) => {
      const txn = s.write()
      for (const k of keys) txn.deleteRange(k)
      txn.end()
    })
    lessor.grant(7, 10)
    put(s, 'svc/a', 'up', 7)
    put(s, 'svc/b', 'up', 7)
    put(s, 'other', 'x')
    lessor.revoke(7)
    expect(s.range('\0', { end: '\0' }).kvs.map((kv) => kv.key)).toEqual(['other'])
  })

  it('only the primary (the leader) times leases; a new primary gives each a full TTL', () => {
    let now = 0
    const lessor = new Lessor(() => now)
    lessor.grant(1, 5)
    now = 100_000
    expect(lessor.expiredLeases()).toEqual([]) // a follower never expires anything
    expect(() => lessor.renew(1)).toThrow(ErrNotPrimary)
    lessor.promote()
    expect(lessor.timeToLive(1).ttl).toBe(5)
    now += 4_000
    expect(lessor.expiredLeases()).toEqual([])
    lessor.renew(1)
    now += 4_000
    expect(lessor.expiredLeases()).toEqual([])
    now += 1_000
    expect(lessor.expiredLeases()).toEqual([1])
  })

  it('a key put again without the lease is detached from it', () => {
    const s = new WatchableStore()
    const lessor = new Lessor(() => 0)
    s.setLessor(lessor)
    lessor.grant(1, 10)
    put(s, 'k', 'v', 1)
    put(s, 'k', 'v2')
    expect(lessor.timeToLive(1).keys).toEqual([])
  })
})

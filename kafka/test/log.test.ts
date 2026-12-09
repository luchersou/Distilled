import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_TOPIC_CONFIG, KafkaError, Log, cleanLog, type TopicConfig } from '../src/index.ts'
import type { BatchInput } from '../src/protocol.ts'
import { useFakeTime } from './helpers.ts'

useFakeTime()

function log(config: Partial<TopicConfig> = {}): Log {
  return new Log('t-0', { ...DEFAULT_TOPIC_CONFIG, ...config })
}

function batch(records: Array<[key: string | null, value: string | null]>, producer: Partial<BatchInput> = {}): BatchInput {
  return {
    producerId: -1,
    producerEpoch: -1,
    baseSequence: -1,
    isTransactional: false,
    isControl: false,
    ...producer,
    records: records.map(([key, value]) => ({ key, value, timestamp: Date.now() })),
  }
}

const marker = (producerId: number, type: 'COMMIT' | 'ABORT', epoch = 0) =>
  batch([[type, null]], { producerId, producerEpoch: epoch, isTransactional: true, isControl: true })

const values = (log: Log) => [...log.batches()].flatMap((b) => (b.isControl ? [] : b.records.map((r) => `${r.offset}:${r.key}=${r.value}`)))

describe('segments and the sparse index', () => {
  it('gives every record the next offset and keeps batches whole', () => {
    const l = log()
    expect(l.appendAsLeader(batch([['a', '1'], ['b', '2']]), 0)).toEqual({ baseOffset: 0, lastOffset: 1, duplicate: false })
    expect(l.appendAsLeader(batch([['c', '3']]), 0)).toMatchObject({ baseOffset: 2, lastOffset: 2 })
    expect(l.logEndOffset).toBe(3)
    // Reading from the middle of a batch returns the whole batch; the reader skips what it has.
    expect(l.read(1, 1_000_000).map((b) => b.baseOffset)).toEqual([0, 2])
    expect(l.read(3, 1_000_000)).toEqual([])
  })

  it('rolls to a new segment past segment.bytes, and segments are named by their base offset', () => {
    const l = log({ segmentBytes: 200 })
    for (let i = 0; i < 10; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(50)]]), 0)
    expect(l.segments.length).toBeGreaterThan(3)
    expect(l.segments.map((s) => s.baseOffset)).toEqual([...l.segments.map((s) => s.baseOffset)].sort((a, b) => a - b))
    // A read in a later segment finds it, and reads continue across segment boundaries.
    const offsets = (from: number) => l.read(from, 1_000_000).map((b) => b.baseOffset)
    expect(offsets(7)[0]).toBe(7)
    expect(offsets(l.segments[1]!.baseOffset)[0]).toBe(l.segments[1]!.baseOffset)
  })

  it('rolls after segment.ms too', () => {
    const l = log({ segmentMs: 1000 })
    l.appendAsLeader(batch([['a', '1']]), 0)
    vi.advanceTimersByTime(1500)
    l.appendAsLeader(batch([['b', '2']]), 0)
    expect(l.segments.map((s) => s.baseOffset)).toEqual([0, 1])
  })

  it('indexes one batch per index.interval.bytes, not every batch', () => {
    const l = log({ indexIntervalBytes: 300 })
    for (let i = 0; i < 40; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(40)]]), 0)
    const segment = l.segments[0]!
    expect(segment.indexEntries).toBeGreaterThan(1)
    expect(segment.indexEntries).toBeLessThan(40 / 2)
    for (const offset of [0, 13, 27, 39]) expect(l.read(offset, 1)[0]!.baseOffset).toBe(offset)
  })

  it('returns at least one batch, even past maxBytes, and stops at maxOffset', () => {
    const l = log()
    l.appendAsLeader(batch([['a', 'x'.repeat(500)]]), 0)
    l.appendAsLeader(batch([['b', 'y']]), 0)
    expect(l.read(0, 10)).toHaveLength(1)
    expect(l.read(0, 1_000_000, 1)).toHaveLength(1) // below the high watermark, say
  })

  it('refuses offsets outside the log', () => {
    const l = log()
    l.appendAsLeader(batch([['a', '1']]), 0)
    expect(() => l.read(5, 100)).toThrow(KafkaError)
    try {
      l.read(5, 100)
    } catch (error) {
      expect((error as KafkaError).code).toBe('OFFSET_OUT_OF_RANGE')
    }
  })
})

describe('retention', () => {
  it('drops whole old segments, never the active one, and moves the log start', () => {
    const l = log({ segmentBytes: 100, retentionMs: 10_000 })
    for (let i = 0; i < 6; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(40)]]), 0)
    vi.advanceTimersByTime(20_000)
    l.appendAsLeader(batch([['new', 'x'.repeat(40)]]), 0)
    const deleted = l.deleteOldSegments(l.logEndOffset)
    expect(deleted).toBeGreaterThan(0)
    expect(l.logStartOffset).toBe(l.segments[0]!.baseOffset)
    expect(values(l).at(-1)).toBe('6:new=' + 'x'.repeat(40))
    expect(() => l.read(0, 100)).toThrow('outside')
  })

  it('never deletes what is above the high watermark', () => {
    const l = log({ segmentBytes: 100, retentionMs: 1 })
    for (let i = 0; i < 6; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(40)]]), 0)
    vi.advanceTimersByTime(100)
    expect(l.deleteOldSegments(0)).toBe(0)
  })

  it('deletes by size with retention.bytes', () => {
    const l = log({ segmentBytes: 100, retentionMs: -1, retentionBytes: 250 })
    for (let i = 0; i < 10; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(40)]]), 0)
    l.deleteOldSegments(l.logEndOffset)
    expect(l.size).toBeLessThanOrEqual(250 + 120)
    expect(l.logStartOffset).toBeGreaterThan(0)
  })

  it('leaves compacted topics alone', () => {
    const l = log({ segmentBytes: 100, retentionMs: 1, cleanupPolicy: 'compact' })
    for (let i = 0; i < 6; i++) l.appendAsLeader(batch([[`k${i}`, 'x'.repeat(40)]]), 0)
    vi.advanceTimersByTime(100)
    expect(l.deleteOldSegments(l.logEndOffset)).toBe(0)
  })
})

describe('compaction', () => {
  function compacted(config: Partial<TopicConfig> = {}) {
    return log({ cleanupPolicy: 'compact', segmentBytes: 120, ...config })
  }

  it('keeps only the latest value of each key, with the original offsets', () => {
    const l = compacted()
    const writes: Array<[string, string]> = [['a', '1'], ['b', '1'], ['a', '2'], ['c', '1'], ['b', '2'], ['a', '3'], ['d', '1'], ['e', '1']]
    for (const write of writes) l.appendAsLeader(batch([write]), 0)
    const result = cleanLog(l, l.logEndOffset)
    expect(result.recordsRemoved).toBeGreaterThan(0)
    const survivors = values(l)
    // The active segment is never cleaned, so only closed segments lose records.
    expect(survivors).not.toContain('0:a=1')
    expect(survivors).not.toContain('1:b=1')
    expect(survivors).toContain('5:a=3')
    const offsets = survivors.map((s) => Number(s.split(':')[0]))
    expect(offsets).toEqual([...offsets].sort((x, y) => x - y)) // gaps, but never reordered
  })

  it('keeps tombstones for delete.retention.ms, then removes them and the key is gone', () => {
    const l = compacted({ deleteRetentionMs: 60_000 })
    l.appendAsLeader(batch([['a', '1']]), 0)
    l.appendAsLeader(batch([['a', null]]), 0)
    for (let i = 0; i < 4; i++) l.appendAsLeader(batch([[`pad${i}`, 'x'.repeat(40)]]), 0)
    cleanLog(l, l.logEndOffset)
    expect(values(l)).toContain('1:a=null')
    expect(values(l)).not.toContain('0:a=1')
    vi.advanceTimersByTime(120_000)
    cleanLog(l, l.logEndOffset)
    expect(values(l).some((v) => v.includes(':a='))).toBe(false)
  })

  it('stops at the high watermark and at open transactions', () => {
    const l = compacted()
    l.appendAsLeader(batch([['a', '1']]), 0)
    l.appendAsLeader(batch([['a', '2']]), 0)
    l.appendAsLeader(batch([['a', '3']], { producerId: 7, producerEpoch: 0, isTransactional: true }), 0)
    for (let i = 0; i < 4; i++) l.appendAsLeader(batch([[`pad${i}`, 'x'.repeat(40)]]), 0)
    expect(cleanLog(l, 0).segmentsCleaned).toBe(0)
    cleanLog(l, l.logEndOffset)
    // a=3 sits in an open transaction: it does not count yet, so a=2 survives as the latest value.
    expect(values(l)).toContain('1:a=2')
    expect(values(l)).toContain('2:a=3')
    expect(values(l)).not.toContain('0:a=1')
  })

  it('drops records of aborted transactions, which never count as the latest value', () => {
    const l = compacted()
    l.appendAsLeader(batch([['a', 'committed']]), 0)
    l.appendAsLeader(batch([['a', 'aborted']], { producerId: 7, producerEpoch: 0, isTransactional: true }), 0)
    l.appendAsLeader(marker(7, 'ABORT'), 0)
    for (let i = 0; i < 4; i++) l.appendAsLeader(batch([[`pad${i}`, 'x'.repeat(40)]]), 0)
    cleanLog(l, l.logEndOffset)
    expect(values(l)).toContain('0:a=committed')
    expect(values(l)).not.toContain('1:a=aborted')
  })
})

describe('producer state', () => {
  const idem = (seq: number, epoch = 0, records: Array<[string, string]> = [['k', 'v']]) =>
    batch(records, { producerId: 1, producerEpoch: epoch, baseSequence: seq })

  it('recognises a retried batch and returns the original offsets', () => {
    const l = log()
    l.appendAsLeader(idem(0, 0, [['a', '1'], ['b', '2']]), 0)
    l.appendAsLeader(idem(2), 0)
    expect(l.appendAsLeader(idem(0, 0, [['a', '1'], ['b', '2']]), 0)).toEqual({ baseOffset: 0, lastOffset: 1, duplicate: true })
    expect(l.logEndOffset).toBe(3)
  })

  it('remembers only the last five batches', () => {
    const l = log()
    for (let seq = 0; seq < 6; seq++) l.appendAsLeader(idem(seq), 0)
    expect(l.appendAsLeader(idem(5), 0).duplicate).toBe(true)
    expect(() => l.appendAsLeader(idem(0), 0)).toThrow('expected sequence 6')
  })

  it('refuses a gap in the sequence, and a new producer that does not start at 0', () => {
    const l = log()
    l.appendAsLeader(idem(0), 0)
    expect(() => l.appendAsLeader(idem(2), 0)).toThrow(expect.objectContaining({ code: 'OUT_OF_ORDER_SEQUENCE_NUMBER' }))
    expect(() => l.appendAsLeader(batch([['k', 'v']], { producerId: 2, producerEpoch: 0, baseSequence: 4 }), 0)).toThrow('expected sequence 0')
  })

  it('fences an old epoch, and a new epoch starts its sequences again', () => {
    const l = log()
    l.appendAsLeader(idem(0, 0), 0)
    l.appendAsLeader(idem(0, 1), 0)
    expect(() => l.appendAsLeader(idem(1, 0), 0)).toThrow(expect.objectContaining({ code: 'INVALID_PRODUCER_EPOCH' }))
    expect(() => l.appendAsLeader(batch([['k', 'v']], { producerId: 1, producerEpoch: 0, baseSequence: 1, isTransactional: true }), 0)).toThrow(
      expect.objectContaining({ code: 'PRODUCER_FENCED' }),
    )
  })

  it('tracks open transactions (the first unstable offset) and indexes aborted ones', () => {
    const l = log()
    l.appendAsLeader(batch([['a', '1']]), 0)
    l.appendAsLeader(batch([['b', '1']], { producerId: 5, producerEpoch: 0, isTransactional: true }), 0)
    l.appendAsLeader(batch([['c', '1']], { producerId: 6, producerEpoch: 0, isTransactional: true }), 0)
    expect(l.producerState.firstUnstableOffset()).toBe(1)
    l.appendAsLeader(marker(5, 'ABORT'), 0)
    expect(l.producerState.firstUnstableOffset()).toBe(2)
    l.appendAsLeader(marker(6, 'COMMIT'), 0)
    expect(l.producerState.firstUnstableOffset()).toBeUndefined()
    expect(l.abortedTransactions(0, l.logEndOffset)).toEqual([{ producerId: 5, firstOffset: 1, lastOffset: 3, aborted: true }])
  })
})

describe('leader epochs and truncation', () => {
  it('answers where an epoch ended, and truncation rebuilds the derived state', () => {
    const l = log()
    l.appendAsLeader(batch([['a', '1'], ['b', '1']]), 0)
    l.assignEpochStartOffset(1, l.logEndOffset)
    l.appendAsLeader(batch([['c', '1']], { producerId: 3, producerEpoch: 0, isTransactional: true }), 1)
    l.appendAsLeader(batch([['d', '1']]), 1)
    expect(l.endOffsetForEpoch(0)).toEqual({ epoch: 0, endOffset: 2 })
    expect(l.endOffsetForEpoch(1)).toEqual({ epoch: 1, endOffset: 4 })
    expect(l.endOffsetForEpoch(5)).toEqual({ epoch: 1, endOffset: 4 }) // the largest epoch at or below 5
    l.truncateTo(2)
    expect(l.logEndOffset).toBe(2)
    expect(l.epochs).toEqual([{ epoch: 0, startOffset: 0 }])
    expect(l.producerState.firstUnstableOffset()).toBeUndefined() // the open transaction was truncated away
  })
})

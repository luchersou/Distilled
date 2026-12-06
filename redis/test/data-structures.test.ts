import { describe, expect, it } from 'vitest'
import { Dict } from '../src/storage/dict.ts'
import { SkipList } from '../src/storage/skiplist.ts'

describe('Dict', () => {
  it('stores, updates and deletes keys', () => {
    const dict = new Dict<number>()
    expect(dict.set('a', 1)).toBe(true)
    expect(dict.set('a', 2)).toBe(false)
    expect(dict.get('a')).toBe(2)
    expect(dict.has('b')).toBe(false)
    expect(dict.delete('a')).toBe(true)
    expect(dict.delete('a')).toBe(false)
    expect(dict.size).toBe(0)
  })

  it('grows incrementally, finding keys in both tables mid-rehash', () => {
    const dict = new Dict<number>()
    for (let i = 0; i < 4; i++) dict.set(`k${i}`, i)
    expect(dict.tableSizes).toEqual([4, 0])

    // The 5th key starts a resize: a second, bigger table appears...
    dict.set('k4', 4)
    expect(dict.isRehashing).toBe(true)
    expect(dict.tableSizes).toEqual([4, 8])

    // ...and every key is still reachable while entries are split across both.
    for (let i = 0; i <= 4; i++) expect(dict.get(`k${i}`)).toBe(i)

    // Each operation moves a bucket; eventually the old table is dropped.
    for (let i = 0; i < 10; i++) dict.get('k0')
    expect(dict.isRehashing).toBe(false)
    expect(dict.tableSizes).toEqual([8, 0])
  })

  it('never loses keys across many resizes', () => {
    const dict = new Dict<number>()
    for (let i = 0; i < 5000; i++) dict.set(`key:${i}`, i)
    expect(dict.size).toBe(5000)
    for (let i = 0; i < 5000; i++) expect(dict.get(`key:${i}`)).toBe(i)
    expect([...dict.keys()].length).toBe(5000)
  })

  it('shrinks when mostly empty', () => {
    const dict = new Dict<number>()
    for (let i = 0; i < 1000; i++) dict.set(`k${i}`, i)
    for (let i = 0; i < 1000; i++) dict.delete(`k${i}`)
    dict.set('x', 1)
    for (let i = 0; i < 300; i++) dict.get('x')

    expect(dict.size).toBe(1)
    expect(dict.tableSizes[0]).toBeLessThanOrEqual(8)
    expect(dict.get('x')).toBe(1)
  })

  it('returns random keys that exist', () => {
    const dict = new Dict<number>()
    expect(dict.randomKey()).toBeUndefined()
    for (let i = 0; i < 20; i++) dict.set(`k${i}`, i)
    for (let i = 0; i < 50; i++) expect(dict.has(dict.randomKey()!)).toBe(true)
  })
})

describe('SkipList', () => {
  it('orders by score, then by member', () => {
    const list = new SkipList()
    list.insert(2, 'b')
    list.insert(1, 'z')
    list.insert(2, 'a')
    list.insert(-5, 'neg')

    expect(list.range(0, list.length - 1)).toEqual([
      ['neg', -5],
      ['z', 1],
      ['a', 2],
      ['b', 2],
    ])
  })

  it('computes ranks and ranges', () => {
    const list = new SkipList()
    for (let i = 0; i < 100; i++) list.insert(i * 10, `m${i}`)

    expect(list.rank(0, 'm0')).toBe(0)
    expect(list.rank(500, 'm50')).toBe(50)
    expect(list.rank(500, 'missing')).toBeUndefined()
    expect(list.range(10, 12)).toEqual([
      ['m10', 100],
      ['m11', 110],
      ['m12', 120],
    ])
  })

  it('matches a sorted array under random inserts and deletes', () => {
    const list = new SkipList()
    let reference: Array<[string, number]> = []
    const sortReference = () =>
      reference.sort(([am, as], [bm, bs]) => as - bs || (am < bm ? -1 : am > bm ? 1 : 0))

    for (let i = 0; i < 2000; i++) {
      const member = `m${Math.floor(Math.random() * 300)}`
      const existing = reference.find(([m]) => m === member)
      if (existing) {
        expect(list.delete(existing[1], member)).toBe(true)
        reference = reference.filter(([m]) => m !== member)
      } else {
        const score = Math.floor(Math.random() * 50)
        list.insert(score, member)
        reference.push([member, score])
      }
    }
    sortReference()

    expect(list.length).toBe(reference.length)
    expect(list.range(0, list.length - 1)).toEqual(reference)
    reference.forEach(([member, score], index) => expect(list.rank(score, member)).toBe(index))
  })
})

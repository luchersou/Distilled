import { describe, expect, it } from 'vitest'
import { Database } from '../src/storage/database.ts'
import type { RedisObject } from '../src/storage/redis-object.ts'

function setup() {
  const clock = { now: 1_000_000 }
  const expired: string[] = []
  const db = new Database(0, { now: () => clock.now, onExpired: (key) => expired.push(key) })
  const value = (v: string): RedisObject => ({ type: 'string', value: v })
  return { clock, db, expired, value }
}

describe('lazy expiration', () => {
  it('hides and deletes a key as soon as it is read after its TTL', () => {
    const { clock, db, expired, value } = setup()
    db.set('session', value('abc'))
    db.setExpire('session', clock.now + 100)

    clock.now += 99
    expect(db.lookup('session')).toEqual(value('abc'))

    clock.now += 1
    expect(db.lookup('session')).toBeUndefined()
    expect(expired).toEqual(['session'])
    expect(db.size).toBe(0)
  })

  it('clears the TTL when a key is overwritten, unless asked to keep it', () => {
    const { clock, db, value } = setup()
    db.set('a', value('1'))
    db.setExpire('a', clock.now + 10)
    db.set('a', value('2'))
    expect(db.getExpire('a')).toBeUndefined()

    db.setExpire('a', clock.now + 10)
    db.set('a', value('3'), { keepTtl: true })
    expect(db.getExpire('a')).toBe(clock.now + 10)
  })
})

describe('active expiration', () => {
  it('removes expired keys that are never read again', () => {
    const { clock, db, value } = setup()
    for (let i = 0; i < 200; i++) {
      db.set(`temp:${i}`, value('x'))
      db.setExpire(`temp:${i}`, clock.now + 10)
    }
    for (let i = 0; i < 50; i++) db.set(`kept:${i}`, value('y'))

    clock.now += 10
    // Each cycle is bounded; a few cycles (like the server timer firing) clear everything.
    let cycles = 0
    while (db.expiresCount > 0 && cycles < 100) {
      db.activeExpireCycle()
      cycles++
    }

    expect(db.expiresCount).toBe(0)
    expect(db.size).toBe(50)
  })

  it('stops early when few sampled keys are expired', () => {
    const { clock, db, value } = setup()
    for (let i = 0; i < 1000; i++) {
      db.set(`k${i}`, value('x'))
      db.setExpire(`k${i}`, clock.now + (i === 0 ? 0 : 60_000))
    }

    // At most one key is expired, so the cycle does a single round of 20 samples.
    expect(db.activeExpireCycle()).toBeLessThanOrEqual(1)
    expect(db.expiresCount).toBeGreaterThanOrEqual(999)
  })
})

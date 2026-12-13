// A whole cluster, through the client, while things go wrong: members
// crash and restart from their disks, the network splits and drops
// messages, members join and leave. Time is simulated, so every run is the
// same.

import { describe, expect, it } from 'vitest'
import { compare, op } from '../src/client/client.ts'
import { Cluster } from '../src/sim/cluster.ts'
import { mulberry32 } from '../src/sim/scheduler.ts'

async function newCluster(options: ConstructorParameters<typeof Cluster>[0] = {}) {
  const cluster = new Cluster(options)
  await cluster.waitForLeader()
  return cluster
}

/** Every running member has applied the same state. */
function converged(c: Cluster): boolean {
  const states = [...c.servers.values()].map((s) => JSON.stringify(s.kv.range('\0', { end: '\0' })))
  return states.every((s) => s === states[0])
}

describe('basics', () => {
  it('put, get, delete, through any member', async () => {
    const c = await newCluster()
    const client = c.client()
    const { revision } = await c.run(client.put('a', '1'))
    expect(revision).toBe(2)
    await c.run(client.put('b/1', 'x'))
    await c.run(client.put('b/2', 'y'))
    expect((await c.run(client.get('b/', { prefix: true }))).kvs.map((kv) => kv.value)).toEqual(['x', 'y'])
    expect((await c.run(client.delete('b/', { prefix: true }))).deleted).toBe(2)
    expect((await c.run(client.get('a', { revision: 2 }))).kvs[0]?.value).toBe('1')
  })

  it('a linearizable read on a follower sees a write acknowledged a moment ago', async () => {
    const c = await newCluster()
    const leader = c.leader()!
    const follower = [...c.servers.values()].find((s) => s !== leader)!
    await c.run(leader.put('k', 'new'))
    // The follower may not have applied it yet; its ReadIndex waits until it has.
    expect((await c.run(follower.range('k'))).kvs[0]?.value).toBe('new')
  })

  it('a transaction is a compare-and-swap: a lock only one client gets', async () => {
    const c = await newCluster()
    const tryLock = (who: string) =>
      c.client().txn().if(compare.version('lock', '=', 0)).then(op.put('lock', who)).else(op.get('lock')).commit()
    const results = await c.run(Promise.all(['a', 'b', 'c'].map(tryLock)))
    expect(results.filter((r) => r.succeeded)).toHaveLength(1)
  })
})

describe('failures', () => {
  it('the leader crashes: another is elected, and no acknowledged write is lost', async () => {
    const c = await newCluster()
    const client = c.client()
    for (let i = 0; i < 5; i++) await c.run(client.put(`k${i}`, `${i}`))
    const old = c.leader()!.id
    c.crash(old)
    const leader = await c.waitForLeader()
    expect(leader.id).not.toBe(old)
    expect((await c.run(client.get('k', { prefix: true }))).count).toBe(5)
    await c.run(client.put('after', 'yes'))
    c.restart(old) // it rebuilds from its WAL, then catches up from the new leader
    await c.until(() => c.servers.get(old)!.kv.range('after').count === 1)
    expect(c.servers.get(old)!.node.raft.state).toBe('follower')
  })

  it('a partitioned minority cannot write or read linearizably; the majority goes on', async () => {
    const c = await newCluster({ size: 5 })
    const client = c.client()
    await c.run(client.put('k', 'before'))
    const old = c.leader()!.id
    const minority = [old, (old % 5) + 1]
    c.network.partition(
      minority,
      c.ids.filter((id) => !minority.includes(id)),
    )
    // The old leader still thinks it leads, until check-quorum makes it step down.
    await c.until(() => !!c.leader() && !minority.includes(c.leader()!.id))
    const newLeader = c.leader()!
    await c.run(newLeader.put('k', 'after'))

    const stale = c.servers.get(minority[0]!)!
    await expect(c.run(stale.put('k', 'lost'))).rejects.toThrow(/request timed out|no leader/)
    await expect(c.run(stale.range('k'))).rejects.toThrow(/request timed out/)
    // A serializable read answers anyway, from the member's own, stale, state.
    expect((await c.run(stale.range('k', { serializable: true }))).kvs[0]?.value).toBe('before')

    c.network.heal()
    await c.until(() => converged(c))
    expect((await c.run(stale.range('k'))).kvs[0]?.value).toBe('after')
  })

  it('every member crashes at once: all come back from their disks', async () => {
    const c = await newCluster()
    const client = c.client()
    for (let i = 0; i < 10; i++) await c.run(client.put(`k${i}`, `${i}`))
    for (const id of c.ids) c.crash(id)
    for (const id of c.ids) c.restart(id)
    await c.waitForLeader()
    expect((await c.run(client.get('k', { prefix: true }))).count).toBe(10)
  })

  it('a crash in the middle of a WAL write leaves a torn record: it is cut off on restart', async () => {
    const c = await newCluster()
    const follower = [...c.servers.values()].find((s) => s !== c.leader())!
    const disk = c.disks.get(follower.id)!
    // Append a half-written record that never got synced, then crash.
    disk.append('wal/0000000000000000.wal', Buffer.from([200, 0, 0, 0, 1, 2, 3]))
    c.crash(follower.id, 5)
    c.restart(follower.id)
    await c.run(c.client().put('k', 'v'))
    await c.until(() => c.servers.get(follower.id)!.kv.range('k').count === 1)
  })

  it('a lossy network with reordering slows things down, but every write lands once', async () => {
    const c = await newCluster({ seed: 3 })
    c.network.dropRate = 0.2
    // Lost appends are sent again (a follower rejects the gap, the leader
    // probes back). A proposal a follower forwards could be lost for good,
    // and time out: so these go to the leader.
    const leader = c.leader()!
    for (let i = 0; i < 10; i++) await c.run(leader.put('counter', `${i}`))
    c.network.dropRate = 0
    await c.until(() => converged(c))
    expect((await c.run(c.client().get('counter'))).kvs[0]).toMatchObject({ value: '9', version: 10 })
  })
})

describe('snapshots', () => {
  it('a member down for long gets a snapshot, then restarts from its own', async () => {
    const c = await newCluster({ snapshotCount: 20, catchUpEntries: 5 })
    const client = c.client()
    const down = [...c.servers.values()].find((s) => s !== c.leader())!.id
    c.crash(down)
    for (let i = 0; i < 60; i++) await c.run(client.put(`k${i}`, `${i}`))
    expect(c.leader()!.storage.firstIndex()).toBeGreaterThan(10) // the log it missed is gone
    c.restart(down)
    await c.until(() => converged(c))
    const member = c.servers.get(down)!
    expect(member.snapshotIndex).toBeGreaterThan(0)
    expect(member.kv.range('k', { end: 'l' }).count).toBe(60)

    c.crash(down)
    const restarted = c.restart(down)
    expect(restarted.snapshotIndex).toBeGreaterThan(0) // it started from its snapshot file
    expect(restarted.kv.range('k', { end: 'l' }).count).toBe(60)
  })
})

describe('membership', () => {
  it('a new member joins empty and catches up; a member leaves', async () => {
    const c = await newCluster()
    const client = c.client()
    await c.run(client.put('k', 'v'))
    const joined = await c.addMember(4)
    await c.until(() => joined.kv.range('k').count === 1)
    expect(c.leader()!.node.status().voters).toEqual([1, 2, 3, 4])

    const leaving = [...c.servers.values()].find((s) => s !== c.leader())!.id
    await c.removeMember(leaving)
    expect(c.leader()!.node.status().voters).not.toContain(leaving)
    await c.run(client.put('k', 'v2'))
    await c.until(() => converged(c))
  })
})

describe('leases', () => {
  it('a lease that is not kept alive expires, and its keys are deleted where every watcher sees it', async () => {
    const c = await newCluster()
    const client = c.client()
    const events: string[] = []
    client.watch('svc/', { prefix: true }, (r) => events.push(...r.events.map((e) => `${e.type} ${e.kv.key}`)))
    const lease = await c.run(client.lease.grant(2))
    await c.run(client.put('svc/a', 'up', { lease: lease.id }))
    await c.advance(1_000)
    expect((await c.run(client.get('svc/a'))).count).toBe(1)
    await c.advance(2_000)
    expect((await c.run(client.get('svc/a'))).count).toBe(0)
    expect(events).toEqual(['PUT svc/a', 'DELETE svc/a'])
  })

  it('keep-alives hold it; a new leader starts it over with a full TTL', async () => {
    const c = await newCluster()
    const client = c.client()
    const lease = await c.run(client.lease.grant(3))
    await c.run(client.put('k', 'v', { lease: lease.id }))
    for (let i = 0; i < 5; i++) {
      await c.advance(2_000)
      await c.run(client.lease.keepAlive(lease.id))
    }
    expect((await c.run(client.get('k'))).count).toBe(1)
    c.crash(c.leader()!.id)
    await c.waitForLeader()
    expect((await c.run(client.lease.timeToLive(lease.id))).ttl).toBe(3) // nobody knew the time left
    await c.advance(4_000)
    expect((await c.run(client.get('k'))).count).toBe(0)
  })
})

describe('watch', () => {
  it('survives its member crashing: the client watches again elsewhere, missing nothing', async () => {
    const c = await newCluster()
    const client = c.client()
    const seen: string[] = []
    client.watch('k', {}, (r) => seen.push(...r.events.map((e) => e.kv.value)))
    await c.run(client.put('k', '1'))
    await c.until(() => seen.length === 1)
    c.crash(1) // the member the client watches on
    await c.waitForLeader() // in case it was the leader: writes need a new one
    for (let i = 2; i <= 5; i++) await c.run(client.put('k', `${i}`))
    await c.until(() => seen.length === 5)
    expect(seen).toEqual(['1', '2', '3', '4', '5'])
  })

  it('a watch from a compacted revision is told where history starts now', async () => {
    const c = await newCluster()
    const client = c.client()
    for (let i = 0; i < 5; i++) await c.run(client.put('k', `${i}`))
    await c.run(client.compact(4))
    let compactRevision: number | undefined
    client.watch('k', { startRevision: 2 }, (r) => (compactRevision = r.compactRevision))
    await c.until(() => compactRevision !== undefined)
    expect(compactRevision).toBe(4)
  })
})

describe('randomized faults', () => {
  // FUZZ_SEEDS=200 npm test runs many more.
  const seeds = Array.from({ length: Number(process.env.FUZZ_SEEDS ?? 4) }, (_, i) => i + 1)
  for (const seed of seeds) {
    it(`seed ${seed}: one leader per term, identical state everywhere, no acknowledged write lost`, async () => {
      const c = await newCluster({ size: 5, seed })
      const random = mulberry32(seed * 7919)
      const leaderOfTerm = new Map<number, number>()
      const checkOneLeaderPerTerm = () => {
        for (const s of c.servers.values()) {
          if (s.node.raft.state !== 'leader') continue
          const known = leaderOfTerm.get(s.node.raft.term)
          if (known !== undefined && known !== s.id) throw new Error(`two leaders in term ${s.node.raft.term}: ${known} and ${s.id}`)
          leaderOfTerm.set(s.node.raft.term, s.id)
        }
      }
      c.scheduler.every(5, checkOneLeaderPerTerm)

      const acknowledged = new Map<string, string>()
      const writer = async (w: number) => {
        const client = c.client()
        client.retries = 3
        for (let i = 0; i < 25; i++) {
          const key = `w${w}/${i}`
          try {
            await client.put(key, `${seed}`)
            acknowledged.set(key, `${seed}`)
          } catch {} // timed out or no leader: unknown outcome, not counted
          await new Promise((r) => c.scheduler.schedule(50 + random() * 200, () => r(undefined)))
        }
      }
      const chaos = async () => {
        for (let round = 0; round < 12; round++) {
          const pick = random() < 0.5 && c.leader() ? c.leader()!.id : c.ids[Math.floor(random() * c.ids.length)]! // the leader, half the time
          const roll = random()
          if (roll < 0.4 && c.servers.has(pick) && c.servers.size > 3) c.crash(pick, Math.floor(random() * 30))
          else if (roll < 0.7) c.network.isolate(pick, c.ids)
          else c.network.dropRate = 0.1
          await new Promise((r) => c.scheduler.schedule(500 + random() * 1500, () => r(undefined)))
          c.network.heal()
          c.network.dropRate = 0
          for (const id of c.ids) if (!c.servers.has(id)) c.restart(id)
          await new Promise((r) => c.scheduler.schedule(300, () => r(undefined)))
        }
      }
      await c.run(Promise.all([writer(1), writer(2), writer(3), chaos()]), 600_000)

      await c.waitForLeader()
      await c.run(c.client().put('final', 'x'))
      await c.until(() => converged(c) && [...c.servers.values()].every((s) => s.kv.range('final').count === 1))
      const all = (await c.run(c.client().get('w', { prefix: true }))).kvs
      for (const [key, value] of acknowledged) expect(all.find((kv) => kv.key === key)?.value).toBe(value)
      expect(acknowledged.size).toBeGreaterThan(10)
      // Raft's log matching: every member has the same entries up to what it committed.
      const logs = [...c.servers.values()].map((s) => {
        const log = s.node.raft.raftLog
        return log.slice(log.firstIndex(), log.committed + 1).map((e) => `${e.index}/${e.term}`)
      })
      for (const log of logs) for (const e of log) for (const other of logs) {
        const index = Number(e.split('/')[0])
        const match = other.find((o) => Number(o.split('/')[0]) === index)
        if (match) expect(match).toBe(e)
      }
    })
  }
})

// A tour of the model: a 3-member cluster in simulated time, used through
// the client, then broken on purpose. Run: npm run example

import { Cluster, compare, op } from '../src/index.ts'

const step = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 66 - title.length))}`)
const raftLog: string[] = []
const c = new Cluster({ size: 3, seed: 7, snapshotCount: 30, catchUpEntries: 5, logger: (line) => raftLog.push(line) })
const showRaft = (filter: RegExp) => {
  for (const line of raftLog.splice(0)) if (filter.test(line)) console.log('  raft  ' + line)
}
const client = c.client()

step('1. An election')
const leader = await c.waitForLeader()
showRaft(/became|sees leader/)
console.log(`  member ${leader.id} leads, at term ${leader.node.raft.term}, after ${Math.round(c.now)} ms`)

step('2. Writes and reads, with revisions')
console.log('  put greeting=hello  →', JSON.stringify(await c.run(client.put('greeting', 'hello'))))
console.log('  put greeting=hi     → revision', (await c.run(client.put('greeting', 'hi'))).revision)
const now = await c.run(client.get('greeting'))
console.log('  get greeting        →', JSON.stringify(now.kvs[0]))
console.log('  get at revision 2   →', (await c.run(client.get('greeting', { revision: 2 }))).kvs[0]?.value)

step('3. Watch')
client.watch('jobs/', { prefix: true }, (r) => {
  for (const e of r.events) console.log(`  watch  ${e.type.padEnd(6)} ${e.kv.key}${e.type === 'PUT' ? ' = ' + e.kv.value : ''}  (rev ${e.kv.modRevision})`)
})
await c.run(client.put('jobs/1', 'queued'))
await c.run(client.put('jobs/2', 'queued'))
await c.run(client.delete('jobs/1'))

step('4. A transaction: a lock only one client gets')
const tryLock = (who: string) =>
  c.client().txn().if(compare.createRevision('lock', '=', 0)).then(op.put('lock', who)).else(op.get('lock')).commit()
const results = await c.run(Promise.all(['alice', 'bob', 'carol'].map(tryLock)))
for (const [i, r] of results.entries()) console.log(`  ${['alice', 'bob', 'carol'][i]!.padEnd(5)} → ${r.succeeded ? 'got the lock' : 'lock held by ' + (r.responses?.[0] as any).kvs[0].value}`)

step('5. A lease: keys that live only while kept alive')
const lease = await c.run(client.lease.grant(2))
await c.run(client.put('jobs/worker-a', 'alive', { lease: lease.id }))
console.log(`  lease ${lease.id}, TTL 2 s; nobody keeps it alive…`)
await c.advance(3_000)
console.log('  jobs/worker-a after 3 s →', (await c.run(client.get('jobs/worker-a'))).count === 0 ? 'gone' : 'still there')

step('6. The leader crashes')
const old = c.leader()!.id
c.crash(old)
const t0 = c.now
const next = await c.waitForLeader()
showRaft(/became|stepped/)
console.log(`  member ${next.id} leads at term ${next.node.raft.term}, ${Math.round(c.now - t0)} ms after the crash`)
console.log('  greeting is still   →', (await c.run(client.get('greeting'))).kvs[0]?.value)

step('7. It restarts from its disk, and catches up')
await c.run(client.put('greeting', 'welcome back'))
const back = c.restart(old)
showRaft(/restarted/)
await c.until(() => back.kv.range('greeting').kvs[0]?.value === 'welcome back')
console.log(`  member ${old}: greeting = ${back.kv.range('greeting').kvs[0]?.value}, as ${back.node.raft.state}`)

step('8. A partition: the minority side cannot answer')
const lone = [...c.servers.values()].find((s) => s.node.raft.state !== 'leader')!
c.network.isolate(lone.id, c.ids)
await c.run(c.leader()!.put('greeting', 'only the majority knows'))
try {
  await c.run(lone.range('greeting'))
} catch (error) {
  console.log(`  linearizable read on member ${lone.id} → ${(error as Error).message}`)
}
console.log(`  serializable read on member ${lone.id} → ${(await c.run(lone.range('greeting', { serializable: true }))).kvs[0]?.value} (stale)`)
c.network.heal()
await c.until(() => lone.kv.range('greeting').kvs[0]?.value === 'only the majority knows')
console.log(`  healed: member ${lone.id} reads → ${(await c.run(lone.range('greeting'))).kvs[0]?.value}`)

step('9. Snapshots: the log does not grow forever')
const behind = [...c.servers.values()].find((s) => s.node.raft.state !== 'leader')!.id
c.crash(behind)
for (let i = 0; i < 40; i++) await c.run(client.put(`counter`, `${i}`))
console.log(`  leader's log now starts at index ${c.leader()!.storage.firstIndex()}: member ${behind} missed what came before`)
const fresh = c.restart(behind)
await c.until(() => fresh.kv.range('counter').kvs[0]?.value === '39')
showRaft(/snapshot/)

step('10. A fourth member joins')
const joined = await c.addMember(4)
await c.until(() => joined.kv.range('counter').kvs[0]?.value === '39')
console.log(`  voters: ${c.leader()!.node.status().voters.join(', ')}; member 4 has counter = ${joined.kv.range('counter').kvs[0]?.value}`)

step('Totals')
console.log(`  ${Math.round(c.now / 1000)} s of simulated time, ${c.network.sent} messages, every member at revision ${[...c.servers.values()].map((s) => s.kv.currentRev).join(' / ')}`)
c.stop()

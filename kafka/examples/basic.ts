/**
 * Orders in, invoices out, exactly once: run with `npm run example`.
 *
 * A three-broker cluster runs in this process. A shop writes orders; a
 * group of billing workers reads them and, in one transaction per poll,
 * writes the invoices and commits its input offsets. Halfway through, a
 * broker dies and a worker is replaced by a new instance while the old one
 * is still running (a zombie). At the end, every order has exactly one
 * invoice. Timeouts are shortened so it runs in a few seconds.
 */
import { Cluster, Consumer, Producer, tpKey, type ConsumerRecord } from '../src/index.ts'

const start = Date.now()
const log = (who: string, message: string) => console.log(`${String(Date.now() - start).padStart(5)}ms  ${who.padEnd(9)} ${message}`)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const cluster = await Cluster.start({
  broker: { brokerHeartbeatIntervalMs: 50, replicaFetchWaitMaxMs: 100, replicaFetchBackoffMs: 50, replicaLagTimeMaxMs: 400, groupInitialRebalanceDelayMs: 100 },
  controller: { brokerSessionTimeoutMs: 300 },
})
await cluster.createTopic('orders', { partitions: 3 })
await cluster.createTopic('invoices', { partitions: 3 })

const describe = (topic: string) =>
  cluster
    .describe(topic)
    .map((p) => `${tpKey(p)}: leader ${p.leader} (epoch ${p.leaderEpoch}), isr [${p.isr}]`)
    .join('\n                    ')

console.log('--- the metadata log: every decision of the controller, in order ---')
const counts = new Map<string, number>()
for (const record of cluster.controller.log) counts.set(record.type, (counts.get(record.type) ?? 0) + 1)
console.log(`  ${[...counts].map(([type, n]) => `${n} × ${type}`).join(', ')}`)
log('cluster', describe('orders'))

// ── 1. The shop writes orders, keyed by customer ──────────────────────
const shop = new Producer(cluster, { clientId: 'shop' })
const customers = ['ana', 'bruno', 'carla', 'davi', 'eva', 'felipe']
let orderNumber = 0
async function placeOrders(count: number) {
  await Promise.all(
    Array.from({ length: count }, () => {
      const customer = customers[orderNumber % customers.length]!
      return shop.send({ topic: 'orders', key: customer, value: JSON.stringify({ order: ++orderNumber, customer }) })
    }),
  )
}
await placeOrders(12)
log('shop', `12 orders written; a customer's orders always land in the same partition:`)
for (const p of cluster.describe('orders')) {
  const records = [...cluster.broker(p.leader).logs.get(tpKey(p))!.batches()].flatMap((b) => b.records)
  log('', `  ${tpKey(p)}: ${[...new Set(records.map((r) => r.key))].join(', ')} (${records.length} records)`)
}

// ── 2. Billing workers: read, write invoices, commit offsets, all in one transaction ─
interface Worker {
  name: string
  consumer: Consumer
  producer: Producer
  stopped: boolean
  done: Promise<void>
}

function startWorker(name: string, transactionalId: string, failFirstTransaction = false): Worker {
  const consumer = new Consumer(cluster, {
    groupId: 'billing',
    clientId: name,
    isolationLevel: 'read_committed',
    autoOffsetReset: 'earliest',
    enableAutoCommit: false,
    heartbeatIntervalMs: 50,
    sessionTimeoutMs: 400,
    rebalanceTimeoutMs: 1000,
    fetchMaxWaitMs: 100,
  })
  const producer = new Producer(cluster, { clientId: name, transactionalId })
  const worker: Worker = { name, consumer, producer, stopped: false, done: Promise.resolve() }
  consumer.subscribe(['orders'], {
    onPartitionsAssigned: (tps) => log(name, `assigned ${tps.map(tpKey).join(', ') || 'nothing'}`),
  })
  worker.done = (async () => {
    await producer.initTransactions()
    while (!worker.stopped) {
      let records: ConsumerRecord[]
      try {
        records = await consumer.poll(100)
      } catch {
        continue
      }
      if (records.length === 0) continue
      try {
        producer.beginTransaction()
        for (const record of records) {
          const order = JSON.parse(record.value!) as { order: number; customer: string }
          await producer.send({ topic: 'invoices', key: order.customer, value: `invoice for order ${order.order}` })
        }
        await producer.sendOffsetsToTransaction(consumer.currentOffsets(), consumer.groupMetadata())
        if (failFirstTransaction) {
          failFirstTransaction = false
          throw new Error('the payment service timed out') // the invoices are in the log already
        }
        await producer.commitTransaction()
        log(name, `committed ${records.length} invoices + offsets ${consumer.currentOffsets().map((o) => `${tpKey(o)}@${o.offset}`).join(' ')}`)
      } catch (error) {
        const code = (error as { code?: string }).code ?? (error as Error).message
        log(name, `transaction failed: ${code}`)
        if (producer.transactionState === 'FATAL_ERROR') {
          log(name, 'fenced: a newer instance owns this transactional id; leaving the group')
          worker.stopped = true
          await consumer.close() // the rebalance gives its partitions to the live workers
          break
        }
        await producer.abortTransaction().catch(() => {})
        log(name, 'aborted: invoices and offsets rolled back; processing the same orders again')
        // Rewind to the committed offsets: the aborted records will be processed again.
        for (const [key, offset] of await consumer.committed(consumer.assignment())) {
          const tp = consumer.assignment().find((a) => tpKey(a) === key)!
          consumer.seek(tp, offset < 0 ? 0 : offset)
        }
      }
    }
  })()
  return worker
}

const workers = [startWorker('worker-1', 'billing-1', true), startWorker('worker-2', 'billing-2'), startWorker('worker-3', 'billing-3')]
await sleep(800)

// ── 3. A broker dies ──────────────────────────────────────────────────
const victim = cluster.describe('orders')[0]!.leader
log('ops', `killing broker ${victim}, the leader of orders-0`)
await cluster.stopBroker(victim)
await placeOrders(6)
await sleep(600)
log('cluster', describe('orders'))

// ── 4. A zombie: worker-2 is replaced while it still runs ─────────────
log('ops', 'starting a new instance of worker-2 (same transactional id); the old one is now a zombie')
workers.push(startWorker('worker-2b', 'billing-2'))
await placeOrders(6)
await sleep(1500)

log('ops', `restarting broker ${victim}`)
await cluster.startBroker(victim)
await sleep(800)
log('cluster', describe('orders'))

// ── 5. Check: every order has exactly one committed invoice ───────────
for (const worker of workers) worker.stopped = true
await Promise.all(workers.map((w) => w.done))
await Promise.all(workers.map((w) => w.consumer.close()))

const audit = new Consumer(cluster, { isolationLevel: 'read_committed', autoOffsetReset: 'earliest', fetchMaxWaitMs: 50 })
const raw = new Consumer(cluster, { isolationLevel: 'read_uncommitted', autoOffsetReset: 'earliest', fetchMaxWaitMs: 50 })
const partitions = [0, 1, 2].map((partition) => ({ topic: 'invoices', partition }))
audit.assign(partitions)
raw.assign(partitions)
const readAll = async (c: Consumer) => {
  const out: ConsumerRecord[] = []
  for (let i = 0; i < 5; i++) out.push(...(await c.poll(100)))
  return out
}
const committed = await readAll(audit)
const everything = await readAll(raw)
const perOrder = new Map<string, number>()
for (const record of committed) perOrder.set(record.value!, (perOrder.get(record.value!) ?? 0) + 1)
console.log('\n--- audit ---')
console.log(`  orders placed:                       ${orderNumber}`)
console.log(`  invoice records in the log:          ${everything.length} (read_uncommitted: aborted attempts included)`)
console.log(`  invoices a read_committed reader sees: ${committed.length}`)
console.log(`  orders with exactly one invoice:     ${[...perOrder.values()].filter((n) => n === 1).length}`)
console.log(`  orders with duplicates:              ${[...perOrder.values()].filter((n) => n > 1).length}`)

await cluster.close()
process.exit(0)

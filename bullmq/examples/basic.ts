/**
 * A small email pipeline: run with `npm run example`.
 *
 * Everything shares one in-memory store, as separate processes would share
 * one Redis server. Durations are short (milliseconds) so it runs in a few
 * seconds.
 */
import { FlowProducer, MemoryRedis, Queue, QueueEvents, Worker } from '../src/index.ts'

const connection = new MemoryRedis()
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const start = Date.now()
const log = (who: string, message: string) =>
  console.log(`${String(Date.now() - start).padStart(5)}ms  ${who.padEnd(9)} ${message}`)

// ── 1. A producer adds jobs; nothing runs them yet ──────────────────────
const emails = new Queue<{ to: string }, string>('emails', { connection })
await emails.add('welcome', { to: 'ana@example.com' })
await emails.add('welcome', { to: 'bruno@example.com' })
// Prioritized jobs live apart, in a sorted set; they run when no plain job is waiting.
await emails.add('password-reset', { to: 'carla@example.com' }, { priority: 1 })
await emails.add('newsletter', { to: 'davi@example.com' }, { delay: 300 })
await emails.add('welcome', { to: 'flaky@example.com' }, { attempts: 3, backoff: { type: 'exponential', delay: 100 } })

console.log('--- the queue, as keys in the store ---')
for (const key of connection.keys('bull:emails:').filter((key) => !/:\d+$/.test(key)).sort()) {
  console.log(`  ${key.padEnd(24)} ${connection.type(key)}`)
}
console.log(`  bull:emails:1             hash  ${JSON.stringify(connection.hgetall('bull:emails:1'))}\n`)

// ── 2. Anyone can follow the queue through its event stream ────────────
const events = new QueueEvents('emails', { connection })
events.on('completed', ({ jobId, returnvalue }: { jobId: string; returnvalue: string }) =>
  log('events', `job ${jobId} completed: ${returnvalue}`),
)
events.on('delayed', ({ jobId, delay: at }: { jobId: string; delay: number }) =>
  log('events', `job ${jobId} delayed until +${at - start}ms`),
)

// ── 3. Two workers, as two processes; the flaky address fails twice ───
let flakyCalls = 0
const sendEmail = (worker: string) => async (job: { id: string; name: string; data: { to: string } }) => {
  log(worker, `sending ${job.name} #${job.id} to ${job.data.to}`)
  await delay(50)
  if (job.data.to.startsWith('flaky') && ++flakyCalls < 3) throw new Error('SMTP timeout')
  return `sent to ${job.data.to}`
}
const workerA = new Worker('emails', sendEmail('worker-a'), { connection, concurrency: 2 })
const workerB = new Worker('emails', sendEmail('worker-b'), { connection })
for (const worker of [workerA, workerB]) {
  worker.on('failed', (job, error) => log('worker', `job ${job?.id} attempt ${job?.attemptsMade} failed: ${error.message}`))
}

await delay(800)
console.log('\ncounts:', await emails.getJobCounts('waiting', 'delayed', 'active', 'completed', 'failed'), '\n')

// ── 4. A worker dies mid-job; another one recovers the job ──────────────
const reports = new Queue('reports', { connection })
const opts = { connection, lockDuration: 200, stalledInterval: 200 }
const doomed = new Worker('reports', async () => {
  log('doomed', 'took the job... and the process dies')
  return new Promise<never>(() => {}) // never finishes
}, opts)
await reports.add('monthly', {})
await delay(50)
await doomed.close(true) // like kill -9: its locks stop being renewed

const rescuer = new Worker('reports', async (job) => {
  log('rescuer', `running job ${job.id} (it stalled ${job.stalledCounter} time)`)
  return 'report ready'
}, opts)
rescuer.on('stalled', (jobId) => log('rescuer', `job ${jobId} stalled: its lock expired, back to wait`))
const reportEvents = new QueueEvents('reports', { connection })
const [monthly] = await reports.getJobs(['active'])
log('main', `waiting for report: ${await monthly!.waitUntilFinished(reportEvents)}`)

// ── 5. A flow: the parent runs once every child has completed ───────────
console.log()
const flow = new FlowProducer({ connection })
const parts = new Worker('parts', async (job) => {
  log('parts', `rendering ${job.name}`)
  return `<${job.name}>`
}, { connection, concurrency: 3 })
const assembler = new Worker('documents', async (job) => {
  const children = await job.getChildrenValues<string>()
  log('documents', `assembling from ${Object.keys(children).join(', ')}`)
  return Object.values(children).join('')
}, { connection })
const tree = await flow.add({
  name: 'invoice',
  queueName: 'documents',
  children: ['header', 'items', 'footer'].map((name) => ({ name, queueName: 'parts' })),
})
const documentEvents = new QueueEvents('documents', { connection })
log('main', `invoice: ${await tree.job.waitUntilFinished(documentEvents)}`)

await Promise.all(
  [workerA, workerB, rescuer, parts, assembler, events, reportEvents, documentEvents].map((item) => item.close()),
)

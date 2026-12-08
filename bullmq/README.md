# BullMQ — conceptual model

A small, readable reimplementation of the core ideas behind
[**BullMQ**](https://github.com/taskforcesh/bullmq), the Redis-based job
queue for Node.js, in TypeScript. It is meant to be studied, not used in
production: about 1,900 lines of code (about 2,700 with comments) that show
how the real library works. BullMQ keeps all of its state in Redis and moves
jobs with Lua scripts. This model does the same on a small in-memory stand-in
for Redis, with the same key layout and one TypeScript function for each
script. You can look inside a queue key by key, as you would in `redis-cli`.

Original project: **https://github.com/taskforcesh/bullmq**

## Architecture in one picture

```
Queue.add ──addJob──► bull:q:<id>  (hash: name, data, opts, attempts, result...)
                      and its id goes into one of:
                        wait (list)   prioritized (zset)   delayed (zset)   waiting-children (zset)
                        + marker (zset) ── wakes one worker blocked in BZPOPMIN
                          │
                          │ moveToActive: promote due delayed jobs · rate limit · pause
                          ▼               wait → active, SET bull:q:<id>:lock <token> PX 30s
                        active ──► Worker: processor(job), up to `concurrency` at once
                          │          LockManager renews the lock every 15 s
          ┌───────────────┼──────────────────────┐
          ▼               ▼                      ▼
      completed         failed         attempts left: retryJob → wait
     (moveToFinished, which also         or moveToDelayed (backoff) → delayed
      takes the next job)

lock expired (the worker died)?  stalled check, in two rounds → back to wait
every step ──XADD──► bull:q:events (stream) ──XREAD BLOCK──► QueueEvents
each arrow is one script: it runs whole, with nothing in between
```

| Concept | Where |
| --- | --- |
| The store: six Redis types, TTLs, atomic `eval`, blocking `BZPOPMIN` / `XREAD` | [src/redis/memory-redis.ts](src/redis/memory-redis.ts) |
| The key layout: a queue is a family of keys | [src/queue-keys.ts](src/queue-keys.ts) |
| Shared script pieces: markers, delayed and priority scores, locks, retention, parents (`includes/*.lua`) | [src/scripts/includes.ts](src/scripts/includes.ts) |
| Adding a job (`addStandardJob`, `addDelayedJob`, `addPrioritizedJob`, `addParentJob`) | [src/scripts/add-job.ts](src/scripts/add-job.ts) |
| Taking a job: lock, rate limit, priorities, delayed promotion (`moveToActive`) | [src/scripts/move-to-active.ts](src/scripts/move-to-active.ts) |
| Finishing a job and fetching the next (`moveToFinished`) | [src/scripts/move-to-finished.ts](src/scripts/move-to-finished.ts) |
| Retrying, now or after a backoff (`retryJob`, `moveToDelayed`) | [src/scripts/retry.ts](src/scripts/retry.ts) |
| Lock renewal and stalled jobs (`extendLocks`, `moveStalledJobsToWait`) | [src/scripts/stalled.ts](src/scripts/stalled.ts) |
| Pause, counts, state, progress, promote, retry, remove, drain | [src/scripts/queue-ops.ts](src/scripts/queue-ops.ts) |
| Calling the scripts, error codes | [src/scripts/index.ts](src/scripts/index.ts), [src/errors.ts](src/errors.ts) |
| Jobs: the hash decoded, the retry decision, `waitUntilFinished` | [src/job.ts](src/job.ts) |
| Backoff strategies | [src/backoffs.ts](src/backoffs.ts) |
| The producer and inspection API | [src/queue-base.ts](src/queue-base.ts), [src/queue.ts](src/queue.ts) |
| The worker's main loop | [src/worker.ts](src/worker.ts) |
| Lock renewal timer | [src/lock-manager.ts](src/lock-manager.ts) |
| Listening to a queue from anywhere | [src/queue-events.ts](src/queue-events.ts) |
| Parent and child jobs | [src/flow-producer.ts](src/flow-producer.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies and no Redis server to install.

```bash
npm install
npm test          # the store, every script, workers, queue API, events and flows
npm run typecheck # tsc --noEmit
npm run example   # an email pipeline: retries, a dead worker's job recovered, a flow
```

## API

### Queues and workers

```ts
import { MemoryRedis, Queue, Worker, QueueEvents } from './src/index.ts'

const connection = new MemoryRedis() // shared by everything, like one Redis server

const queue = new Queue<{ to: string }, string>('emails', { connection })
await queue.add('welcome', { to: 'ana@example.com' }, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } })

const worker = new Worker<{ to: string }, string>(
  'emails',
  async (job) => {
    await job.updateProgress(50)
    return `sent to ${job.data.to}`
  },
  { connection, concurrency: 5 },
)
worker.on('completed', (job, result) => console.log(job.id, result))

const events = new QueueEvents('emails', { connection })
const job = await queue.add('welcome', { to: 'bruno@example.com' })
await job.waitUntilFinished(events) // 'sent to bruno@example.com'
```

### Job options

| Option | Default | Meaning |
| --- | --- | --- |
| `jobId` | the counter | A custom id. Adding a job whose id exists is a no-op (event `duplicated`). Must not be an integer. |
| `delay` | `0` | Milliseconds to wait in `delayed` before the job becomes ready. |
| `priority` | `0` | `1` (highest) to `2^21`. `0` means no priority: the plain FIFO list, which is faster. |
| `lifo` | `false` | Put the job at the front of the line. |
| `attempts` | `1` | Total tries, the first one included. |
| `backoff` | none | `{ type: 'fixed' \| 'exponential' \| <custom>, delay, jitter }`, or a number (fixed). |
| `removeOnComplete` / `removeOnFail` | keep all | `true` removes the job when it finishes, a number keeps that many, `{ count, age }` limits both (age in seconds). |
| `failParentOnFailure` | `false` | In a flow, a child that fails for good fails its parent. |

`Queue` also takes `defaultJobOptions`, merged under each job's own.

### Worker options

| Option | Default | Meaning |
| --- | --- | --- |
| `concurrency` | `1` | Jobs this worker runs at the same time. |
| `lockDuration` | `30000` | TTL of a job's lock, in ms. |
| `lockRenewTime` | `lockDuration / 2` | How often running jobs' locks are renewed. |
| `stalledInterval` | `30000` | How often to look for jobs whose worker died. |
| `maxStalledCount` | `1` | Times a job may stall before it fails. |
| `drainDelay` | `5` | Seconds to block on an empty queue before checking again. |
| `limiter` | none | `{ max, duration }`: at most `max` jobs start per `duration` ms, across all workers. |
| `name` | none | Stored on each job it runs, as `processedBy`. |
| `settings.backoffStrategy` | none | `(attemptsMade, type, error, job) => ms`. Return `-1` to stop retrying. |
| `autorun` | `true` | Start at once; with `false`, call `run()`. |

Worker events: `active`, `completed`, `failed` (on every failed attempt), `stalled`,
`drained`, `lockRenewalFailed`, `error`, `paused`, `resumed`, `closing`, `closed`.
Worker methods: `run()`, `pause()` / `resume()` (this worker only), `isRunning()`,
`isPaused()`, `activeCount`, and `close(force?)`. `close()` waits for
running jobs. `close(true)` does not wait, and the jobs are later recovered
as stalled, as if the process had been killed.

### Queue and Job

| Queue method | Description |
| --- | --- |
| `add(name, data, opts?)` / `addBulk(jobs)` | Adds jobs. `addBulk` is atomic: a worker sees all of them or none. |
| `getJob(id)` / `getJobs(states?)` | Reads jobs back from their hashes. |
| `getJobCounts(...states)` / `count()` | Counts per state, and the number of jobs not started yet. |
| `pause()` / `resume()` / `isPaused()` | Stops and restarts every worker of the queue. Running jobs finish. |
| `setGlobalConcurrency(n)` | At most `n` jobs of the queue run at once, across all workers. |
| `drain(delayed?)` | Removes the jobs that have not started. |
| `remove(id)` | Removes a job, unless a worker holds its lock. |

States are `waiting`, `prioritized`, `delayed`, `active`, `completed`,
`failed` and `waiting-children`.

| Job member | Description |
| --- | --- |
| `id`, `name`, `data`, `opts`, `timestamp` | What was added. |
| `attemptsMade`, `attemptsStarted`, `stalledCounter` | The `atm`, `ats` and `stc` fields of the hash. |
| `processedOn`, `finishedOn`, `returnvalue`, `failedReason`, `stacktrace`, `progress` | What happened to it. |
| `getState()` | One script that looks in every structure. |
| `updateProgress(value)` | Stores any JSON value and emits `progress`. |
| `promote()` / `retry(state?)` / `remove()` | Delayed → waiting now; run a finished job again; delete it. |
| `getChildrenValues()` | For a parent in a flow: its children's results, by child key. |
| `waitUntilFinished(queueEvents, ttl?)` | Resolves with the result or rejects with the failure, wherever the job ran. |

### QueueEvents

`new QueueEvents(name, { connection, lastEventId? })` reads the queue's event
stream and emits every entry, once as `completed` and once as `completed:<jobId>`.
Arguments are decoded (`returnvalue` and progress `data` from JSON, `delay`
to a number). By default it starts at the newest entry (`$`). With
`lastEventId` it starts after that entry, so a listener that restarts can
pick up the events it missed.

Events: `added`, `waiting`, `delayed`, `active`, `progress`, `completed`,
`failed` (only when the job has failed for good), `retries-exhausted`, `stalled`,
`waiting-children`, `duplicated`, `removed`, `paused`, `resumed`, `drained`.

### Flows

```ts
const flow = new FlowProducer({ connection })
const tree = await flow.add({
  name: 'invoice',
  queueName: 'documents',
  children: [
    { name: 'header', queueName: 'parts' },
    { name: 'items', queueName: 'parts', opts: { failParentOnFailure: true } },
  ],
})
// tree.job waits in `waiting-children` until both children complete;
// its processor reads their results with `await job.getChildrenValues()`.
```

### Behaviors that match BullMQ

- **Order:** plain jobs are taken before prioritized ones. Among prioritized
  jobs, the lower number goes first, then FIFO. Delayed jobs due in the same
  millisecond keep the order they were added in.
- **Exactly one owner:** a job leaves `wait` and gets its lock in a single
  script, so two workers never take the same job. A worker whose lock expired
  cannot complete, fail or retry the job: the script refuses with
  `Missing lock for job <id>`.
- **Stalled jobs** are found in two rounds: active jobs are marked in one
  round, and the ones still marked without a lock in the next round go back
  to `wait`. Only one worker per interval does the check.
- **Retries:** `attemptsMade` counts finished attempts. Without a backoff a
  failed job goes back to `wait`; with one it goes to `delayed`.
  `UnrecoverableError` skips the remaining attempts. The worker emits
  `failed` on every attempt; QueueEvents gets `failed` only at the end.
- **No polling:** idle workers block on the marker. Adding a job wakes one
  of them. A delayed job wakes one when it is due.
- **Pause** is global (`queue.pause()`, stored in `meta`) or per worker
  (`worker.pause()`). The rate limit and the global concurrency are shared by
  all workers of the queue.

### Building blocks

| Piece | What it shows |
| --- | --- |
| `MemoryRedis` | `eval(script)` runs a function atomically. Blocked clients are served after the script ends, as in Redis. `bzpopmin` and `xreadBlocking` wait without polling. |
| `Scripts` | One method per script. Each call is one round trip, and negative codes become errors. |
| `queueKeys(name)` | Every key name of a queue. |
| `LockManager` | Batched lock renewal, and how a lost lock is detected. |

## What this model leaves out

This model covers only the core of BullMQ. It does not include:

- a real Redis connection (ioredis or node-redis), Lua and msgpack, Redis
  Cluster hash tags, reconnection, and the Postgres backend
- job schedulers and repeatable jobs (cron, `every`), deduplication and
  debouncing, and moving jobs by hand (`DelayedError`, `WaitingChildrenError`,
  `moveToWaitingChildren`)
- sandboxed processors (child processes or worker threads), OpenTelemetry
  and metrics
- job logs, `updateData`, `changePriority`, `changeDelay`, `clean`,
  `obliterate` and pagination of `getJobs`
- flow options other than `failParentOnFailure` (`ignoreDependencyOnFailure`,
  `removeDependencyOnFailure`, `continueParentOnFailure`), `getFlow`, and
  removing a parent together with its children
- manual rate limiting (`queue.rateLimit`, `RateLimitError`) and
  `maxStartedAttempts`
- deferred failure of stalled jobs: since v6, the original marks a job that
  stalled too often and the next worker to take it fails it, while this model
  fails it at once, as older versions did
- in the store: binary-safe values, approximate stream trimming, and every
  command BullMQ does not use

## Tests

| File | What it proves |
| --- | --- |
| [test/memory-redis.test.ts](test/memory-redis.test.ts) | Lists, sorted sets and streams behave like Redis; lazy TTLs; atomic `eval` vs. read-then-write; blocked clients served in order, after the script, with timeout and abort |
| [test/scripts.test.ts](test/scripts.test.ts) | Each script on its keys: where `addJob` puts a job, `moveToActive` order, locks, pause, global concurrency and rate limit, refused results without the lock, retention, retries, both stalled rounds |
| [test/worker.test.ts](test/worker.test.ts) | Concurrency, no job run twice by three workers, priorities, exponential and custom backoff, `UnrecoverableError`, waking without polling, pause, rate limit, global concurrency, a dead worker's job recovered, lock renewal, a lost lock, `close` |
| [test/queue.test.ts](test/queue.test.ts) | Validation, default options, reading jobs back, counts, drain, remove, promote and retry, progress, `removeOnFail` |
| [test/events-flows.test.ts](test/events-flows.test.ts) | The event stream as QueueEvents sees it, `$` vs. `lastEventId`, `waitUntilFinished` (also after the fact), flows across queues and levels, `failParentOnFailure` |

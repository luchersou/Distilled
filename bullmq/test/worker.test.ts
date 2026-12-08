import { describe, expect, it } from 'vitest'
import { Queue, UnrecoverableError, Worker, type Job, type Processor, type WorkerOptions } from '../src/index.ts'
import { advance, deferred, flush, until, useConnection, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useConnection()

function queue<D = any, R = any>(name = 'q') {
  return ctx.track(new Queue<D, R>(name, { connection: ctx.connection }))
}

function worker<D = any, R = any>(processor: Processor<D, R>, opts: Partial<WorkerOptions> = {}, name = 'q') {
  return ctx.track(new Worker<D, R>(name, processor, { connection: ctx.connection, ...opts }))
}

describe('processing', () => {
  it('runs jobs in order and stores what the processor returns', async () => {
    const q = queue<{ n: number }, number>()
    const seen: string[] = []
    const w = worker<{ n: number }, number>(async (job) => job.data.n * 10, { name: 'worker-a' })
    w.on('active', (job) => seen.push(`active:${job.id}`))
    w.on('completed', (job, result) => seen.push(`completed:${job.id}=${result}`))

    await q.addBulk([{ name: 'a', data: { n: 1 } }, { name: 'b', data: { n: 2 } }])
    await until(() => seen.length === 4)
    expect(seen).toEqual(['active:1', 'completed:1=10', 'active:2', 'completed:2=20'])

    const job = await q.getJob('2')
    expect(job).toMatchObject({ returnvalue: 20, attemptsMade: 1, attemptsStarted: 1, finishedOn: Date.now() })
    expect(await job!.getState()).toBe('completed')
    expect(ctx.connection.hget(q.keys.job('2'), 'processedBy')).toBe('worker-a')
  })

  it('never runs more than `concurrency` jobs at once', async () => {
    const q = queue()
    let running = 0
    let maxRunning = 0
    const gates = Array.from({ length: 5 }, () => deferred())
    worker(
      async (job) => {
        running++
        maxRunning = Math.max(maxRunning, running)
        await gates[Number(job.id) - 1]!.promise
        running--
      },
      { concurrency: 2 },
    )
    for (let i = 0; i < 5; i++) await q.add('job', {})
    await until(() => running === 2)
    for (const gate of gates) {
      gate.resolve()
      await flush()
    }
    await until(async () => (await q.getJobCounts('completed')).completed === 5)
    expect(maxRunning).toBe(2)
  })

  it('never gives the same job to two workers', async () => {
    const q = queue()
    const runs = new Map<string, number>()
    const processor = async (job: Job) => {
      runs.set(job.id, (runs.get(job.id) ?? 0) + 1)
      await Promise.resolve()
    }
    for (let i = 0; i < 3; i++) worker(processor, { concurrency: 3 })
    await q.addBulk(Array.from({ length: 30 }, () => ({ name: 'job', data: {} })))
    await until(() => runs.size === 30, '30 jobs')
    expect([...runs.values()].every((count) => count === 1)).toBe(true)
  })

  it('takes plain jobs first, then by priority', async () => {
    const q = queue()
    await q.add('low', {}, { priority: 5 })
    await q.add('high', {}, { priority: 1 })
    await q.add('plain', {})
    const order: string[] = []
    worker(async (job) => void order.push(job.name))
    await until(() => order.length === 3)
    expect(order).toEqual(['plain', 'high', 'low'])
  })

  it('emits drained once when the queue runs dry', async () => {
    const q = queue()
    let drained = 0
    const w = worker(async () => {})
    w.on('drained', () => drained++)
    await until(() => drained === 1)
    await q.add('a', {})
    await q.add('b', {})
    await until(async () => (await q.getJobCounts('completed')).completed === 2)
    await advance(10_000)
    expect(drained).toBe(2)
  })
})

describe('failures and retries', () => {
  it('retries with exponential backoff: 1 s, then 2 s', async () => {
    const q = queue()
    const attemptsAt: number[] = []
    const start = Date.now()
    worker(async () => {
      attemptsAt.push(Date.now() - start)
      throw new Error('flaky')
    })
    await q.add('job', {}, { attempts: 3, backoff: { type: 'exponential', delay: 1000 } })
    await until(() => attemptsAt.length === 1)
    expect(await (await q.getJob('1'))!.getState()).toBe('delayed')
    await advance(1000)
    await advance(2000)
    await until(async () => (await q.getJob('1'))?.finishedOn !== undefined)

    expect(attemptsAt).toEqual([0, 1000, 3000])
    const job = await q.getJob('1')
    expect(job).toMatchObject({ attemptsMade: 3, failedReason: 'flaky' })
    expect(job!.stacktrace).toHaveLength(3)
    expect(await job!.getState()).toBe('failed')
  })

  it('retries at once without a backoff, and emits failed for every attempt', async () => {
    const q = queue()
    const failures: number[] = []
    const w = worker(async (job) => {
      if (job.attemptsMade < 2) throw new Error('not yet')
      return 'ok'
    })
    w.on('failed', (job) => failures.push(job!.attemptsMade))
    const job = await q.add('job', {}, { attempts: 5 })
    await until(async () => (await job.getState()) === 'completed')
    expect(failures).toEqual([1, 2])
    expect((await q.getJob(job.id))!.attemptsMade).toBe(3)
  })

  it('UnrecoverableError skips the remaining attempts', async () => {
    const q = queue()
    let calls = 0
    worker(async () => {
      calls++
      throw new UnrecoverableError('bad input')
    })
    const job = await q.add('job', {}, { attempts: 10 })
    await until(async () => (await job.getState()) === 'failed')
    expect(calls).toBe(1)
  })

  it('uses a custom backoff strategy, where -1 means stop', async () => {
    const q = queue()
    const delays: number[] = []
    let calls = 0
    worker(
      async () => {
        calls++
        throw new Error(calls === 1 ? 'slow down' : 'fatal')
      },
      {
        settings: {
          backoffStrategy: (attemptsMade, type, error) => {
            const delay = error.message === 'fatal' ? -1 : attemptsMade * 500
            delays.push(delay)
            return delay
          },
        },
      },
    )
    const job = await q.add('job', {}, { attempts: 10, backoff: { type: 'custom' } })
    await until(() => calls === 1)
    await advance(500)
    await until(async () => (await job.getState()) === 'failed')
    expect(delays).toEqual([500, -1])
    expect(calls).toBe(2)
  })
})

describe('waiting without polling', () => {
  it('an idle worker wakes as soon as a job is added', async () => {
    const q = queue()
    const done: string[] = []
    worker(async (job) => void done.push(job.id), { drainDelay: 3600 })
    await advance(1000)
    await q.add('a', {})
    await until(() => done.length === 1)
  })

  it('an idle worker wakes when a delayed job is due', async () => {
    const q = queue()
    const startedAt: number[] = []
    const start = Date.now()
    worker(async () => void startedAt.push(Date.now() - start), { drainDelay: 3600 })
    await q.add('later', {}, { delay: 10_000 })
    await advance(9_999)
    expect(startedAt).toEqual([])
    await advance(1)
    await until(() => startedAt.length === 1)
    expect(startedAt).toEqual([10_000])
  })
})

describe('pause, limits and concurrency across workers', () => {
  it('a paused queue stops every worker; running jobs still finish', async () => {
    const q = queue()
    const gate = deferred()
    const done: string[] = []
    worker(async (job) => {
      if (job.id === '1') await gate.promise
      done.push(job.id)
    })
    await q.add('a', {})
    await until(async () => (await q.getJobCounts('active')).active === 1)
    await q.pause()
    await q.add('b', {})
    gate.resolve()
    await advance(10_000)
    expect(done).toEqual(['1'])
    expect(await q.isPaused()).toBe(true)

    await q.resume()
    await until(() => done.length === 2)
  })

  it('a paused worker stops taking jobs, but others do not', async () => {
    const q = queue()
    const done: string[] = []
    const w = worker(async (job) => void done.push(job.id))
    w.pause()
    await q.add('a', {})
    await advance(1000)
    expect(done).toEqual([])
    w.resume()
    await until(() => done.length === 1)
  })

  it('rate limits jobs across the whole queue', async () => {
    const q = queue()
    const startedAt: number[] = []
    const start = Date.now()
    const opts = { limiter: { max: 2, duration: 1000 } }
    worker(async () => void startedAt.push(Date.now() - start), opts)
    worker(async () => void startedAt.push(Date.now() - start), opts)
    await q.addBulk(Array.from({ length: 5 }, () => ({ name: 'job', data: {} })))
    await until(() => startedAt.length === 2)
    await advance(1000)
    await until(() => startedAt.length === 4)
    await advance(1000)
    await until(() => startedAt.length === 5)
    expect(startedAt).toEqual([0, 0, 1000, 1000, 2000])
  })

  it('a global concurrency of 1 holds across two workers', async () => {
    const q = queue()
    await q.setGlobalConcurrency(1)
    let running = 0
    let maxRunning = 0
    const processor = async () => {
      running++
      maxRunning = Math.max(maxRunning, running)
      await advanceLater(10)
      running--
    }
    worker(processor, { concurrency: 5 })
    worker(processor, { concurrency: 5 })
    await q.addBulk(Array.from({ length: 6 }, () => ({ name: 'job', data: {} })))
    for (let i = 0; i < 20; i++) await advance(10)
    await until(async () => (await q.getJobCounts('completed')).completed === 6)
    expect(maxRunning).toBe(1)
  })
})

describe('locks and stalled jobs', () => {
  it('a job whose worker died is picked up by another worker', async () => {
    const q = queue()
    const opts = { lockDuration: 1000, stalledInterval: 1000 }
    const crashed = worker(() => new Promise(() => {}), opts) // never finishes
    await q.add('job', {})
    await until(async () => (await q.getJobCounts('active')).active === 1)
    await crashed.close(true) // like kill -9: the locks are no longer renewed

    const stalled: string[] = []
    const rescuer = worker(async () => 'rescued', opts)
    rescuer.on('stalled', (jobId) => stalled.push(jobId))
    await advance(1000)
    await advance(1000)
    await until(async () => (await q.getJob('1'))?.returnvalue === 'rescued')
    expect(stalled).toEqual(['1'])
    expect((await q.getJob('1'))!.stalledCounter).toBe(1)
  })

  it('a job that runs longer than the lock keeps it, thanks to renewal', async () => {
    const q = queue()
    const opts = { lockDuration: 1000, stalledInterval: 500 }
    const stalled: string[] = []
    const w = worker(async () => {
      await advanceLater(5000)
      return 'slow but fine'
    }, opts)
    w.on('stalled', (id) => stalled.push(id))
    worker(async () => 'other', opts).on('stalled', (id) => stalled.push(id))
    await q.add('job', {})
    for (let i = 0; i < 12; i++) await advance(500)
    await until(async () => (await q.getJob('1'))?.returnvalue === 'slow but fine')
    expect(stalled).toEqual([])
  })

  it('a worker that lost its lock cannot finish the job: the result is refused', async () => {
    const q = queue()
    // Renewal comes too late, so the lock expires while the job runs.
    const slow = worker(
      async () => {
        await advanceLater(3000)
        return 'late'
      },
      { lockDuration: 1000, lockRenewTime: 60_000, stalledInterval: 60_000 },
    )
    const errors: string[] = []
    slow.on('error', (error) => errors.push(error.message))
    await q.add('job', {})
    await until(async () => (await q.getJobCounts('active')).active === 1)

    for (let i = 0; i < 3; i++) await advance(1000)
    await until(() => errors.length === 1)
    expect(errors[0]).toBe('Missing lock for job 1. moveToFinished')
    expect(await (await q.getJob('1'))!.getState()).toBe('active')
  })
})

describe('closing', () => {
  it('close() waits for running jobs; close(true) does not', async () => {
    const q = queue()
    const gate = deferred()
    const w = worker(() => gate.promise.then(() => 'done'))
    await q.add('job', {})
    await until(async () => (await q.getJobCounts('active')).active === 1)

    let closed = false
    void w.close().then(() => (closed = true))
    await flush()
    expect(closed).toBe(false)
    gate.resolve()
    await until(() => closed)
    expect(await (await q.getJob('1'))!.getState()).toBe('completed')
  })
})

/** A processor step that takes `ms` of (fake) time. */
function advanceLater(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

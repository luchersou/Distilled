import { describe, expect, it } from 'vitest'
import { Queue, Worker } from '../src/index.ts'
import { advance, until, useConnection, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useConnection()

function queue(opts: Partial<ConstructorParameters<typeof Queue>[1]> = {}) {
  return ctx.track(new Queue('q', { connection: ctx.connection, ...opts }))
}

describe('Queue', () => {
  it('validates names and options', async () => {
    expect(() => new Queue('', { connection: ctx.connection })).toThrow('Queue name must be provided')
    expect(() => new Queue('a:b', { connection: ctx.connection })).toThrow('Queue name cannot contain :')
    const q = queue()
    await expect(q.add('a', {}, { priority: -1 })).rejects.toThrow('Priority should be between 0 and 2097152')
    await expect(q.add('a', {}, { jobId: '42' })).rejects.toThrow('Custom Ids cannot be integers')
  })

  it("applies default job options under each job's own", async () => {
    const q = queue({ defaultJobOptions: { attempts: 3, priority: 2 } })
    const job = await q.add('a', {}, { priority: 7 })
    expect(job.opts).toEqual({ attempts: 3, priority: 7 })
  })

  it('reads a job back from its hash', async () => {
    const q = queue()
    const added = await q.add('email', { to: 'someone' }, { delay: 500 })
    const read = await q.getJob(added.id)
    expect(read).toMatchObject({ id: '1', name: 'email', data: { to: 'someone' }, delay: 500, timestamp: Date.now() })
    expect(await read!.getState()).toBe('delayed')
    expect(await q.getJob('nope')).toBeUndefined()
  })

  it('counts and lists jobs by state', async () => {
    const q = queue()
    await q.add('a', {})
    await q.add('b', {})
    await q.add('p', {}, { priority: 1 })
    await q.add('d', {}, { delay: 1000 })
    expect(await q.getJobCounts('waiting', 'prioritized', 'delayed', 'active')).toEqual({
      waiting: 2,
      prioritized: 1,
      delayed: 1,
      active: 0,
    })
    expect(await q.count()).toBe(4)
    expect((await q.getJobs(['waiting'])).map((job) => job.name)).toEqual(['a', 'b'])
  })

  it('drain removes jobs that have not started, delayed ones only when asked', async () => {
    const q = queue()
    await q.add('a', {})
    await q.add('d', {}, { delay: 1000 })
    await q.drain()
    expect(await q.getJobCounts('waiting', 'delayed')).toEqual({ waiting: 0, delayed: 1 })
    expect(await q.getJob('1')).toBeUndefined()
    await q.drain(true)
    expect(await q.count()).toBe(0)
  })

  it('removes a job, but not while a worker holds its lock', async () => {
    const q = queue()
    await q.add('a', {})
    expect(await q.remove('1')).toBe(true)
    expect(await q.getJob('1')).toBeUndefined()

    await q.add('b', {})
    ctx.track(new Worker('q', () => new Promise(() => {}), { connection: ctx.connection }))
    await until(async () => (await q.getJobCounts('active')).active === 1)
    expect(await q.remove('2')).toBe(false)
  })

  it('promotes a delayed job and retries a failed one', async () => {
    const q = queue()
    const ran: string[] = []
    ctx.track(
      new Worker(
        'q',
        async (job) => {
          ran.push(job.name)
          if (ran.length === 1) throw new Error('first run fails')
        },
        { connection: ctx.connection },
      ),
    )
    const job = await q.add('later', {}, { delay: 60_000 })
    await job.promote()
    await until(async () => (await job.getState()) === 'failed')

    const failed = (await q.getJob(job.id))!
    expect(failed.failedReason).toBe('first run fails')
    await failed.retry()
    await until(async () => (await job.getState()) === 'completed')
    expect(ran).toEqual(['later', 'later'])
    expect((await q.getJob(job.id))!.failedReason).toBeUndefined()
  })

  it('stores progress on the job', async () => {
    const q = queue()
    ctx.track(
      new Worker(
        'q',
        async (job) => {
          await job.updateProgress({ percent: 50 })
          await advance(0)
        },
        { connection: ctx.connection },
      ),
    )
    const job = await q.add('a', {})
    await until(async () => (await job.getState()) === 'completed')
    expect((await q.getJob(job.id))!.progress).toEqual({ percent: 50 })
  })

  it('removeOnFail keeps only the newest failed jobs', async () => {
    const q = queue({ defaultJobOptions: { removeOnFail: 2 } })
    ctx.track(new Worker('q', async () => Promise.reject(new Error('no')), { connection: ctx.connection }))
    await q.addBulk(Array.from({ length: 4 }, () => ({ name: 'job', data: {} })))
    await until(async () => (await q.getJobCounts('waiting', 'active')).waiting === 0)
    await until(async () => (await q.getJobCounts('active')).active === 0)
    expect((await q.getJobs(['failed'])).map((job) => job.id).sort()).toEqual(['3', '4'])
    expect(await q.getJob('1')).toBeUndefined()
  })
})

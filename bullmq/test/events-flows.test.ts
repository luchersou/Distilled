import { describe, expect, it } from 'vitest'
import { FlowProducer, Queue, QueueEvents, Worker, type Processor } from '../src/index.ts'
import { advance, until, useConnection, useFakeTime } from './helpers.ts'

useFakeTime()
const ctx = useConnection()

const queue = (name = 'q') => ctx.track(new Queue(name, { connection: ctx.connection }))
const worker = (name: string, processor: Processor, opts = {}) =>
  ctx.track(new Worker(name, processor, { connection: ctx.connection, ...opts }))
const queueEvents = (name = 'q', opts = {}) => ctx.track(new QueueEvents(name, { connection: ctx.connection, ...opts }))

describe('QueueEvents', () => {
  it('hears every transition, from any worker, with decoded values', async () => {
    const q = queue()
    const events = queueEvents()
    await events.waitUntilReady()
    const log: string[] = []
    for (const name of ['added', 'waiting', 'active', 'progress', 'completed', 'delayed', 'failed']) {
      events.on(name, (args: Record<string, unknown>) => log.push(`${name}:${JSON.stringify(args)}`))
    }
    worker('q', async (job) => {
      if (job.name === 'bad') throw new Error('nope')
      await job.updateProgress(50)
      return { ok: true }
    })
    await q.add('good', {})
    await until(() => log.some((line) => line.startsWith('completed')))
    expect(log).toEqual([
      'added:{"jobId":"1","name":"good"}',
      'waiting:{"jobId":"1"}',
      'active:{"jobId":"1","prev":"waiting"}',
      'progress:{"jobId":"1","data":50}',
      'completed:{"jobId":"1","returnvalue":{"ok":true},"prev":"active"}',
    ])

    log.length = 0
    await q.add('bad', {}, { attempts: 2, backoff: 1000 })
    await until(() => log.some((line) => line.startsWith('delayed')))
    await advance(1000)
    await until(() => log.some((line) => line.startsWith('failed')))
    expect(log.filter((line) => /^(delayed|failed)/.test(line))).toEqual([
      `delayed:{"jobId":"2","delay":${Date.now()}}`,
      'failed:{"jobId":"2","failedReason":"nope","prev":"active"}',
    ])
  })

  it('starts at "now" by default, or resumes from a given id', async () => {
    const q = queue()
    await q.add('before', {})
    const fromNow = queueEvents()
    const fromStart = queueEvents('q', { lastEventId: '0-0' })
    const seenNow: string[] = []
    const seenAll: string[] = []
    fromNow.on('added', (args: { name: string }) => seenNow.push(args.name))
    fromStart.on('added', (args: { name: string }) => seenAll.push(args.name))
    await fromNow.waitUntilReady()
    await q.add('after', {})
    await until(() => seenAll.length === 2 && seenNow.length === 1)
    expect(seenNow).toEqual(['after'])
    expect(seenAll).toEqual(['before', 'after'])
  })

  it('waitUntilFinished resolves with the result, even for a job that finished before the call', async () => {
    const q = queue()
    const events = queueEvents()
    worker('q', async (job) => job.data.n + 1)
    const job = await q.add('a', { n: 1 })
    expect(await job.waitUntilFinished(events)).toBe(2)
    expect(await job.waitUntilFinished(events)).toBe(2) // already completed: answered from the hash
  })

  it('waitUntilFinished rejects when the job fails for good', async () => {
    const q = queue()
    const events = queueEvents()
    worker('q', async () => {
      throw new Error('broken')
    })
    const job = await q.add('a', {})
    await expect(job.waitUntilFinished(events)).rejects.toThrow('broken')
  })
})

describe('FlowProducer', () => {
  it('runs the children first, then the parent, which reads their results', async () => {
    const flow = new FlowProducer({ connection: ctx.connection })
    const order: string[] = []
    worker('steps', async (job) => {
      order.push(job.name)
      return job.data.value * 2
    })
    worker('totals', async (job) => {
      order.push(job.name)
      const values = await job.getChildrenValues<number>()
      return Object.values(values).reduce((a, b) => a + b, 0)
    })

    const tree = await flow.add({
      name: 'sum',
      queueName: 'totals',
      children: [
        { name: 'double-1', queueName: 'steps', data: { value: 1 } },
        { name: 'double-2', queueName: 'steps', data: { value: 2 } },
      ],
    })
    expect(await tree.job.getState()).toBe('waiting-children')
    const events = queueEvents('totals')
    expect(await tree.job.waitUntilFinished(events)).toBe(6)
    expect(order).toEqual(['double-1', 'double-2', 'sum'])
  })

  it('a parent waits for every child: one pending child keeps it waiting', async () => {
    const flow = new FlowProducer({ connection: ctx.connection })
    const tree = await flow.add({
      name: 'parent',
      queueName: 'parents',
      children: [
        { name: 'fast', queueName: 'children' },
        { name: 'slow', queueName: 'children', opts: { delay: 10_000 } },
      ],
    })
    worker('children', async () => 'ok')
    const parents = queue('parents')
    await until(async () => (await queue('children').getJobCounts('completed')).completed === 1)
    expect(await tree.job.getState()).toBe('waiting-children')
    expect(await parents.getJobCounts('waiting-children')).toEqual({ 'waiting-children': 1 })
    await advance(10_000)
    await until(async () => (await tree.job.getState()) === 'waiting')
  })

  it('handles trees deeper than one level', async () => {
    const flow = new FlowProducer({ connection: ctx.connection })
    const done: string[] = []
    worker('q', async (job) => void done.push(job.name), { concurrency: 3 })
    const tree = await flow.add({
      name: 'root',
      queueName: 'q',
      children: [{ name: 'middle', queueName: 'q', children: [{ name: 'leaf', queueName: 'q' }] }],
    })
    await until(async () => (await tree.job.getState()) === 'completed')
    expect(done).toEqual(['leaf', 'middle', 'root'])
  })

  it('failParentOnFailure: a child that fails for good fails the parent', async () => {
    const flow = new FlowProducer({ connection: ctx.connection })
    worker('q', async (job) => {
      if (job.name === 'child') throw new Error('child broke')
    })
    const tree = await flow.add({
      name: 'parent',
      queueName: 'q',
      children: [{ name: 'child', queueName: 'q', opts: { failParentOnFailure: true } }],
    })
    await until(async () => (await tree.job.getState()) === 'failed')
    const parent = await queue().getJob(tree.job.id)
    expect(parent!.failedReason).toBe(`child bull:q:${tree.children![0]!.job.id} failed`)
  })
})

/**
 * Queue: the producer side, plus tools to look inside.
 *
 * Adding a job is one script call; nothing in this process runs the job or
 * even remembers it. Any worker connected to the same store, in any
 * process, may pick it up.
 */
import { Job, type JobsOptions } from './job.ts'
import { QueueBase, type QueueBaseOptions } from './queue-base.ts'
import { addJob } from './scripts/add-job.ts'
import { JOB_STATES, type JobState } from './scripts/queue-ops.ts'
import { scriptError } from './errors.ts'

export interface QueueOptions extends QueueBaseOptions {
  /** Merged under the options of every job added to this queue. */
  readonly defaultJobOptions?: JobsOptions
}

const MAX_PRIORITY = 2 ** 21

export class Queue<Data = any, Result = any> extends QueueBase {
  readonly defaultJobOptions: JobsOptions

  constructor(name: string, opts: QueueOptions) {
    super(name, opts)
    this.defaultJobOptions = opts.defaultJobOptions ?? {}
  }

  async add(name: string, data: Data, opts: JobsOptions = {}): Promise<Job<Data, Result>> {
    const [job] = await this.addBulk([{ name, data, opts }])
    return job!
  }

  /** Adds many jobs in one atomic step: a worker sees all of them or none. */
  async addBulk(jobs: ReadonlyArray<{ name: string; data: Data; opts?: JobsOptions }>): Promise<Job<Data, Result>[]> {
    const timestamp = Date.now()
    const prepared = jobs.map(({ name, data, opts }) => ({
      name,
      data,
      opts: this.#validate({ ...this.defaultJobOptions, ...opts }),
    }))
    const ids = await this.connection.eval((redis) =>
      prepared.map(({ name, data, opts }) =>
        addJob(redis, this.keys, { name, data: JSON.stringify(data), opts, timestamp }),
      ),
    )
    return ids.map((id, i) => {
      const { name, data, opts } = prepared[i]!
      if (typeof id === 'number') throw scriptError(id, opts.jobId ?? '?', 'addJob')
      const job = new Job<Data, Result>(this, id, name, data, opts, timestamp)
      this.emit('waiting', job)
      return job
    })
  }

  #validate(opts: JobsOptions): JobsOptions {
    if (opts.priority !== undefined && (opts.priority < 0 || opts.priority > MAX_PRIORITY || !Number.isInteger(opts.priority))) {
      throw new Error(`Priority should be between 0 and ${MAX_PRIORITY}`)
    }
    if (opts.delay !== undefined && opts.delay < 0) throw new Error('Delay must be a positive number')
    if (opts.jobId !== undefined && /^\d+$/.test(opts.jobId)) {
      // Numeric ids belong to the counter; a custom one could collide with it.
      throw new Error('Custom Ids cannot be integers')
    }
    return opts
  }

  getJob(id: string): Promise<Job<Data, Result> | undefined> {
    return Job.fromId<Data, Result>(this, id)
  }

  /** Jobs in the given states: queued ones oldest first, finished ones newest first. */
  async getJobs(states: readonly JobState[] = JOB_STATES): Promise<Job<Data, Result>[]> {
    const ids = await this.scripts.getRanges(states)
    const jobs = await Promise.all(ids.map((id) => this.getJob(id)))
    return jobs.filter((job) => job !== undefined)
  }

  getJobCounts(...states: JobState[]): Promise<Record<string, number>> {
    return this.scripts.getCounts(states.length > 0 ? states : JOB_STATES)
  }

  /** Jobs that have not started yet. */
  async count(): Promise<number> {
    const counts = await this.getJobCounts('waiting', 'prioritized', 'delayed')
    return Object.values(counts).reduce((a, b) => a + b, 0)
  }

  /** Stops every worker of this queue from taking new jobs. Running jobs finish. */
  async pause(): Promise<void> {
    await this.scripts.pause(true)
    this.emit('paused')
  }

  async resume(): Promise<void> {
    await this.scripts.pause(false)
    this.emit('resumed')
  }

  isPaused(): Promise<boolean> {
    return this.scripts.isPaused()
  }

  /** At most `concurrency` jobs of this queue run at once, across all workers. */
  setGlobalConcurrency(concurrency: number): Promise<void> {
    return this.scripts.setGlobalConcurrency(concurrency)
  }

  /** Removes the jobs that have not started. With `delayed`, delayed ones too. */
  drain(delayed = false): Promise<void> {
    return this.scripts.drain(delayed)
  }

  remove(jobId: string): Promise<boolean> {
    return this.scripts.removeJob(jobId)
  }

  async close(): Promise<void> {
    this.closing ??= Promise.resolve()
    return this.closing
  }
}

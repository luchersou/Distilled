/**
 * FlowProducer: jobs that depend on other jobs.
 *
 * A flow is a tree. The parent is stored in `waiting-children` and each
 * child records itself in the set `<parent>:dependencies`. When a child
 * completes, the same script that completes it removes it from that set,
 * stores its result in `<parent>:processed`, and, if it was the last one,
 * moves the parent to `wait`. The parent's processor then reads the results
 * with `job.getChildrenValues()`.
 *
 * Children may live in other queues (and be run by other workers); the
 * parent is found through its full key, `bull:<queue>:<id>`.
 *
 * The whole tree is added in one atomic step (the original uses a MULTI
 * transaction). A worker can never take a child whose parent does not exist
 * yet, or see a parent with half of its children.
 */
import { Job, type JobsOptions } from './job.ts'
import { queueKeys } from './queue-keys.ts'
import type { MemoryRedis } from './redis/memory-redis.ts'
import { Scripts } from './scripts/index.ts'
import { addJob } from './scripts/add-job.ts'
import { scriptError } from './errors.ts'

export interface FlowJob {
  readonly name: string
  readonly queueName: string
  readonly data?: unknown
  readonly opts?: Omit<JobsOptions, 'parent'>
  readonly children?: readonly FlowJob[]
}

export interface JobNode {
  readonly job: Job
  readonly children?: JobNode[]
}

export class FlowProducer {
  readonly #connection: MemoryRedis
  readonly #prefix: string

  constructor(opts: { connection: MemoryRedis; prefix?: string }) {
    this.#connection = opts.connection
    this.#prefix = opts.prefix ?? 'bull'
  }

  /** Adds the tree. Returns the same tree, with a Job at each node. */
  async add(flow: FlowJob): Promise<JobNode> {
    const timestamp = Date.now()
    return this.#connection.eval((redis) => this.#addNode(redis, flow, undefined, timestamp))
  }

  /** Runs inside the script: depth first, parent before its children. */
  #addNode(redis: MemoryRedis, node: FlowJob, parent: JobsOptions['parent'], timestamp: number): JobNode {
    const keys = queueKeys(node.queueName, this.#prefix)
    const opts: JobsOptions = { ...node.opts, ...(parent && { parent }) }
    const hasChildren = (node.children?.length ?? 0) > 0
    const id = addJob(redis, keys, {
      name: node.name,
      data: JSON.stringify(node.data ?? null),
      opts,
      timestamp,
      waitChildren: hasChildren,
    })
    if (typeof id === 'number') throw scriptError(id, opts.jobId ?? '?', 'addFlow')

    const context = { name: node.queueName, keys, scripts: new Scripts(this.#connection, keys) }
    const job = new Job(context, id, node.name, node.data ?? null, opts, timestamp)
    if (!hasChildren) return { job }
    const children = node.children!.map((child) =>
      this.#addNode(redis, child, { id, queue: keys.queueKey }, timestamp),
    )
    return { job, children }
  }

  async close(): Promise<void> {}
}

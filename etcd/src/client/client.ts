// The client, after etcd's clientv3: one object for the whole cluster. It
// talks to one member at a time and moves to another when that one is down
// or has no leader. What it retries depends on whether that is safe:
//
//   reads             any failure: reading twice changes nothing
//   writes            only if the request surely never entered the log
//                     (no leader, member stopped); a timeout may hide a
//                     write that did commit, so it is the caller's to decide
//   keep-alive, TTL   sent to the leader: the only one timing leases
//   watch             a watch on a member that goes away is opened again on
//                     another, from the revision after the last one seen,
//                     so no event is missed or repeated

import type { KeyValue } from '../mvcc/kvstore.ts'
import type { WatchResponse } from '../mvcc/watchable.ts'
import type { Compare, RequestOp, Response } from '../server/apply.ts'
import { ErrNoLeader, ErrNotLeader, ErrStopped, ErrTimeout, type EtcdServer } from '../server/server.ts'
import { prefixEnd } from '../mvcc/kvstore.ts'

export interface Endpoints {
  /** The members running now, by id. */
  members(): Map<number, EtcdServer>
  sleep(ms: number): Promise<void>
}

export interface GetOptions {
  prefix?: boolean
  end?: string
  revision?: number
  limit?: number
  /** Read this member's state as it is, without asking the leader: may be stale. */
  serializable?: boolean
}

export interface WatchOptions {
  prefix?: boolean
  end?: string
  startRevision?: number
}

export class Client {
  private readonly endpoints: Endpoints
  private pinned = 0
  retries = 30
  backoffMs = 100

  constructor(endpoints: Endpoints) {
    this.endpoints = endpoints
  }

  /** The member this client talks to now. */
  private pick(prefer?: number): EtcdServer {
    const members = this.endpoints.members()
    if (prefer && members.has(prefer)) this.pinned = prefer
    if (!members.has(this.pinned)) {
      const ids = [...members.keys()].sort((a, b) => a - b)
      if (ids.length === 0) throw new ErrStopped()
      this.pinned = ids[(ids.indexOf(this.pinned) + 1) % ids.length] ?? ids[0]!
    }
    return members.get(this.pinned)!
  }

  private next(): void {
    const ids = [...this.endpoints.members().keys()].sort((a, b) => a - b)
    this.pinned = ids[(ids.indexOf(this.pinned) + 1) % ids.length] ?? 0
  }

  private async retry<T>(fn: (member: EtcdServer) => Promise<T> | T, idempotent: boolean): Promise<T> {
    let prefer: number | undefined
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(this.pick(prefer))
      } catch (error) {
        const retryable =
          error instanceof ErrNoLeader || error instanceof ErrStopped || error instanceof ErrNotLeader || (idempotent && error instanceof ErrTimeout)
        if (!retryable || attempt >= this.retries) throw error
        prefer = error instanceof ErrNotLeader && error.leader ? error.leader : undefined
        if (!prefer) this.next()
        await this.endpoints.sleep(this.backoffMs)
      }
    }
  }

  // ─── KV ────────────────────────────────────────────────────────────────────

  async put(key: string, value: string, opts: { lease?: number } = {}): Promise<{ revision: number; prevKv: KeyValue | null }> {
    const r = await this.retry((m) => m.put(key, value, opts), false)
    return { revision: r.revision, prevKv: r.op?.type === 'put' ? r.op.prevKv : null }
  }

  async get(key: string, opts: GetOptions = {}): Promise<{ kvs: KeyValue[]; count: number; revision: number }> {
    const r = await this.retry((m) => m.range(key, opts), true)
    return { kvs: r.kvs, count: r.count, revision: r.rev }
  }

  async delete(key: string, opts: { prefix?: boolean; end?: string } = {}): Promise<{ revision: number; deleted: number }> {
    const r = await this.retry((m) => m.delete(key, opts), false)
    return { revision: r.revision, deleted: r.op?.type === 'delete' ? r.op.deleted : 0 }
  }

  /** `client.txn().if(...).then(...).else(...).commit()` */
  txn(): Txn {
    return new Txn((compare, success, failure) => this.retry((m) => m.txn(compare, success, failure), false))
  }

  async compact(revision: number): Promise<void> {
    await this.retry((m) => m.compact(revision), false)
  }

  // ─── Leases ────────────────────────────────────────────────────────────────

  readonly lease = {
    grant: (ttlSeconds: number) => this.retry((m) => m.leaseGrant(ttlSeconds), false),
    revoke: (id: number) => this.retry((m) => m.leaseRevoke(id), false),
    keepAlive: (id: number) => this.retry((m) => m.leaseKeepAlive(id), true),
    timeToLive: (id: number) => this.retry((m) => m.leaseTimeToLive(id), true),
  }

  // ─── Members ───────────────────────────────────────────────────────────────

  memberAdd(id: number) {
    return this.retry((m) => m.memberChange({ type: 'add-node', nodeId: id }), false)
  }

  memberRemove(id: number) {
    return this.retry((m) => m.memberChange({ type: 'remove-node', nodeId: id }), false)
  }

  // ─── Watch ─────────────────────────────────────────────────────────────────

  /**
   * Every change to the key (or range) from `startRevision` on, in order,
   * across member failures. Ends only when canceled, or when the history it
   * needs was compacted (`compactRevision` set in the last response).
   */
  watch(key: string, opts: WatchOptions, onResponse: (r: WatchResponse) => void): { cancel: () => void } {
    const end = opts.prefix ? prefixEnd(key) : opts.end
    let nextRev = opts.startRevision ?? 0
    let cancelCurrent: (() => void) | undefined
    let canceled = false

    const open = async () => {
      while (!canceled) {
        try {
          const member = this.pick()
          // From now: fix the revision on this member, so a later reconnect resumes from there.
          if (nextRev === 0) nextRev = member.kv.currentRev + 1
          cancelCurrent = member.watch(key, { end, startRevision: nextRev }, (r) => {
            if (canceled) return
            if (r.canceled) {
              this.next()
              void this.endpoints.sleep(this.backoffMs).then(open)
              return
            }
            if (r.events.length) nextRev = r.events[r.events.length - 1]!.kv.modRevision + 1
            if (r.compactRevision !== undefined) canceled = true
            onResponse(r)
          })
          return
        } catch {
          this.next()
          await this.endpoints.sleep(this.backoffMs)
        }
      }
    }
    void open()
    return {
      cancel: () => {
        canceled = true
        cancelCurrent?.()
      },
    }
  }
}

export class Txn {
  private readonly send: (compare: Compare[], success: RequestOp[], failure: RequestOp[]) => Promise<Response>
  private compares: Compare[] = []
  private success: RequestOp[] = []
  private failure: RequestOp[] = []

  constructor(send: Txn['send']) {
    this.send = send
  }
  if(...compares: Compare[]): this {
    this.compares.push(...compares)
    return this
  }
  then(...ops: RequestOp[]): this {
    this.success.push(...ops)
    return this
  }
  else(...ops: RequestOp[]): this {
    this.failure.push(...ops)
    return this
  }
  async commit(): Promise<{ succeeded: boolean; revision: number; responses: Response['responses'] }> {
    const r = await this.send(this.compares, this.success, this.failure)
    return { succeeded: r.succeeded!, revision: r.revision, responses: r.responses }
  }
}

/** Comparisons for a transaction: `compare.value('k', '=', 'v')`. */
export const compare = {
  value: (key: string, result: Compare['result'], value: string): Compare => ({ key, target: 'value', result, value }),
  version: (key: string, result: Compare['result'], value: number): Compare => ({ key, target: 'version', result, value }),
  createRevision: (key: string, result: Compare['result'], value: number): Compare => ({ key, target: 'create', result, value }),
  modRevision: (key: string, result: Compare['result'], value: number): Compare => ({ key, target: 'mod', result, value }),
  lease: (key: string, result: Compare['result'], value: number): Compare => ({ key, target: 'lease', result, value }),
}

/** Operations for a transaction: `op.put('k', 'v')`. */
export const op = {
  put: (key: string, value: string, opts: { lease?: number } = {}): RequestOp => ({ type: 'put', key, value, lease: opts.lease }),
  get: (key: string, opts: { prefix?: boolean; end?: string } = {}): RequestOp => ({ type: 'range', key, end: opts.prefix ? prefixEnd(key) : opts.end }),
  delete: (key: string, opts: { prefix?: boolean; end?: string } = {}): RequestOp => ({ type: 'delete', key, end: opts.prefix ? prefixEnd(key) : opts.end }),
}

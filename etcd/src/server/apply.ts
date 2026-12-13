// What a committed entry means. Every member applies the same entries in the
// same order to the same starting state, so every member computes the same
// results: that is the replicated state machine. Applying must therefore be
// deterministic: no clocks, no randomness, nothing but the request and the
// state. (A lease's expiry time is the exception that proves the rule: it is
// kept only by the leader, and never replicated.)

import type { Lessor } from '../lease/lessor.ts'
import { type KeyValue, prefixEnd } from '../mvcc/kvstore.ts'
import type { WatchableStore } from '../mvcc/watchable.ts'

export interface Compare {
  key: string
  target: 'value' | 'version' | 'create' | 'mod' | 'lease'
  result: '=' | '!=' | '<' | '>'
  value: string | number
}

export type RequestOp =
  | { type: 'put'; key: string; value: string; lease?: number }
  | { type: 'range'; key: string; end?: string; limit?: number }
  | { type: 'delete'; key: string; end?: string }

export type Request =
  | RequestOp
  | { type: 'txn'; compare: Compare[]; success: RequestOp[]; failure: RequestOp[] }
  | { type: 'compact'; revision: number }
  | { type: 'lease-grant'; id: number; ttl: number }
  | { type: 'lease-revoke'; id: number }

export type ResponseOp =
  | { type: 'put'; prevKv: KeyValue | null }
  | { type: 'range'; kvs: KeyValue[]; count: number }
  | { type: 'delete'; deleted: number; prevKvs: KeyValue[] }

export interface Response {
  /** The store's revision after this request. */
  revision: number
  op?: ResponseOp
  /** Txn only. */
  succeeded?: boolean
  responses?: ResponseOp[]
  lease?: { id: number; ttl: number }
}

/** Does the key's current state satisfy the comparison? A missing key has version 0, value ''. */
function compare(kv: KeyValue | undefined, c: Compare): boolean {
  const actual =
    c.target === 'value' ? (kv?.value ?? '')
    : c.target === 'version' ? (kv?.version ?? 0)
    : c.target === 'create' ? (kv?.createRevision ?? 0)
    : c.target === 'mod' ? (kv?.modRevision ?? 0)
    : (kv?.lease ?? 0)
  switch (c.result) {
    case '=':
      return actual === c.value
    case '!=':
      return actual !== c.value
    case '<':
      return actual < c.value
    case '>':
      return actual > c.value
  }
}

export function applyRequest(req: Request, kv: WatchableStore, lessor: Lessor): Response {
  switch (req.type) {
    case 'compact':
      kv.compact(req.revision)
      return { revision: kv.currentRev }
    case 'lease-grant':
      lessor.grant(req.id, req.ttl)
      return { revision: kv.currentRev, lease: { id: req.id, ttl: req.ttl } }
    case 'lease-revoke':
      lessor.revoke(req.id) // its keys go in one write transaction
      return { revision: kv.currentRev }
    case 'txn': {
      // Compare and execute in one write transaction: atomic, because every
      // member does it at the same point in the log.
      const txn = kv.write()
      const succeeded = req.compare.every((c) => compare(txn.range(c.key).kvs[0], c))
      for (const op of succeeded ? req.success : req.failure) checkLease(op, lessor)
      const responses = (succeeded ? req.success : req.failure).map((op) => applyOp(op, txn))
      return { revision: txn.end(), succeeded, responses }
    }
    default: {
      checkLease(req, lessor)
      const txn = kv.write()
      const op = applyOp(req, txn)
      return { revision: txn.end(), op }
    }
  }
}

function checkLease(op: RequestOp, lessor: Lessor): void {
  if (op.type === 'put' && op.lease && !lessor.leases.has(op.lease)) {
    throw new Error(`etcdserver: requested lease not found`)
  }
}

function applyOp(op: RequestOp, txn: ReturnType<WatchableStore['write']>): ResponseOp {
  switch (op.type) {
    case 'put':
      return { type: 'put', ...txn.put(op.key, op.value, op.lease ?? 0) }
    case 'range': {
      const { kvs, count } = txn.range(op.key, { end: op.end, limit: op.limit })
      return { type: 'range', kvs, count }
    }
    case 'delete':
      return { type: 'delete', ...txn.deleteRange(op.key, op.end) }
  }
}

export { prefixEnd }

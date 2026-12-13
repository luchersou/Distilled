// Leases: keys that live only while someone keeps renewing. A client grants
// a lease with a TTL, attaches keys to it, and sends keep-alives; if it dies,
// the lease expires and its keys are deleted, which every watcher sees. That
// is how etcd does service discovery and distributed locks.
//
// Granting and revoking go through Raft, like any write. Expiry does not:
// only the leader (the "primary" lessor) keeps time, and when a lease runs
// out it proposes the revoke. Keep-alives go to the leader only, and are not
// replicated: when a new leader takes over, it cannot know how much time the
// old one had left, so every lease starts a full TTL again.

export class ErrLeaseNotFound extends Error {
  constructor(id: number) {
    super(`lease not found: ${id}`)
  }
}
export class ErrLeaseExists extends Error {
  constructor() {
    super('lease already exists')
  }
}
export class ErrNotPrimary extends Error {
  constructor() {
    super('not a primary lessor')
  }
}

export interface Lease {
  id: number
  /** Seconds. */
  ttl: number
  /** When it expires, in ms on the leader's clock. Infinity elsewhere. */
  expiry: number
  keys: Set<string>
}

export class Lessor {
  readonly leases = new Map<number, Lease>()
  private primary = false
  private readonly now: () => number
  /** Deletes keys in one write transaction (set by the server, as in etcd). */
  private rangeDeleter: (keys: string[]) => void = () => {}

  constructor(now: () => number) {
    this.now = now
  }

  setRangeDeleter(deleter: (keys: string[]) => void): void {
    this.rangeDeleter = deleter
  }

  isPrimary(): boolean {
    return this.primary
  }

  grant(id: number, ttl: number): Lease {
    if (this.leases.has(id)) throw new ErrLeaseExists()
    const lease: Lease = { id, ttl, expiry: this.primary ? this.now() + ttl * 1000 : Infinity, keys: new Set() }
    this.leases.set(id, lease)
    return lease
  }

  /** Delete the lease and every key attached to it. */
  revoke(id: number): void {
    const lease = this.leases.get(id)
    if (!lease) throw new ErrLeaseNotFound(id)
    this.rangeDeleter([...lease.keys].sort())
    this.leases.delete(id)
  }

  attach(id: number, key: string): void {
    const lease = this.leases.get(id)
    if (!lease) throw new ErrLeaseNotFound(id)
    lease.keys.add(key)
  }
  detach(id: number, key: string): void {
    this.leases.get(id)?.keys.delete(key)
  }

  /** A keep-alive: another full TTL. Only the leader can say how long that is. */
  renew(id: number): number {
    if (!this.primary) throw new ErrNotPrimary()
    const lease = this.leases.get(id)
    if (!lease) throw new ErrLeaseNotFound(id)
    lease.expiry = this.now() + lease.ttl * 1000
    return lease.ttl
  }

  /** This member became the leader. */
  promote(): void {
    this.primary = true
    for (const lease of this.leases.values()) lease.expiry = this.now() + lease.ttl * 1000
  }

  demote(): void {
    this.primary = false
    for (const lease of this.leases.values()) lease.expiry = Infinity
  }

  expiredLeases(): number[] {
    if (!this.primary) return []
    return [...this.leases.values()].filter((l) => l.expiry <= this.now()).map((l) => l.id)
  }

  timeToLive(id: number): { ttl: number; grantedTtl: number; keys: string[] } {
    const lease = this.leases.get(id)
    if (!lease) throw new ErrLeaseNotFound(id)
    const remaining = lease.expiry === Infinity ? lease.ttl : Math.max(0, Math.ceil((lease.expiry - this.now()) / 1000))
    return { ttl: remaining, grantedTtl: lease.ttl, keys: [...lease.keys].sort() }
  }

  snapshot(): { id: number; ttl: number; keys: string[] }[] {
    return [...this.leases.values()].map((l) => ({ id: l.id, ttl: l.ttl, keys: [...l.keys] }))
  }

  restore(leases: { id: number; ttl: number; keys: string[] }[]): void {
    this.leases.clear()
    for (const { id, ttl, keys } of leases) {
      this.leases.set(id, { id, ttl, expiry: this.primary ? this.now() + ttl * 1000 : Infinity, keys: new Set(keys) })
    }
  }
}

// A whole cluster in one process: members, each with its own disk, a
// simulated network between them, and simulated time. Crash a member, cut
// the network, restart from disk: the tests and the example break it on
// purpose and check what still holds.

import { Client } from '../client/client.ts'
import type { Message } from '../raft/types.ts'
import { EtcdServer, type ServerConfig } from '../server/server.ts'
import { MemoryDisk } from '../wal/disk.ts'
import { Network } from './network.ts'
import { Scheduler, mulberry32 } from './scheduler.ts'

export interface ClusterOptions {
  size?: number
  seed?: number
  /** Simulated milliseconds per Raft tick. */
  tickMs?: number
  snapshotCount?: number
  catchUpEntries?: number
  logger?: (line: string) => void
}

export class Cluster {
  readonly scheduler = new Scheduler()
  readonly network: Network
  readonly random: () => number
  readonly disks = new Map<number, MemoryDisk>()
  /** The members running now. */
  readonly servers = new Map<number, EtcdServer>()
  private readonly options: ClusterOptions
  private readonly logger: (line: string) => void

  constructor(options: ClusterOptions = {}) {
    this.options = options
    this.random = mulberry32(options.seed ?? 1)
    this.network = new Network(this.scheduler, this.random)
    this.logger = options.logger ?? (() => {})
    const ids = Array.from({ length: options.size ?? 3 }, (_, i) => i + 1)
    for (const id of ids) {
      this.disks.set(id, new MemoryDisk())
      this.start(id, ids)
    }
    // Every member's clock ticks; it is what drives elections and heartbeats.
    this.scheduler.every(options.tickMs ?? 100, () => {
      for (const server of this.servers.values()) server.tick()
    })
  }

  get now(): number {
    return this.scheduler.now
  }

  get ids(): number[] {
    return [...this.disks.keys()]
  }

  private start(id: number, initialCluster?: number[]): EtcdServer {
    const config: ServerConfig = {
      id,
      disk: this.disks.get(id)!,
      initialCluster,
      snapshotCount: this.options.snapshotCount,
      catchUpEntries: this.options.catchUpEntries,
      logger: (line) => this.logger(`[${String(Math.round(this.now)).padStart(6)}ms] ${line}`),
      env: {
        now: () => this.scheduler.now,
        setTimer: (ms, fn) => this.scheduler.schedule(ms, fn),
        send: (messages: Message[]) => this.network.send(messages),
        random: this.random,
      },
    }
    const server = new EtcdServer(config)
    this.servers.set(id, server)
    this.network.attach(id, (m) => {
      server.receive(m)
      if (server.stopped) this.down(id) // removed from the cluster
    })
    return server
  }

  private down(id: number): void {
    this.servers.get(id)?.stop()
    this.servers.delete(id)
    this.network.attach(id, undefined)
  }

  /** The member that leads, if exactly one running member thinks it does at the highest term. */
  leader(): EtcdServer | undefined {
    let best: EtcdServer | undefined
    for (const s of this.servers.values()) {
      if (s.node.raft.state !== 'leader') continue
      if (!best || s.node.raft.term > best.node.raft.term) best = s
    }
    return best
  }

  async waitForLeader(limitMs = 30_000): Promise<EtcdServer> {
    await this.scheduler.until(() => {
      const l = this.leader()
      // A leader the others follow, that has committed an entry of its own term.
      return !!l && l.node.raft.raftLog.term(l.node.raft.raftLog.committed) === l.node.raft.term
    }, limitMs)
    return this.leader()!
  }

  /** Power off: what was not fsynced is lost, maybe with a torn last write. */
  crash(id: number, torn = 0): void {
    this.down(id)
    this.disks.get(id)!.crash(torn)
  }

  /** Power on: the member rebuilds itself from its disk. */
  restart(id: number): EtcdServer {
    if (this.servers.has(id)) throw new Error(`member ${id} is running`)
    return this.start(id)
  }

  /** Add a member: the cluster agrees on it first, then it starts empty and catches up. */
  async addMember(id: number): Promise<EtcdServer> {
    await this.run(this.client().memberAdd(id))
    this.disks.set(id, new MemoryDisk())
    return this.start(id)
  }

  async removeMember(id: number): Promise<void> {
    await this.run(this.client().memberRemove(id))
    this.down(id)
    this.disks.delete(id)
  }

  client(): Client {
    return new Client({
      members: () => this.servers,
      sleep: (ms) => new Promise((resolve) => this.scheduler.schedule(ms, resolve)),
    })
  }

  /** Let simulated time pass. */
  advance(ms: number): Promise<void> {
    return this.scheduler.advance(ms)
  }

  /** Drive the simulation until the promise settles. */
  run<T>(promise: Promise<T>, limitMs?: number): Promise<T> {
    return this.scheduler.run(promise, limitMs)
  }

  until(predicate: () => boolean, limitMs?: number): Promise<void> {
    return this.scheduler.until(predicate, limitMs)
  }

  stop(): void {
    for (const id of [...this.servers.keys()]) this.down(id)
  }
}

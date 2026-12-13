// A network that can be broken on purpose. Every message takes a random
// 1–10 ms, so they can arrive out of order; some can be dropped; members can
// be cut off from each other. Raft has to be right anyway.

import type { Message } from '../raft/types.ts'
import type { Scheduler } from './scheduler.ts'

export class Network {
  private readonly scheduler: Scheduler
  private readonly random: () => number
  private readonly handlers = new Map<number, (m: Message) => void>()
  /** Pairs "from→to" that cannot talk. */
  private readonly cut = new Set<string>()
  dropRate = 0
  minLatency = 1
  maxLatency = 10
  sent = 0
  dropped = 0

  constructor(scheduler: Scheduler, random: () => number) {
    this.scheduler = scheduler
    this.random = random
  }

  /** Where messages to `id` go; undefined while it is down. */
  attach(id: number, handler: ((m: Message) => void) | undefined): void {
    if (handler) this.handlers.set(id, handler)
    else this.handlers.delete(id)
  }

  send(messages: Message[]): void {
    for (const m of messages) {
      this.sent++
      if (this.random() < this.dropRate) {
        this.dropped++
        continue
      }
      const latency = this.minLatency + this.random() * (this.maxLatency - this.minLatency)
      this.scheduler.schedule(latency, () => {
        // Checked on arrival: a partition also catches messages in flight.
        if (this.cut.has(`${m.from}→${m.to}`)) return void this.dropped++
        this.handlers.get(m.to)?.(m) // a member that is down never hears it
      })
    }
  }

  /** Cut every link between the groups (each group can still talk inside). */
  partition(...groups: number[][]): void {
    for (const a of groups)
      for (const b of groups) {
        if (a === b) continue
        for (const x of a) for (const y of b) this.cut.add(`${x}→${y}`)
      }
  }

  /** Cut one member off from everyone. */
  isolate(id: number, all: number[]): void {
    this.partition(
      [id],
      all.filter((x) => x !== id),
    )
  }

  /** Only messages one way are lost: `from` can no longer reach `to`. */
  cutOneWay(from: number, to: number): void {
    this.cut.add(`${from}→${to}`)
  }

  heal(): void {
    this.cut.clear()
  }
}

/**
 * Partition assignors: how a group's leader splits the partitions.
 *
 * The coordinator never computes an assignment. It hands the member list to
 * one consumer, the leader, which runs an assignor and sends the result back
 * with SyncGroup. Assignment logic therefore lives in the clients, and a new
 * strategy needs no broker upgrade. Members announce the assignors they
 * support; the group uses one that all of them have.
 */
import type { TopicPartition } from '../protocol.ts'

export interface MemberSubscription {
  readonly memberId: string
  readonly subscription: readonly string[]
}

export interface Assignor {
  readonly name: string
  assign(partitionsPerTopic: ReadonlyMap<string, number>, members: readonly MemberSubscription[]): Map<string, TopicPartition[]>
}

function emptyAssignment(members: readonly MemberSubscription[]): Map<string, TopicPartition[]> {
  return new Map(members.map((member) => [member.memberId, []]))
}

/**
 * Range (the classic default): topic by topic, the partitions are cut into
 * contiguous ranges, one per subscribed member in member id order; the
 * first members get one extra when it does not divide evenly. Partition 0 of
 * every topic goes to the same member, which helps joins between co-partitioned topics.
 */
export const RangeAssignor: Assignor = {
  name: 'range',
  assign(partitionsPerTopic, members) {
    const result = emptyAssignment(members)
    for (const [topic, count] of partitionsPerTopic) {
      const consumers = members.filter((m) => m.subscription.includes(topic)).map((m) => m.memberId).sort()
      if (consumers.length === 0) continue
      const base = Math.floor(count / consumers.length)
      const extra = count % consumers.length
      let next = 0
      consumers.forEach((memberId, i) => {
        const size = base + (i < extra ? 1 : 0)
        for (let p = next; p < next + size; p++) result.get(memberId)!.push({ topic, partition: p })
        next += size
      })
    }
    return result
  },
}

/** Round robin: every partition of every topic, in order, dealt to the members like cards. */
export const RoundRobinAssignor: Assignor = {
  name: 'roundrobin',
  assign(partitionsPerTopic, members) {
    const result = emptyAssignment(members)
    const sorted = [...members].sort((a, b) => a.memberId.localeCompare(b.memberId))
    let turn = 0
    for (const topic of [...partitionsPerTopic.keys()].sort()) {
      for (let partition = 0; partition < partitionsPerTopic.get(topic)!; partition++) {
        // The next member in the circle that subscribes to this topic.
        for (let tries = 0; tries < sorted.length; tries++) {
          const member = sorted[turn++ % sorted.length]!
          if (member.subscription.includes(topic)) {
            result.get(member.memberId)!.push({ topic, partition })
            break
          }
        }
      }
    }
    return result
  },
}

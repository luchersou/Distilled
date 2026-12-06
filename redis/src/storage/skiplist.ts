/**
 * A skiplist ordered by (score, member) — the structure behind large sorted sets.
 *
 * A skiplist is a sorted linked list with "express lanes". Every node is in
 * level 0; a random subset (1/4) is also in level 1, 1/4 of those in level 2,
 * and so on. A search starts in the highest lane and drops down a level
 * whenever the next hop would overshoot:
 *
 *   L2  head ─────────────────────────► 7 ───────────────► nil
 *   L1  head ─────────► 3 ────────────► 7 ──────► 9 ─────► nil
 *   L0  head ─► 1 ─► 2 ► 3 ─► 5 ─► 6 ─► 7 ─► 8 ─► 9 ─► 10 ► nil
 *
 * That gives O(log n) search, insert and delete on average, like a balanced
 * tree, but with far simpler code — no rotations, and range scans are just a
 * walk along level 0. Redis also stores a `span` on each link (how many
 * level-0 nodes it jumps over), which turns "what is the rank of X?" and
 * "give me elements 100..110" into O(log n) operations too.
 */

const MAX_LEVEL = 32
/** Probability of promoting a node one more level. */
const P = 0.25

interface Level {
  forward: SkipListNode | null
  /** Number of level-0 nodes between this node and `forward`. */
  span: number
}

class SkipListNode {
  readonly member: string
  readonly score: number
  backward: SkipListNode | null = null
  readonly levels: Level[]

  constructor(member: string, score: number, level: number) {
    this.member = member
    this.score = score
    this.levels = Array.from({ length: level }, () => ({ forward: null, span: 0 }))
  }
}

/** Equal scores are ordered by member, so the order is always total. */
function comesBefore(node: SkipListNode, score: number, member: string): boolean {
  return node.score < score || (node.score === score && node.member < member)
}

export class SkipList {
  readonly #head = new SkipListNode('', -Infinity, MAX_LEVEL)
  #level = 1
  #length = 0

  get length(): number {
    return this.#length
  }

  /** The caller (the sorted set) guarantees the member is not already present. */
  insert(score: number, member: string): void {
    // For each level, the last node before the insertion point, and its rank.
    const update: SkipListNode[] = []
    const rank: number[] = []
    let node = this.#head
    for (let i = this.#level - 1; i >= 0; i--) {
      rank[i] = i === this.#level - 1 ? 0 : rank[i + 1]!
      while (node.levels[i]!.forward && comesBefore(node.levels[i]!.forward!, score, member)) {
        rank[i]! += node.levels[i]!.span
        node = node.levels[i]!.forward!
      }
      update[i] = node
    }

    const level = randomLevel()
    if (level > this.#level) {
      for (let i = this.#level; i < level; i++) {
        rank[i] = 0
        update[i] = this.#head
        this.#head.levels[i]!.span = this.#length
      }
      this.#level = level
    }

    const created = new SkipListNode(member, score, level)
    for (let i = 0; i < level; i++) {
      const before = update[i]!.levels[i]!
      created.levels[i]!.forward = before.forward
      before.forward = created
      // Split the old span in two around the new node.
      created.levels[i]!.span = before.span - (rank[0]! - rank[i]!)
      before.span = rank[0]! - rank[i]! + 1
    }
    // Links above the new node's height now jump over one more node.
    for (let i = level; i < this.#level; i++) update[i]!.levels[i]!.span++

    created.backward = update[0] === this.#head ? null : update[0]!
    const after = created.levels[0]!.forward
    if (after) after.backward = created
    this.#length++
  }

  delete(score: number, member: string): boolean {
    const update: SkipListNode[] = []
    let node = this.#head
    for (let i = this.#level - 1; i >= 0; i--) {
      while (node.levels[i]!.forward && comesBefore(node.levels[i]!.forward!, score, member)) {
        node = node.levels[i]!.forward!
      }
      update[i] = node
    }

    const target = node.levels[0]!.forward
    if (!target || target.score !== score || target.member !== member) return false

    for (let i = 0; i < this.#level; i++) {
      const link = update[i]!.levels[i]!
      if (link.forward === target) {
        link.span += target.levels[i]!.span - 1
        link.forward = target.levels[i]!.forward
      } else {
        link.span--
      }
    }
    const after = target.levels[0]!.forward
    if (after) after.backward = target.backward
    while (this.#level > 1 && this.#head.levels[this.#level - 1]!.forward === null) this.#level--
    this.#length--
    return true
  }

  /** 0-based rank, or undefined if absent. Sums spans along the search path. */
  rank(score: number, member: string): number | undefined {
    let traversed = 0
    let node = this.#head
    for (let i = this.#level - 1; i >= 0; i--) {
      let next = node.levels[i]!.forward
      while (next && (comesBefore(next, score, member) || (next.score === score && next.member === member))) {
        traversed += node.levels[i]!.span
        node = next
        next = node.levels[i]!.forward
      }
      if (node !== this.#head && node.member === member && node.score === score) return traversed - 1
    }
    return undefined
  }

  /** Elements with 0-based rank in [start, stop], already clamped by the caller. */
  range(start: number, stop: number): Array<[member: string, score: number]> {
    const result: Array<[string, number]> = []
    let node = this.#nodeAtRank(start + 1)
    for (let i = start; i <= stop && node; i++, node = node.levels[0]!.forward) {
      result.push([node.member, node.score])
    }
    return result
  }

  /** 1-based rank lookup, jumping by spans instead of walking level 0. */
  #nodeAtRank(rank: number): SkipListNode | null {
    let traversed = 0
    let node = this.#head
    for (let i = this.#level - 1; i >= 0; i--) {
      while (node.levels[i]!.forward && traversed + node.levels[i]!.span <= rank) {
        traversed += node.levels[i]!.span
        node = node.levels[i]!.forward!
      }
      if (traversed === rank) return node
    }
    return null
  }
}

function randomLevel(): number {
  let level = 1
  while (Math.random() < P && level < MAX_LEVEL) level++
  return level
}

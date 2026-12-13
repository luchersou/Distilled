// What a leader knows about each follower, and the majority arithmetic of
// votes and commits. Like etcd's tracker and quorum packages.
//
// A follower's progress is in one of three states:
//
//   probe      we do not know where its log matches ours: send one append
//              at a time, walking back on each rejection
//   replicate  it accepted an append: stream entries without waiting
//   snapshot   the entries it needs are compacted: a snapshot is on its way

export type ProgressState = 'probe' | 'replicate' | 'snapshot'

export class Progress {
  /** The highest index known to be in the follower's log. */
  match = 0
  /** The next index to send it. */
  next: number
  state: ProgressState = 'probe'
  /** Probe: an append is out, wait for its answer (or the next heartbeat). */
  probeSent = false
  pendingSnapshot = 0
  /** Heard from since the last quorum check. */
  recentActive = false

  constructor(next: number) {
    this.next = next
  }

  /** An append succeeded up to `n`. */
  maybeUpdate(n: number): boolean {
    const updated = this.match < n
    if (updated) {
      this.match = n
      this.probeSent = false
    }
    this.next = Math.max(this.next, n + 1)
    return updated
  }

  /**
   * An append at `rejected` was refused; the follower's log ends at
   * `hint`. Jump back to there. False if the rejection is stale.
   */
  maybeDecrTo(rejected: number, hint: number): boolean {
    if (this.state === 'replicate') {
      if (rejected <= this.match) return false
      this.next = this.match + 1
      return true
    }
    if (this.next - 1 !== rejected) return false
    this.next = Math.max(Math.min(rejected, hint + 1), 1)
    this.probeSent = false
    return true
  }

  isPaused(): boolean {
    return this.state === 'probe' ? this.probeSent : this.state === 'snapshot'
  }

  becomeProbe(): void {
    this.next = this.state === 'snapshot' ? Math.max(this.match + 1, this.pendingSnapshot + 1) : this.match + 1
    this.state = 'probe'
    this.probeSent = false
    this.pendingSnapshot = 0
  }
  becomeReplicate(): void {
    this.state = 'replicate'
    this.next = this.match + 1
  }
  becomeSnapshot(index: number): void {
    this.state = 'snapshot'
    this.pendingSnapshot = index
  }
}

export type VoteResult = 'won' | 'lost' | 'pending'

export class ProgressTracker {
  voters = new Set<number>()
  readonly progress = new Map<number, Progress>()
  readonly votes = new Map<number, boolean>()

  quorum(): number {
    return Math.floor(this.voters.size / 2) + 1
  }

  /**
   * The highest index a majority has: sort the voters' matches, take the
   * quorum-th largest. With matches 9, 7, 5, 3, 2: three of five have 5.
   */
  committed(): number {
    const matches = [...this.voters].map((id) => this.progress.get(id)?.match ?? 0).sort((a, b) => b - a)
    return matches[this.quorum() - 1] ?? 0
  }

  recordVote(id: number, granted: boolean): void {
    if (!this.votes.has(id)) this.votes.set(id, granted)
  }

  tallyVotes(): { granted: number; rejected: number; result: VoteResult } {
    let granted = 0
    let rejected = 0
    for (const id of this.voters) {
      const vote = this.votes.get(id)
      if (vote === true) granted++
      if (vote === false) rejected++
    }
    const result =
      granted >= this.quorum() ? 'won' : rejected > this.voters.size - this.quorum() ? 'lost' : 'pending'
    return { granted, rejected, result }
  }

  /** Has a majority (this leader included) been heard from recently? */
  quorumActive(self: number): boolean {
    let active = 0
    for (const id of this.voters) if (id === self || this.progress.get(id)?.recentActive) active++
    return active >= this.quorum()
  }
}

/**
 * A binary min-heap: the scheduler's task queue.
 *
 * The task with the smallest `sortIndex` (its expiration time) is always at
 * index 0. Ties go to the task created first (`id`), so tasks of equal
 * priority run in the order they were scheduled.
 *
 *   push: append at the end, sift up     O(log n)
 *   peek: heap[0]                        O(1)
 *   pop:  move the last to the top, sift down
 */

export interface HeapNode {
  id: number
  sortIndex: number
}

export function push<T extends HeapNode>(heap: T[], node: T): void {
  heap.push(node)
  siftUp(heap, node, heap.length - 1)
}

export function peek<T extends HeapNode>(heap: T[]): T | null {
  return heap.length === 0 ? null : heap[0]!
}

export function pop<T extends HeapNode>(heap: T[]): T | null {
  if (heap.length === 0) return null
  const first = heap[0]!
  const last = heap.pop()!
  if (last !== first) {
    heap[0] = last
    siftDown(heap, last, 0)
  }
  return first
}

function siftUp<T extends HeapNode>(heap: T[], node: T, i: number): void {
  let index = i
  while (index > 0) {
    const parentIndex = (index - 1) >>> 1
    const parent = heap[parentIndex]!
    if (compare(parent, node) <= 0) return
    heap[parentIndex] = node
    heap[index] = parent
    index = parentIndex
  }
}

function siftDown<T extends HeapNode>(heap: T[], node: T, i: number): void {
  let index = i
  const halfLength = heap.length >>> 1
  while (index < halfLength) {
    const leftIndex = (index + 1) * 2 - 1
    const rightIndex = leftIndex + 1
    const left = heap[leftIndex]!
    const right = heap[rightIndex]
    // Swap with the smaller child, if it is smaller than the node.
    if (compare(left, node) < 0) {
      if (right !== undefined && compare(right, left) < 0) {
        heap[index] = right
        heap[rightIndex] = node
        index = rightIndex
      } else {
        heap[index] = left
        heap[leftIndex] = node
        index = leftIndex
      }
    } else if (right !== undefined && compare(right, node) < 0) {
      heap[index] = right
      heap[rightIndex] = node
      index = rightIndex
    } else {
      return
    }
  }
}

function compare(a: HeapNode, b: HeapNode): number {
  const diff = a.sortIndex - b.sortIndex
  return diff !== 0 ? diff : a.id - b.id
}

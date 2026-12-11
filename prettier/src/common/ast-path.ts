/**
 * The printer's position in the tree.
 *
 * Nodes do not point to their parents. Instead, printers walk the tree
 * through an AstPath, a stack of the nodes and property names from the
 * root to the current node: `[Program, 'body', [...], 0, ExpressionStatement,
 * 'expression', CallExpression]`. A printer can then ask about the parent
 * (do I need parentheses here?) and about its own key (am I the callee?).
 */
import type { Node } from '../language-js/types.ts'

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as Node).type === 'string'

export class AstPath {
  readonly stack: unknown[]

  constructor(root: Node) {
    this.stack = [root]
  }

  get node(): Node {
    return this.stack.at(-1) as Node
  }

  /** The property of the parent this node is in: `'callee'`, `'arguments'`... */
  get key(): string | null {
    const key = this.stack.at(-2)
    return typeof key === 'number' ? (this.stack.at(-4) as string) : ((key as string | undefined) ?? null)
  }

  /** The position in the parent's array, if the node is in one. */
  get index(): number | null {
    const key = this.stack.at(-2)
    return typeof key === 'number' ? key : null
  }

  get parent(): Node | null {
    return this.getNode(1)
  }

  get grandparent(): Node | null {
    return this.getNode(2)
  }

  /** The node `level` levels up: 0 is the current node. */
  getNode(level = 0): Node | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const value = this.stack[i]
      if (isNode(value) && level-- === 0) return value
    }
    return null
  }

  /** Runs `callback` with the path moved to the child at `names`, then moves back. */
  call<T>(callback: (path: AstPath) => T, ...names: (string | number)[]): T {
    const { length } = this.stack
    try {
      let value: any = this.node
      for (const name of names) {
        value = value[name]
        this.stack.push(name, value)
      }
      return callback(this)
    } finally {
      this.stack.length = length
    }
  }

  /** Runs `callback` for each element of the array at `names`. */
  each(callback: (path: AstPath, index: number) => void, ...names: (string | number)[]): void {
    this.call((path) => {
      const array = path.stack.at(-1) as unknown[]
      for (let i = 0; i < array.length; i++) {
        path.stack.push(i, array[i])
        try {
          callback(path, i)
        } finally {
          path.stack.length -= 2
        }
      }
    }, ...names)
  }

  map<T>(callback: (path: AstPath, index: number) => T, ...names: (string | number)[]): T[] {
    const result: T[] = []
    this.each((path, index) => result.push(callback(path, index)), ...names)
    return result
  }
}

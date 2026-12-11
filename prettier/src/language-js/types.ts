/**
 * A node of the syntax tree, shaped like Babel's: ESTree, with Babel's
 * names for literals (`StringLiteral`, `NumericLiteral`...) and properties
 * (`ObjectProperty`, `ObjectMethod`). Prettier is written in JavaScript and
 * reads nodes loosely; so does this model.
 */
export interface Node {
  type: string
  start: number
  end: number
  /** Comments attached by main/comments/attach.ts. */
  comments?: Comment[]
  [key: string]: any
}

export interface Comment {
  type: 'CommentBlock' | 'CommentLine'
  /** The text between the delimiters. */
  value: string
  start: number
  end: number
  /** Where it was attached: before its node, after it, or neither (dangling, inside an empty node). */
  leading?: boolean
  trailing?: boolean
  printed?: boolean
}

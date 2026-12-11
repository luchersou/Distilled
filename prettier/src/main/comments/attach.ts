/**
 * Attaching comments to nodes.
 *
 * The parser returns comments as a flat list with positions; the printers
 * print nodes. To print a comment, Prettier must first decide which node it
 * belongs to, and whether it goes before it (leading), after it (trailing),
 * or inside it with nothing to stick to (dangling: `{ /* empty *\/ }`).
 *
 * For each comment it finds three nodes: the innermost node that contains
 * the comment (enclosing), and that node's children just before and just
 * after it (preceding, following). Then the comment's place on its line
 * decides:
 *
 *   - on its own line:      leading comment of the following node
 *   - at the end of a line: trailing comment of the preceding node
 *   - in the middle:        whichever side it is closer to
 *
 * Language handlers run first and override the default for the cases where
 * it reads badly (a comment before `else`, a comment in empty parentheses).
 * Prettier has dozens of them; this model has two.
 */
import type { Comment, Node } from '../../language-js/types.ts'
import { getNextNonSpaceNonCommentCharacter, hasNewline } from '../../utils/text.ts'

interface CommentContext {
  comment: Comment
  text: string
  enclosingNode?: Node
  precedingNode?: Node
  followingNode?: Node
}

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string' && typeof (value as Node).start === 'number'

/** Nodes a comment can stick to. A template's raw text cannot hold a comment. */
const canAttachComment = (node: Node) => node.type !== 'TemplateElement' && node.type !== 'EmptyStatement'

const childNodesCache = new WeakMap<Node, Node[]>()

/** The children of `node` a comment can attach to, in source order. Others are looked through. */
function getSortedChildNodes(node: Node): Node[] {
  const cached = childNodesCache.get(node)
  if (cached) return cached
  const children: Node[] = []
  for (const [key, value] of Object.entries(node)) {
    if (key === 'comments' || (key === 'key' && node.shorthand)) continue
    for (const child of Array.isArray(value) ? value : [value]) {
      if (!isNode(child)) continue
      if (canAttachComment(child)) children.push(child)
      else children.push(...getSortedChildNodes(child))
    }
  }
  children.sort((a, b) => a.start - b.start)
  childNodesCache.set(node, children)
  return children
}

/** Descends to the innermost node containing the comment, by binary search over its children. */
function decorateComment(node: Node, comment: Comment, enclosingNode?: Node): Omit<CommentContext, 'comment' | 'text'> {
  const children = getSortedChildNodes(node)
  let precedingNode: Node | undefined
  let followingNode: Node | undefined
  let left = 0
  let right = children.length
  while (left < right) {
    const middle = (left + right) >> 1
    const child = children[middle]!
    if (child.start <= comment.start && comment.end <= child.end) return decorateComment(child, comment, child)
    if (child.end <= comment.start) {
      precedingNode = child
      left = middle + 1
    } else {
      followingNode = child
      right = middle
    }
  }
  return {
    ...(enclosingNode && { enclosingNode }),
    ...(precedingNode && { precedingNode }),
    ...(followingNode && { followingNode }),
  }
}

function addComment(node: Node, comment: Comment, placement: 'leading' | 'trailing' | 'dangling') {
  comment.leading = placement === 'leading'
  comment.trailing = placement === 'trailing'
  ;(node.comments ??= []).push(comment)
}

/**
 * A comment between the `if` branch and `else` stays with the branch:
 * `} // because...` then `else {`. And a comment before a block goes inside it.
 */
function handleIfStatementComments({ comment, text, enclosingNode, precedingNode, followingNode }: CommentContext): boolean {
  if (enclosingNode?.type !== 'IfStatement' || !followingNode) return false
  if (getNextNonSpaceNonCommentCharacter(text, comment.end) === '}') return false
  if (precedingNode && precedingNode === enclosingNode.consequent && followingNode === enclosingNode.alternate) {
    if (precedingNode.type === 'BlockStatement') addComment(precedingNode, comment, 'trailing')
    else addComment(followingNode, comment, 'leading')
    return true
  }
  if (followingNode.type === 'BlockStatement' && followingNode.body.length > 0) {
    addComment(followingNode.body[0], comment, 'leading')
    return true
  }
  return false
}

/** `foo(/* nothing *\/)` and `function f(/* nothing *\/) {}`: dangling in the call or the function. */
function handleCommentInEmptyParens({ comment, text, enclosingNode }: CommentContext): boolean {
  if (getNextNonSpaceNonCommentCharacter(text, comment.end) !== ')') return false
  const isEmptyCall = (enclosingNode?.type === 'CallExpression' || enclosingNode?.type === 'NewExpression') && enclosingNode.arguments.length === 0
  const isEmptyFunction = enclosingNode?.params?.length === 0 && enclosingNode.body.start > comment.end
  if (!enclosingNode || !(isEmptyCall || isEmptyFunction)) return false
  addComment(enclosingNode, comment, 'dangling')
  return true
}

export function attachComments(ast: Node, comments: Comment[], text: string): void {
  for (const comment of comments) {
    const context: CommentContext = { comment, text, ...decorateComment(ast, comment) }
    const { precedingNode, followingNode, enclosingNode } = context
    if (handleIfStatementComments(context) || handleCommentInEmptyParens(context)) continue

    if (hasNewline(text, comment.start, true)) {
      // Own line: it describes what follows.
      if (followingNode) addComment(followingNode, comment, 'leading')
      else if (precedingNode) addComment(precedingNode, comment, 'trailing')
      else addComment(enclosingNode ?? ast, comment, 'dangling')
    } else if (hasNewline(text, comment.end)) {
      // End of line: it describes what precedes.
      if (precedingNode) addComment(precedingNode, comment, 'trailing')
      else if (followingNode) addComment(followingNode, comment, 'leading')
      else addComment(enclosingNode ?? ast, comment, 'dangling')
    } else if (precedingNode && followingNode) {
      // Mid-line, between two nodes: `a /* c */ b` goes with `b`, `a /* c */, b` with `a`.
      const gap = text.slice(comment.end, followingNode.start)
      addComment(/^[^\S\n]*$/.test(gap) ? followingNode : precedingNode, comment, /^[^\S\n]*$/.test(gap) ? 'leading' : 'trailing')
    } else if (precedingNode) {
      addComment(precedingNode, comment, 'trailing')
    } else if (followingNode) {
      addComment(followingNode, comment, 'leading')
    } else {
      addComment(enclosingNode ?? ast, comment, 'dangling')
    }
  }
}

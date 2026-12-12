/**
 * A renderer whose host nodes are plain objects (like react-test-renderer).
 *
 * The whole renderer is a host config: about fifteen small functions. The
 * reconciler does everything else. It also records each operation the
 * commit performs on the "screen", which makes the reconciler's choices
 * visible:
 *
 *   root.render(<List items={['a', 'b', 'c']} />)    // then: ['c', 'a', 'b']
 *   root.takeLog()   →   ['insertBefore <li>c</li> before <li>a</li>']
 *
 * One move, not three updates: that is what keys buy.
 */
import type { ReactNode } from '../react/element.ts'
import {
  createContainer,
  flushSync,
  updateContainer,
  type FiberRoot,
  type HostConfig,
  type RootOptions,
} from '../reconciler/index.ts'

export interface TestInstance {
  type: string
  props: Record<string, any>
  children: Array<TestInstance | TestText>
  parent: TestInstance | TestContainer | null
}

export interface TestText {
  text: string
  parent: TestInstance | TestContainer | null
}

export interface TestContainer {
  children: Array<TestInstance | TestText>
  log: string[]
}

function isText(node: TestInstance | TestText): node is TestText {
  return 'text' in node
}

function isEventOrSpecialProp(name: string, value: unknown): boolean {
  return name === 'children' || name === 'ref' || name === 'key' || typeof value === 'function'
}

/** `<li class="x">a</li>`, the node as markup. */
export function toMarkup(node: TestInstance | TestText): string {
  if (isText(node)) return node.text
  let attributes = ''
  for (const [name, value] of Object.entries(node.props)) {
    if (isEventOrSpecialProp(name, value) || value == null || value === false) continue
    attributes += ` ${name}="${typeof value === 'object' ? JSON.stringify(value) : String(value)}"`
  }
  return `<${node.type}${attributes}>${node.children.map(toMarkup).join('')}</${node.type}>`
}

function describe(node: TestInstance | TestText): string {
  const markup = toMarkup(node)
  return isText(node) ? JSON.stringify(markup) : markup
}

function remove(parent: { children: Array<TestInstance | TestText> }, child: TestInstance | TestText): void {
  const index = parent.children.indexOf(child)
  if (index !== -1) parent.children.splice(index, 1)
}

function rootContainerOf(node: TestInstance | TestContainer): TestContainer {
  let current: any = node
  while (current.parent != null) current = current.parent
  return current as TestContainer
}

function logFor(parent: TestInstance | TestContainer): string[] | null {
  const root = rootContainerOf(parent)
  return 'log' in root ? root.log : null
}

export const testHostConfig: HostConfig<TestInstance, TestText, TestContainer> = {
  createInstance(type, props) {
    return { type, props, children: [], parent: null }
  },
  createTextInstance(text) {
    return { text, parent: null }
  },
  appendInitialChild(parent, child) {
    parent.children.push(child)
    child.parent = parent
  },
  finalizeInitialChildren() {},

  appendChild(parent, child) {
    if (child.parent !== null) remove(child.parent, child) // a move: take it out first
    parent.children.push(child)
    child.parent = parent
    logFor(parent)?.push(`appendChild ${describe(child)}`)
  },
  insertBefore(parent, child, before) {
    if (child.parent !== null) remove(child.parent, child)
    parent.children.splice(parent.children.indexOf(before), 0, child)
    child.parent = parent
    logFor(parent)?.push(`insertBefore ${describe(child)} before ${describe(before)}`)
  },
  removeChild(parent, child) {
    logFor(parent)?.push(`removeChild ${describe(child)}`)
    remove(parent, child)
    child.parent = null
  },
  commitUpdate(instance, _type, oldProps, newProps) {
    instance.props = newProps
    const changed = Object.keys({ ...oldProps, ...newProps }).filter(
      (name) => name !== 'children' && !Object.is(oldProps[name], newProps[name]),
    )
    if (changed.length > 0) logFor(instance)?.push(`commitUpdate <${instance.type}> ${changed.join(', ')}`)
  },
  commitTextUpdate(textInstance, oldText, newText) {
    textInstance.text = newText
    if (textInstance.parent !== null) logFor(textInstance.parent)?.push(`commitTextUpdate ${JSON.stringify(oldText)} → ${JSON.stringify(newText)}`)
  },
  getPublicInstance(instance) {
    return instance
  },
}

export type TestJSON = { type: string; props: Record<string, any>; children: Array<TestJSON | string> | null } | string

function toJSON(node: TestInstance | TestText): TestJSON {
  if (isText(node)) return node.text
  const props: Record<string, any> = {}
  for (const [name, value] of Object.entries(node.props)) {
    if (name !== 'children' && name !== 'ref') props[name] = value
  }
  return { type: node.type, props, children: node.children.length ? node.children.map(toJSON) : null }
}

export interface TestRoot {
  render(element: ReactNode): void
  /** Synchronous, as in react-dom. */
  unmount(): void
  container: TestContainer
  /** The tree as `{ type, props, children }` objects (a single root node unwrapped). */
  toJSON(): TestJSON | TestJSON[] | null
  /** The tree as markup. */
  toString(): string
  /** The first host node matching `predicate`, depth-first. Its props are the latest committed. */
  find(predicate: (node: TestInstance) => boolean): TestInstance
  /** The host operations committed since the last call. */
  takeLog(): string[]
  /** The reconciler's root, as react-dom exposes it, to look at the fibers. */
  _internalRoot: FiberRoot
}

export function createRoot(options?: RootOptions): TestRoot {
  const container: TestContainer = { children: [], log: [] }
  const root = createContainer(container, testHostConfig, options)
  return {
    container,
    _internalRoot: root,
    render(element) {
      updateContainer(element, root)
    },
    unmount() {
      flushSync(() => updateContainer(null, root))
    },
    toJSON() {
      const children = container.children.map(toJSON)
      return children.length === 0 ? null : children.length === 1 ? children[0]! : children
    },
    toString() {
      return container.children.map(toMarkup).join('')
    },
    find(predicate) {
      const stack = [...container.children]
      while (stack.length > 0) {
        const node = stack.shift()!
        if (isText(node)) continue
        if (predicate(node)) return node
        stack.unshift(...node.children)
      }
      throw new Error('No host node matches')
    },
    takeLog() {
      return container.log.splice(0)
    },
  }
}

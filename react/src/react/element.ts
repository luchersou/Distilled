/**
 * Elements: plain objects that describe what to render.
 *
 *   <Button kind="primary">Save</Button>
 *     compiles to  jsx(Button, { kind: 'primary', children: 'Save' })
 *     and returns  { $$typeof: REACT_ELEMENT_TYPE, type: Button, key: null, props: {...} }
 *
 * An element is cheap and immutable. Rendering a component returns a new
 * tree of them every time. Comparing that description with the previous one
 * and changing only what differs is the reconciler's job: elements carry
 * no state and point at nothing on screen.
 *
 * `$$typeof` is a Symbol, so a JSON payload (which cannot contain one) can
 * never be mistaken for an element and injected into the page.
 *
 * As in React 19, `ref` is an ordinary prop. Only `key` is taken out: it
 * belongs to the parent's list, not to the component.
 */

export const REACT_ELEMENT_TYPE: unique symbol = Symbol.for('react.transitional.element') as any
export const REACT_FRAGMENT_TYPE: unique symbol = Symbol.for('react.fragment') as any
export const REACT_CONTEXT_TYPE: unique symbol = Symbol.for('react.context') as any
export const REACT_MEMO_TYPE: unique symbol = Symbol.for('react.memo') as any

export type Key = string | null

/**
 * Something JSX can use as a tag but that is not a function at runtime
 * (Fragment, a context, a memo). The call signature exists for TypeScript.
 */
export interface ExoticComponent<P = {}> {
  (props: P): ReactNode
  readonly $$typeof: symbol
}

export type FunctionComponent<P = any> = (props: P) => ReactNode

/** A host tag ('div'), a function component, or one of the exotic types. */
export type ElementType = string | FunctionComponent | ExoticComponent<any>

export interface ReactElement<P = any> {
  $$typeof: typeof REACT_ELEMENT_TYPE
  type: ElementType
  key: Key
  props: P
}

export type ReactNode =
  | ReactElement
  | string
  | number
  | bigint
  | boolean
  | null
  | undefined
  | Iterable<ReactNode>

/** Groups children without adding a node: `<>a b</>`. */
export const Fragment = REACT_FRAGMENT_TYPE as unknown as ExoticComponent<{
  children?: ReactNode
}>

function ReactElement(type: ElementType, key: Key, props: any): ReactElement {
  return { $$typeof: REACT_ELEMENT_TYPE, type, key, props }
}

/** The automatic JSX runtime's entry point: children are already in `config`. */
export function jsx(type: ElementType, config: Record<string, any>, maybeKey?: string): ReactElement {
  let key: Key = null
  if (maybeKey !== undefined) key = '' + maybeKey
  if (config.key !== undefined) key = '' + config.key
  let props = config
  if ('key' in config) {
    props = {}
    for (const name in config) if (name !== 'key') props[name] = config[name]
  }
  return ReactElement(type, key, props)
}

/** The classic API: `createElement(type, props, ...children)`. */
export function createElement(
  type: ElementType,
  config?: Record<string, any> | null,
  ...children: ReactNode[]
): ReactElement {
  const props: Record<string, any> = {}
  let key: Key = null
  if (config != null) {
    if (config.key !== undefined) key = '' + config.key
    for (const name in config) if (name !== 'key') props[name] = config[name]
  }
  // One child is stored as is, several as an array. Children never get
  // their own argument in the element: they are just another prop.
  if (children.length === 1) props.children = children[0]
  else if (children.length > 1) props.children = children
  return ReactElement(type, key, props)
}

export function isValidElement(object: unknown): object is ReactElement {
  return (
    typeof object === 'object' &&
    object !== null &&
    (object as ReactElement).$$typeof === REACT_ELEMENT_TYPE
  )
}

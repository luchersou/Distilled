/**
 * A minimal react-dom: a DOM host config plus React's event system.
 *
 * Event delegation: React never adds a listener to a button. `createRoot`
 * adds one listener per event type to the root container, and each DOM
 * node points back at its fiber and holds its latest props. When a native
 * event bubbles up to the container:
 *
 *   native click on <span> ─► container listener
 *     1. the span's fiber, then up `fiber.return`: the host ancestors' props
 *     2. capture phase: onClickCapture, root → target
 *     3. bubble phase:  onClick,        target → root (stopPropagation ends it)
 *   all with the event's priority: a click is discrete (SyncLane), a
 *   mousemove continuous, so the updates handlers make get the right lane
 *
 * Handlers are read from the node's *current* props, so a re-render that
 * passes a new `onClick` needs no DOM work at all.
 *
 * Controlled inputs: after the handlers, the input is re-rendered at once
 * and its `value` reset to the prop. A handler that does not update state
 * leaves the input unchanged, whatever was typed.
 *
 * This file is a model of packages/react-dom and react-dom-bindings. It
 * leaves out hydration, portals, `dangerouslySetInnerHTML`, SVG namespaces,
 * form actions, resources (stylesheets, scripts), most input special cases
 * and the plugin system that maps events (it is a table here).
 */
import type { ReactNode } from '../react/element.ts'
import {
  ContinuousEventPriority,
  createContainer,
  DefaultEventPriority,
  DiscreteEventPriority,
  flushSync,
  getCurrentUpdatePriority,
  HostComponent,
  setCurrentUpdatePriority,
  updateContainer,
  type EventPriority,
  type Fiber,
  type HostConfig,
  type RootOptions,
} from '../reconciler/index.ts'

const randomKey = Math.random().toString(36).slice(2)
const internalInstanceKey = '__reactFiber$' + randomKey
const internalPropsKey = '__reactProps$' + randomKey
const listeningMarker = '_reactListening' + randomKey

type Props = Record<string, any>

// ─── Properties ──────────────────────────────────────────────────────────

function isEventProp(name: string): boolean {
  return name.length > 2 && name.startsWith('on') && name[2] === name[2]!.toUpperCase()
}

function setProp(element: HTMLElement, name: string, value: any, prevValue: any): void {
  if (name === 'children' || name === 'key' || name === 'ref' || isEventProp(name)) return
  if (name === 'style') {
    const prev: Props = prevValue ?? {}
    const next: Props = value ?? {}
    for (const key in prev) if (!(key in next)) element.style.setProperty(toKebab(key), '')
    for (const key in next) if (prev[key] !== next[key]) element.style.setProperty(toKebab(key), toCssValue(key, next[key]))
    return
  }
  if (name === 'value' || name === 'checked') {
    // Properties, not attributes: the attribute is only the initial value.
    const input = element as HTMLInputElement
    if (name === 'value') {
      const stringValue = value == null ? '' : String(value)
      if (input.value !== stringValue) input.value = stringValue // keeps the cursor when equal
    } else {
      input.checked = !!value
    }
    return
  }
  const attribute = name === 'className' ? 'class' : name === 'htmlFor' ? 'for' : name
  if (value == null || value === false) element.removeAttribute(attribute)
  else if (value === true) element.setAttribute(attribute, '')
  else element.setAttribute(attribute, String(value))
}

function toKebab(name: string): string {
  return name.startsWith('--') ? name : name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())
}

const unitlessStyles = new Set(['opacity', 'zIndex', 'flex', 'flexGrow', 'flexShrink', 'fontWeight', 'lineHeight', 'order'])

function toCssValue(name: string, value: unknown): string {
  if (value == null || typeof value === 'boolean' || value === '') return ''
  if (typeof value === 'number' && value !== 0 && !unitlessStyles.has(name)) return value + 'px'
  return String(value)
}

function precacheFiberNode(fiber: Fiber, node: Node): void {
  ;(node as any)[internalInstanceKey] = fiber
}

function getFiberCurrentPropsFromNode(node: Node): Props | null {
  return (node as any)[internalPropsKey] ?? null
}

export const domHostConfig: HostConfig<HTMLElement, Text, Element> = {
  createInstance(type, props, root, fiber) {
    const element = root.ownerDocument!.createElement(type)
    precacheFiberNode(fiber, element)
    ;(element as any)[internalPropsKey] = props
    return element
  },
  createTextInstance(text, root, fiber) {
    const node = root.ownerDocument!.createTextNode(text)
    precacheFiberNode(fiber, node)
    return node
  },
  appendInitialChild(parent, child) {
    parent.appendChild(child)
  },
  finalizeInitialChildren(element, _type, props) {
    for (const name in props) setProp(element, name, props[name], undefined)
  },
  appendChild(parent, child) {
    parent.appendChild(child)
  },
  insertBefore(parent, child, before) {
    parent.insertBefore(child, before)
  },
  removeChild(parent, child) {
    parent.removeChild(child)
  },
  commitUpdate(element, _type, oldProps, newProps) {
    // The diff: removed props first, then changed ones.
    for (const name in oldProps) {
      if (!(name in newProps)) setProp(element, name, null, oldProps[name])
    }
    for (const name in newProps) {
      if (newProps[name] !== oldProps[name]) setProp(element, name, newProps[name], oldProps[name])
    }
    ;(element as any)[internalPropsKey] = newProps
  },
  commitTextUpdate(textInstance, _oldText, newText) {
    textInstance.nodeValue = newText
  },
  getPublicInstance(instance) {
    return instance
  },
}

// ─── Events ──────────────────────────────────────────────────────────────

/** Native event → the React props it triggers, and its priority. */
const eventTable: Record<string, { names: string[]; priority: EventPriority }> = {
  click: { names: ['onClick'], priority: DiscreteEventPriority },
  dblclick: { names: ['onDoubleClick'], priority: DiscreteEventPriority },
  keydown: { names: ['onKeyDown'], priority: DiscreteEventPriority },
  keyup: { names: ['onKeyUp'], priority: DiscreteEventPriority },
  input: { names: ['onInput'], priority: DiscreteEventPriority },
  change: { names: [], priority: DiscreteEventPriority },
  submit: { names: ['onSubmit'], priority: DiscreteEventPriority },
  focusin: { names: ['onFocus'], priority: DiscreteEventPriority },
  focusout: { names: ['onBlur'], priority: DiscreteEventPriority },
  mousemove: { names: ['onMouseMove'], priority: ContinuousEventPriority },
}

function isTextInput(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false
  const name = (node as Element).nodeName
  if (name === 'TEXTAREA') return true
  if (name !== 'INPUT') return false
  const type = (node as HTMLInputElement).type
  return type !== 'checkbox' && type !== 'radio'
}

/** React's onChange fires on every keystroke for text fields, unlike the native change event. */
function reactNamesFor(domEventName: string, target: EventTarget | null): string[] {
  const names = [...eventTable[domEventName]!.names]
  if (domEventName === 'input' && isTextInput(target)) names.push('onChange')
  if (domEventName === 'change' && !isTextInput(target)) names.push('onChange')
  return names
}

export interface SyntheticEvent {
  type: string
  nativeEvent: Event
  target: EventTarget | null
  currentTarget: EventTarget | null
  stopPropagation(): void
  preventDefault(): void
  isPropagationStopped(): boolean
  defaultPrevented: boolean
  [key: string]: any
}

function createSyntheticEvent(nativeEvent: Event): SyntheticEvent {
  let propagationStopped = false
  const event: SyntheticEvent = {
    type: nativeEvent.type,
    nativeEvent,
    target: nativeEvent.target,
    currentTarget: null,
    defaultPrevented: nativeEvent.defaultPrevented,
    stopPropagation() {
      propagationStopped = true
      nativeEvent.stopPropagation()
    },
    preventDefault() {
      event.defaultPrevented = true
      nativeEvent.preventDefault()
    },
    isPropagationStopped: () => propagationStopped,
  }
  // The fields handlers commonly read, copied from the native event.
  for (const key of ['key', 'code', 'button', 'clientX', 'clientY', 'altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
    if (key in nativeEvent) event[key] = (nativeEvent as any)[key]
  }
  return event
}

function getClosestFiberFromNode(node: Node | null): Fiber | null {
  for (let current = node; current !== null; current = current.parentNode) {
    const fiber = (current as any)[internalInstanceKey] as Fiber | undefined
    if (fiber !== undefined) return fiber
  }
  return null
}

/** The host ancestors of the target, nearest first, with their current props. */
function collectPath(targetFiber: Fiber, container: Element): Array<{ node: Element; props: Props }> {
  const path: Array<{ node: Element; props: Props }> = []
  for (let fiber: Fiber | null = targetFiber; fiber !== null; fiber = fiber.return) {
    if (fiber.tag !== HostComponent) continue
    const node = fiber.stateNode as Element
    if (node === container) break
    const props = getFiberCurrentPropsFromNode(node)
    if (props !== null) path.push({ node, props })
  }
  return path
}

function dispatchEventForPlugins(domEventName: string, nativeEvent: Event, container: Element): void {
  const targetFiber = getClosestFiberFromNode(nativeEvent.target as Node | null)
  if (targetFiber === null) return
  const path = collectPath(targetFiber, container)
  for (const reactName of reactNamesFor(domEventName, nativeEvent.target)) {
    const event = createSyntheticEvent(nativeEvent)
    // Capture: from the root down to the target.
    for (let i = path.length - 1; i >= 0 && !event.isPropagationStopped(); i--) {
      const handler = path[i]!.props[reactName + 'Capture']
      if (typeof handler === 'function') {
        event.currentTarget = path[i]!.node
        handler(event)
      }
    }
    // Bubble: from the target up.
    for (let i = 0; i < path.length && !event.isPropagationStopped(); i++) {
      const handler = path[i]!.props[reactName]
      if (typeof handler === 'function') {
        event.currentTarget = path[i]!.node
        handler(event)
      }
    }
  }
}

function dispatchEvent(domEventName: string, nativeEvent: Event, container: Element): void {
  const previousPriority = getCurrentUpdatePriority()
  try {
    setCurrentUpdatePriority(eventTable[domEventName]?.priority ?? DefaultEventPriority)
    dispatchEventForPlugins(domEventName, nativeEvent, container)
  } finally {
    setCurrentUpdatePriority(previousPriority)
  }
  restoreControlledState(nativeEvent.target)
}

/** A controlled input shows its `value` prop, not what was typed, unless state changed it. */
function restoreControlledState(target: EventTarget | null): void {
  if (!isTextInput(target)) return
  const input = target as HTMLInputElement
  if (!('value' in (getFiberCurrentPropsFromNode(input) ?? {}))) return
  flushSync() // render the handler's updates now
  const props = getFiberCurrentPropsFromNode(input)!
  const value = props.value == null ? '' : String(props.value)
  if (input.value !== value) input.value = value
}

function listenToAllSupportedEvents(container: Element): void {
  if ((container as any)[listeningMarker]) return
  ;(container as any)[listeningMarker] = true
  for (const domEventName of Object.keys(eventTable)) {
    container.addEventListener(domEventName, (event) => dispatchEvent(domEventName, event, container))
  }
}

// ─── The root ────────────────────────────────────────────────────────────

export interface Root {
  render(children: ReactNode): void
  unmount(): void
}

export function createRoot(container: Element, options?: RootOptions): Root {
  const root = createContainer(container, domHostConfig, options)
  // Clear whatever was there (React does this on the first commit).
  container.textContent = ''
  listenToAllSupportedEvents(container)
  return {
    render(children) {
      updateContainer(children, root)
    },
    unmount() {
      flushSync(() => updateContainer(null, root))
    },
  }
}

export { flushSync }

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { useRef, useState } from '../src/react/index.ts'
import { createRoot, type Root } from '../src/renderers/dom.ts'
import { act, flushMicrotasks, installMockScheduler } from '../src/scheduler/mock.ts'

installMockScheduler()

let container: HTMLElement
let root: Root
let log: string[]
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  log = []
})
afterEach(() => {
  root.unmount()
  container.remove()
})

function click(element: Element): void {
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

function type(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('the DOM host config', () => {
  test('props become attributes, properties and styles; changes are diffed', async () => {
    await act(() =>
      root.render(
        <div className="box" id="main" hidden={false} data-x={1} style={{ marginTop: 4, opacity: 0.5 }}>
          <label htmlFor="name">Name</label>
        </div>,
      ),
    )
    expect(container.innerHTML).toBe(
      '<div class="box" id="main" data-x="1" style="margin-top: 4px; opacity: 0.5;"><label for="name">Name</label></div>',
    )
    await act(() => root.render(<div className="box2" hidden style={{ opacity: 1 }} />))
    expect(container.innerHTML).toBe('<div class="box2" style="opacity: 1;" hidden=""></div>')
  })

  test('the root container is cleared, and unmount removes everything', async () => {
    container.innerHTML = '<p>server markup</p>'
    root = createRoot(container)
    await act(() => root.render(<p>client</p>))
    expect(container.innerHTML).toBe('<p>client</p>')
    root.unmount()
    expect(container.innerHTML).toBe('')
  })

  test('refs get the DOM node', async () => {
    let ref!: { current: HTMLInputElement | null }
    function Focusable() {
      ref = useRef<HTMLInputElement | null>(null)
      return <input ref={ref} />
    }
    await act(() => root.render(<Focusable />))
    expect(ref.current).toBe(container.querySelector('input'))
  })
})

describe('events', () => {
  test('a click updates state; the update renders in a microtask (discrete priority)', async () => {
    function Counter() {
      const [count, setCount] = useState(0)
      return <button onClick={() => setCount((c) => c + 1)}>{count}</button>
    }
    await act(() => root.render(<Counter />))
    const button = container.querySelector('button')!
    click(button)
    click(button)
    expect(button.textContent).toBe('0')
    await flushMicrotasks() // no scheduler task needed
    expect(button.textContent).toBe('2')
  })

  test('capture handlers run root to target, then bubble handlers target to root', async () => {
    await act(() =>
      root.render(
        <div onClickCapture={() => log.push('div capture')} onClick={() => log.push('div bubble')}>
          <p onClickCapture={() => log.push('p capture')} onClick={() => log.push('p bubble')}>
            <span onClick={(e: any) => log.push(`span bubble, currentTarget ${e.currentTarget.nodeName}`)}>x</span>
          </p>
        </div>,
      ),
    )
    click(container.querySelector('span')!)
    expect(log).toEqual(['div capture', 'p capture', 'span bubble, currentTarget SPAN', 'p bubble', 'div bubble'])
  })

  test('stopPropagation stops the synthetic event (and the native one)', async () => {
    let nativeReachedDocument = false
    const onDocumentClick = () => (nativeReachedDocument = true)
    document.addEventListener('click', onDocumentClick)
    await act(() =>
      root.render(
        <div onClick={() => log.push('outer')}>
          <button
            onClick={(e: any) => {
              log.push('inner')
              e.stopPropagation()
            }}
          />
        </div>,
      ),
    )
    click(container.querySelector('button')!)
    document.removeEventListener('click', onDocumentClick)
    expect(log).toEqual(['inner'])
    expect(nativeReachedDocument).toBe(false)
  })

  test('handlers are read from the latest props: a new handler needs no DOM work', async () => {
    function App({ label }: { label: string }) {
      return <button onClick={() => log.push(label)}>go</button>
    }
    await act(() => root.render(<App label="first" />))
    const button = container.querySelector('button')!
    await act(() => root.render(<App label="second" />))
    expect(container.querySelector('button')).toBe(button)
    click(button)
    expect(log).toEqual(['second'])
  })

  test('onChange fires on every keystroke for text inputs', async () => {
    function Field() {
      const [text, setText] = useState('')
      return (
        <>
          <input value={text} onChange={(e: any) => setText(e.target.value)} />
          <p>{text}</p>
        </>
      )
    }
    await act(() => root.render(<Field />))
    const input = container.querySelector('input')!
    type(input, 'h')
    type(input, 'hi')
    await act()
    expect(container.querySelector('p')!.textContent).toBe('hi')
    expect(input.value).toBe('hi')
  })

  test('a controlled input whose handler does not update state keeps its value', async () => {
    function Locked() {
      const [text, setText] = useState('fixed')
      return <input value={text} onChange={(e: any) => setText(e.target.value.toUpperCase())} />
    }
    await act(() => root.render(<Locked />))
    const input = container.querySelector('input')!
    type(input, 'fixeda')
    expect(input.value).toBe('FIXEDA') // the handler's state, applied before the event returned
    await act(() => root.render(<input value="frozen" onChange={() => {}} />))
    const frozen = container.querySelector('input')! // a new node: the root's element type changed
    type(frozen, 'frozenzzz')
    expect(frozen.value).toBe('frozen')
  })

  test('checkboxes: onChange comes from the native change event', async () => {
    function Toggle() {
      const [on, setOn] = useState(false)
      return (
        <label>
          <input type="checkbox" checked={on} onChange={(e: any) => setOn(e.target.checked)} />
          {on ? 'on' : 'off'}
        </label>
      )
    }
    await act(() => root.render(<Toggle />))
    click(container.querySelector('input')!)
    await act()
    expect(container.querySelector('label')!.textContent).toBe('on')
  })
})

import { beforeEach, describe, expect, test } from 'vitest'
import { createContext, memo, useContext, useState, type ReactNode } from '../src/react/index.ts'
import { createRoot, type TestRoot } from '../src/renderers/test-renderer.ts'
import { act, installMockScheduler } from '../src/scheduler/mock.ts'

installMockScheduler()

let root: TestRoot
let log: string[]
beforeEach(() => {
  root = createRoot()
  log = []
})

async function render(element: ReactNode): Promise<void> {
  await act(() => root.render(element))
}

const Theme = createContext('light')

function ThemedLabel({ name }: { name: string }) {
  const theme = useContext(Theme)
  log.push(`${name}: ${theme}`)
  return <i>{theme}</i>
}

describe('context', () => {
  test('a reader gets the nearest provider’s value, or the default', async () => {
    await render(
      <>
        <ThemedLabel name="outside" />
        <Theme value="dark">
          <ThemedLabel name="dark" />
          <Theme.Provider value="blue">
            <ThemedLabel name="nested" />
          </Theme.Provider>
          <ThemedLabel name="after nested" />
        </Theme>
      </>,
    )
    expect(root.toString()).toBe('<i>light</i><i>dark</i><i>blue</i><i>dark</i>')
  })

  test('a new value reaches readers even below a memo that bails out', async () => {
    const Static = memo(function Static() {
      log.push('static')
      return <ThemedLabel name="reader" />
    })
    let setTheme!: (theme: string) => void
    function App() {
      const [theme, set] = useState('light')
      setTheme = set
      return (
        <Theme value={theme}>
          <Static />
        </Theme>
      )
    }
    await render(<App />)
    log = []
    await act(() => setTheme('dark'))
    // Static did not render; only the reader did.
    expect(log).toEqual(['reader: dark'])
    expect(root.toString()).toBe('<i>dark</i>')
  })

  test('the same value re-renders no reader', async () => {
    const Static = memo(() => <ThemedLabel name="reader" />)
    let setCount!: (n: number) => void
    function App() {
      const [count, set] = useState(0)
      setCount = set
      log.push(`app ${count}`)
      return (
        <Theme value="dark">
          <Static />
        </Theme>
      )
    }
    await render(<App />)
    log = []
    await act(() => setCount(1))
    expect(log).toEqual(['app 1'])
  })

  test('the value stack is restored after an interrupted provider (siblings see the outer value)', async () => {
    await render(
      <Theme value="outer">
        <Theme value="inner">
          <ThemedLabel name="a" />
        </Theme>
        <ThemedLabel name="b" />
      </Theme>,
    )
    await render(<ThemedLabel name="c" />)
    expect(log).toEqual(['a: inner', 'b: outer', 'c: light'])
  })
})

describe('memo', () => {
  function Label({ text }: { text: string }) {
    log.push(`label ${text}`)
    return <b>{text}</b>
  }
  const MemoLabel = memo(Label)

  test('skips rendering when props are shallowly equal', async () => {
    let setCount!: (n: number) => void
    function App() {
      const [count, set] = useState(0)
      setCount = set
      return (
        <>
          <MemoLabel text="same" />
          <Label text={`plain ${count}`} />
        </>
      )
    }
    await render(<App />)
    log = []
    await act(() => setCount(1))
    expect(log).toEqual(['label plain 1'])
  })

  test('a custom compare decides', async () => {
    const ByLength = memo(Label, (prev, next) => prev.text.length === next.text.length)
    await render(<ByLength text="abc" />)
    await render(<ByLength text="xyz" />)
    await render(<ByLength text="long" />)
    expect(log).toEqual(['label abc', 'label long'])
    expect(root.toString()).toBe('<b>long</b>')
  })

  test('its own state updates still re-render it', async () => {
    let setN!: (n: number) => void
    const Counter = memo(function Counter() {
      const [n, set] = useState(0)
      setN = set
      log.push(`counter ${n}`)
      return <p>{n}</p>
    })
    await render(<Counter />)
    await act(() => setN(1))
    expect(log).toEqual(['counter 0', 'counter 1'])
  })
})

import { beforeEach, describe, expect, test } from 'vitest'
import { Fragment, useState, type ReactNode } from '../src/react/index.ts'
import { createRoot, type TestRoot } from '../src/renderers/test-renderer.ts'
import { act, installMockScheduler } from '../src/scheduler/mock.ts'

installMockScheduler()

let root: TestRoot
beforeEach(() => {
  root = createRoot()
})

async function render(element: ReactNode): Promise<string[]> {
  await act(() => root.render(element))
  return root.takeLog()
}

function List({ items }: { items: string[] }) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  )
}

describe('mounting', () => {
  test('a new tree is built off-screen and inserted with one operation', async () => {
    expect(await render(<List items={['a', 'b', 'c']} />)).toEqual([
      'appendChild <ul><li>a</li><li>b</li><li>c</li></ul>',
    ])
    expect(root.toJSON()).toEqual({
      type: 'ul',
      props: {},
      children: ['a', 'b', 'c'].map((item) => ({ type: 'li', props: {}, children: [item] })),
    })
  })

  test('null, undefined, booleans and empty strings render nothing; numbers render as text', async () => {
    await render(
      <div>
        {null}
        {undefined}
        {false}
        {true}
        {''}
        {0}
        {'x'}
      </div>,
    )
    expect(root.toString()).toBe('<div>0x</div>')
  })

  test('fragments and nested arrays add no node', async () => {
    await render(
      <>
        <p>1</p>
        {[<p key="a">2</p>, [<p key="b">3</p>, <p key="c">4</p>]]}
        <Fragment>
          <p>5</p>
        </Fragment>
      </>,
    )
    expect(root.toString()).toBe('<p>1</p><p>2</p><p>3</p><p>4</p><p>5</p>')
  })

  test('an object that is not an element is not a valid child', async () => {
    const errors: unknown[] = []
    root = createRoot({ onUncaughtError: (error) => errors.push(error) })
    await render(<div>{{ a: 1 } as any}</div>)
    expect(String(errors[0])).toContain('Objects are not valid as a React child (found: object with keys {a})')
  })
})

describe('updates', () => {
  test('same type in the same place: the node is kept and only what changed is touched', async () => {
    await render(<div className="a">hello</div>)
    expect(await render(<div className="b">hello</div>)).toEqual(['commitUpdate <div> className'])
    expect(await render(<div className="b">bye</div>)).toEqual(['commitTextUpdate "hello" → "bye"'])
    expect(await render(<div className="b">bye</div>)).toEqual([]) // new props object, nothing different
  })

  test('a different type replaces the whole subtree', async () => {
    await render(<div>x</div>)
    expect(await render(<section>x</section>)).toEqual(['removeChild <div>x</div>', 'appendChild <section>x</section>'])
  })

  test('appending to a list inserts only the new item', async () => {
    await render(<List items={['a', 'b']} />)
    expect(await render(<List items={['a', 'b', 'c']} />)).toEqual(['appendChild <li>c</li>'])
  })

  test('prepending with keys inserts one node; the others are untouched', async () => {
    await render(<List items={['b', 'c']} />)
    expect(await render(<List items={['a', 'b', 'c']} />)).toEqual(['insertBefore <li>a</li> before <li>b</li>'])
  })

  test('removing from the middle removes one node', async () => {
    await render(<List items={['a', 'b', 'c']} />)
    expect(await render(<List items={['a', 'c']} />)).toEqual(['removeChild <li>b</li>'])
  })

  test('moving the last item to the front... moves the others (lastPlacedIndex favors moves to the right)', async () => {
    await render(<List items={['a', 'b', 'c', 'd']} />)
    // d keeps its place (old index 3); a, b, c had smaller old indexes: they move after it.
    expect(await render(<List items={['d', 'a', 'b', 'c']} />)).toEqual([
      'appendChild <li>a</li>',
      'appendChild <li>b</li>',
      'appendChild <li>c</li>',
    ])
  })

  test('moving the first item to the end is one operation', async () => {
    await render(<List items={['a', 'b', 'c', 'd']} />)
    expect(await render(<List items={['b', 'c', 'd', 'a']} />)).toEqual(['appendChild <li>a</li>'])
  })

  test('a swap moves one node', async () => {
    await render(<List items={['a', 'b', 'c', 'd']} />)
    expect(await render(<List items={['a', 'c', 'b', 'd']} />)).toEqual(['insertBefore <li>b</li> before <li>d</li>'])
  })

  test('mixed insert, delete and move', async () => {
    await render(<List items={['a', 'b', 'c', 'd']} />)
    expect(await render(<List items={['a', 'b', 'd', 'c', 'e']} />)).toEqual([
      'appendChild <li>c</li>',
      'appendChild <li>e</li>',
    ])
    expect(await render(<List items={['e', 'a', 'x']} />)).toEqual([
      'removeChild <li>b</li>',
      'removeChild <li>d</li>',
      'removeChild <li>c</li>',
      'appendChild <li>a</li>',
      'appendChild <li>x</li>',
    ])
    expect(root.toString()).toBe('<ul><li>e</li><li>a</li><li>x</li></ul>')
  })

  test('a component inserted between host nodes finds the right sibling (getHostSibling)', async () => {
    const Pair = ({ id }: { id: string }) => (
      <>
        <i>{id}1</i>
        <i>{id}2</i>
      </>
    )
    await render(
      <div>
        <b>start</b>
        {null}
        <b>end</b>
      </div>,
    )
    expect(
      await render(
        <div>
          <b>start</b>
          <Pair id="p" />
          <b>end</b>
        </div>,
      ),
    ).toEqual(['insertBefore <i>p1</i> before <b>end</b>', 'insertBefore <i>p2</i> before <b>end</b>'])
  })
})

describe('identity and state', () => {
  let setters: Record<string, (n: number) => void> = {}
  function Counter({ id }: { id: string }) {
    const [count, setCount] = useState(0)
    setters[id] = setCount
    return (
      <li>
        {id}:{count}
      </li>
    )
  }

  beforeEach(() => {
    setters = {}
  })

  test('with keys, state follows the item when the list is reordered', async () => {
    await render(
      <ul>
        {['a', 'b'].map((id) => (
          <Counter key={id} id={id} />
        ))}
      </ul>,
    )
    await act(() => setters.a!(5))
    await render(
      <ul>
        {['b', 'a'].map((id) => (
          <Counter key={id} id={id} />
        ))}
      </ul>,
    )
    expect(root.toString()).toBe('<ul><li>b:0</li><li>a:5</li></ul>')
  })

  test('without keys, state stays at its position', async () => {
    await render(
      <ul>
        {['a', 'b'].map((id) => (
          <Counter id={id} />
        ))}
      </ul>,
    )
    await act(() => setters.a!(5))
    await render(
      <ul>
        {['b', 'a'].map((id) => (
          <Counter id={id} />
        ))}
      </ul>,
    )
    expect(root.toString()).toBe('<ul><li>b:5</li><li>a:0</li></ul>')
  })

  test('changing the key remounts: a fresh component with fresh state', async () => {
    await render(<Counter key="1" id="x" />)
    await act(() => setters.x!(7))
    expect(root.toString()).toBe('<li>x:7</li>')
    await render(<Counter key="2" id="x" />)
    expect(root.toString()).toBe('<li>x:0</li>')
  })

  test('the same component under a different parent type remounts', async () => {
    await render(
      <div>
        <Counter id="x" />
      </div>,
    )
    await act(() => setters.x!(3))
    await render(
      <section>
        <Counter id="x" />
      </section>,
    )
    expect(root.toString()).toBe('<section><li>x:0</li></section>')
  })
})

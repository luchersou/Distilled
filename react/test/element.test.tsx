import { describe, expect, test } from 'vitest'
import {
  createContext,
  createElement,
  Fragment,
  isValidElement,
  memo,
  useState,
} from '../src/react/index.ts'
import { REACT_ELEMENT_TYPE } from '../src/react/element.ts'

function Button(props: { kind: string; children?: unknown }) {
  return <button>{props.children as string}</button>
}

describe('elements', () => {
  test('JSX compiles to a plain object tagged with a symbol', () => {
    const element = <Button kind="primary">Save</Button>
    expect(element).toEqual({
      $$typeof: REACT_ELEMENT_TYPE,
      type: Button,
      key: null,
      props: { kind: 'primary', children: 'Save' },
    })
    expect(isValidElement(element)).toBe(true)
    // JSON cannot carry a Symbol, so a parsed payload is never an element.
    expect(isValidElement(JSON.parse(JSON.stringify(element)))).toBe(false)
  })

  test('the key is taken out of props and turned into a string; ref stays a prop (React 19)', () => {
    const ref = { current: null }
    const element = <li key={1} ref={ref} id="x" />
    expect(element.key).toBe('1')
    expect(element.props).toEqual({ ref, id: 'x' })
  })

  test('createElement: one child as is, several as an array', () => {
    expect(createElement('p', null, 'a').props.children).toBe('a')
    expect(createElement('p', null, 'a', 'b').props.children).toEqual(['a', 'b'])
    expect(createElement('p', { key: 'k', title: 't' }).key).toBe('k')
    expect(createElement('p', { key: 'k', title: 't' }).props).toEqual({ title: 't' })
  })

  test('Fragment, context and memo are element types, not functions', () => {
    expect((<></>).type).toBe(Fragment)
    const Theme = createContext('light')
    expect(Theme.Provider).toBe(Theme)
    expect(Theme._currentValue).toBe('light')
    const Memo = memo(Button)
    expect((Memo as any).type).toBe(Button)
  })

  test('hooks outside a render throw: there is no dispatcher', () => {
    expect(() => useState(0)).toThrow('Invalid hook call')
  })
})

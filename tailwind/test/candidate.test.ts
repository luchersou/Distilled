import { describe, expect, it } from 'vitest'
import { compile } from '../src/index.ts'
import { THEME } from './utils.ts'

const { designSystem: ds } = await compile(THEME)
const parse = (raw: string) => ds.parseCandidate(raw)

describe('candidates', () => {
  it('parses a static utility, and tries the functional one with the same root', () => {
    // `flex` is static, and also `flex` with no value (which compiles to nothing).
    expect(parse('flex')).toEqual([
      { kind: 'static', root: 'flex', variants: [], important: false, raw: 'flex' },
      { kind: 'functional', root: 'flex', value: null, modifier: null, variants: [], important: false, raw: 'flex' },
    ])
  })

  it('finds the root by trying each dash from the right', () => {
    const [candidate] = parse('grid-cols-3')
    expect(candidate).toMatchObject({ kind: 'functional', root: 'grid-cols', value: { kind: 'named', value: '3' } })
  })

  it('yields one candidate per registered root that fits', () => {
    // `inset-x-4` is `inset-x` + `4`, and also `inset` + `x-4` (which will not compile).
    const roots = parse('inset-x-4').map((c) => (c.kind === 'functional' ? c.root : null))
    expect(roots).toEqual(['inset-x', 'inset'])
  })

  it('reads a modifier, which might also be the second half of a fraction', () => {
    expect(parse('bg-red-500/50')[0]).toMatchObject({
      root: 'bg',
      value: { kind: 'named', value: 'red-500', fraction: 'red-500/50' },
      modifier: { kind: 'named', value: '50' },
    })
  })

  it('parses arbitrary values, decoding underscores and keeping type hints', () => {
    expect(parse('w-[calc(100%-2rem)]')[0]).toMatchObject({ value: { kind: 'arbitrary', dataType: null, value: 'calc(100% - 2rem)' } })
    expect(parse('grid-cols-[1fr_2fr]')[0]).toMatchObject({ value: { kind: 'arbitrary', value: '1fr 2fr' } })
    expect(parse('text-[length:var(--size)]')[0]).toMatchObject({ value: { kind: 'arbitrary', dataType: 'length', value: 'var(--size)' } })
  })

  it('reads `(--var)` as shorthand for `[var(--var)]`', () => {
    expect(parse('bg-(--brand)')[0]).toMatchObject({ value: { kind: 'arbitrary', value: 'var(--brand)' } })
    expect(parse('bg-red-500/(--alpha)')[0]).toMatchObject({ modifier: { kind: 'arbitrary', value: 'var(--alpha)' } })
  })

  it('parses arbitrary properties', () => {
    expect(parse('[mask-type:alpha]')[0]).toMatchObject({ kind: 'arbitrary', property: 'mask-type', value: 'alpha' })
  })

  it('reads important at the end, or at the start (v3 style)', () => {
    expect(parse('p-4!')[0]).toMatchObject({ root: 'p', important: true })
    expect(parse('!p-4')[0]).toMatchObject({ root: 'p', important: true })
  })

  it('stores variants innermost first', () => {
    const [candidate] = parse('md:hover:flex')
    expect(candidate!.variants).toEqual([
      { kind: 'static', root: 'hover' },
      { kind: 'static', root: 'md' },
    ])
  })

  it('parses functional, compound and arbitrary variants', () => {
    expect(ds.parseVariant('data-[state=open]')).toEqual({
      kind: 'functional',
      root: 'data',
      value: { kind: 'arbitrary', value: 'state=open' },
      modifier: null,
    })
    expect(ds.parseVariant('group-hover/item')).toEqual({
      kind: 'compound',
      root: 'group',
      modifier: { kind: 'named', value: 'item' },
      variant: { kind: 'static', root: 'hover' },
    })
    expect(ds.parseVariant('[&>li]')).toEqual({ kind: 'arbitrary', selector: '&>li', relative: false })
    expect(ds.parseVariant('[:checked]')).toEqual({ kind: 'arbitrary', selector: '&:is(:checked)', relative: false })
    expect(ds.parseVariant('@md')).toMatchObject({ kind: 'functional', root: '@', value: { kind: 'named', value: 'md' } })
  })

  it('refuses compounds that make no sense', () => {
    expect(ds.parseVariant('group-md')).toBeNull() // `group` takes selectors, `md` is a media query
    expect(ds.parseVariant('group-before')).toBeNull() // pseudo-elements compound with nothing
    expect(ds.parseVariant('not-md')).not.toBeNull()
  })

  it('returns nothing for strings that are not candidates', () => {
    expect(parse('const')).toEqual([])
    expect(parse('unknown:flex')).toEqual([])
    expect(parse('w-[unbalanced')).toEqual([])
    expect(parse('bg-red-500/50/50')).toEqual([])
  })
})

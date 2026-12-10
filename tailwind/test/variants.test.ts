import { describe, expect, it } from 'vitest'
import { run } from './utils.ts'

describe('variants', () => {
  it('nests pseudo-classes', async () => {
    expect(await run(['focus:flex'])).toBe('.focus\\:flex {\n  &:focus {\n    display: flex;\n  }\n}')
  })

  it('applies hover only where hovering exists', async () => {
    expect(await run(['hover:flex'])).toBe(
      '.hover\\:flex {\n  &:hover {\n    @media (hover: hover) {\n      display: flex;\n    }\n  }\n}',
    )
  })

  it('applies variants innermost first', async () => {
    expect(await run(['md:focus:flex'])).toBe(
      '.md\\:focus\\:flex {\n  @media (width >= 48rem) {\n    &:focus {\n      display: flex;\n    }\n  }\n}',
    )
  })

  it('makes breakpoints from the theme, and arbitrary ones with min/max', async () => {
    expect(await run(['sm:flex'])).toContain('@media (width >= 40rem)')
    expect(await run(['max-lg:flex'])).toContain('@media (width < 64rem)')
    expect(await run(['min-[700px]:flex'])).toContain('@media (width >= 700px)')
    const custom = await run(['tablet:flex'], '@import "tailwindcss/theme.css"; @theme { --breakpoint-tablet: 50rem; }')
    expect(custom).toContain('@media (width >= 50rem)')
  })

  it('makes container queries, optionally named', async () => {
    expect(await run(['@md:flex'])).toContain('@container (width >= 28rem)')
    expect(await run(['@md/sidebar:flex'])).toContain('@container sidebar (width >= 28rem)')
    expect(await run(['@max-sm:flex'])).toContain('@container (width < 24rem)')
    expect(await run(['@container'])).toContain('container-type: inline-size;')
  })

  it('styles by the state of a parent or a sibling', async () => {
    expect(await run(['group-focus:flex'])).toContain(':is(:where(.group):focus &) {')
    expect(await run(['group-focus/item:flex'])).toContain(':is(:where(.group\\/item):focus &) {')
    expect(await run(['peer-checked:flex'])).toContain(':is(:where(.peer):checked ~ &) {')
    expect(await run(['group-[.is-open]:flex'])).toContain(':is(:where(.group):is(.is-open) &) {')
    expect(await run(['in-focus:flex'])).toContain(':where(*:focus) & {')
  })

  it('styles by descendants with has-*', async () => {
    expect(await run(['has-checked:flex'])).toContain('&:has(*:checked) {')
    expect(await run(['has-[>img]:flex'])).toContain('&:has(>img) {')
  })

  it('refuses relative arbitrary variants on their own', async () => {
    expect(await run(['[>img]:flex'])).toBe('')
  })

  it('negates selectors and conditions', async () => {
    expect(await run(['not-first:flex'])).toContain('&:not(*:first-child) {')
    expect(await run(['not-md:flex'])).toContain('@media not (width >= 48rem) {')
    // `hover` is a selector and a media query: not-hover is either one false.
    const out = await run(['not-hover:flex'])
    expect(out).toContain('&:not(*:hover) {')
    expect(out).toContain('@media not (hover: hover) {')
  })

  it('reads data and aria attributes', async () => {
    expect(await run(['data-active:flex'])).toContain('&[data-active] {')
    expect(await run(['data-[state=open]:flex'])).toContain('&[data-state="open"] {')
    expect(await run(['aria-checked:flex'])).toContain('&[aria-checked="true"] {')
    expect(await run(['aria-[sort=ascending]:flex'])).toContain('&[aria-sort="ascending"] {')
  })

  it('tests for feature support', async () => {
    expect(await run(['supports-grid:grid'])).toContain('@supports (grid: var(--tw)) {')
    expect(await run(['supports-[display:grid]:grid'])).toContain('@supports (display:grid) {')
  })

  it('accepts arbitrary selectors and at-rules', async () => {
    expect(await run(['[&>li]:flex'])).toContain('&>li {')
    expect(await run(['[.dark_&]:flex'])).toContain('.dark & {')
    expect(await run(['[@media(scripting:none)]:flex'])).toContain('@media (scripting:none) {')
  })

  it('gives before and after their content', async () => {
    const out = await run(['before:flex'])
    expect(out).toContain('&::before {')
    expect(out).toContain('content: var(--tw-content);')
    expect(out).toContain('@property --tw-content')
  })

  it('follows the OS for dark mode by default', async () => {
    expect(await run(['dark:flex'])).toContain('@media (prefers-color-scheme: dark)')
  })

  describe('order', () => {
    it('puts rules with variants after rules without, in variant order', async () => {
      const out = await run(['md:flex', 'hover:flex', 'flex', 'focus:flex', 'dark:flex'])
      const order = [...out.matchAll(/^\.(\S+) \{/gm)].map((m) => m[1])
      expect(order).toEqual(['flex', 'hover\\:flex', 'focus\\:flex', 'md\\:flex', 'dark\\:flex'])
    })

    it('sorts breakpoints by width, and max-* in reverse', async () => {
      const out = await run(['xl:flex', 'sm:flex', 'lg:flex', 'min-[500px]:flex', 'max-sm:flex', 'max-xl:flex'])
      const order = [...out.matchAll(/^\.(\S+) \{/gm)].map((m) => m[1])
      expect(order).toEqual(['max-xl\\:flex', 'max-sm\\:flex', 'min-\\[500px\\]\\:flex', 'sm\\:flex', 'lg\\:flex', 'xl\\:flex'])
    })

    it('puts stacked variants after each variant alone', async () => {
      const out = await run(['md:hover:flex', 'md:flex', 'hover:flex'])
      const order = [...out.matchAll(/^\.(\S+) \{/gm)].map((m) => m[1])
      expect(order).toEqual(['hover\\:flex', 'md\\:flex', 'md\\:hover\\:flex'])
    })
  })
})

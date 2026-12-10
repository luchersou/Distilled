import { describe, expect, it } from 'vitest'
import { run } from './utils.ts'

describe('utilities', () => {
  it('compiles static utilities', async () => {
    expect(await run(['flex'])).toBe('.flex {\n  display: flex;\n}')
  })

  it('computes spacing from --spacing, for any multiple of 0.25', async () => {
    expect(await run(['p-4'])).toBe('.p-4 {\n  padding: calc(var(--spacing) * 4);\n}')
    expect(await run(['p-13'])).toContain('calc(var(--spacing) * 13)')
    expect(await run(['p-2.5'])).toContain('calc(var(--spacing) * 2.5)')
    expect(await run(['p-2.3'])).toBe('')
    expect(await run(['p-px'])).toContain('padding: 1px;')
  })

  it('lets a theme key win over the computed value', async () => {
    expect(await run(['p-4'], '@import "tailwindcss/theme.css"; @theme { --padding-4: 3px; }')).toContain('padding: var(--padding-4);')
  })

  it('supports negative values as their own roots', async () => {
    expect(await run(['-mt-4'])).toContain('margin-top: calc(var(--spacing) * -4);')
    expect(await run(['-mt-[3px]'])).toContain('margin-top: calc(3px * -1);')
    expect(await run(['-p-4'])).toBe('') // padding has no negative
  })

  it('turns fractions into percentages', async () => {
    expect(await run(['w-1/2'])).toContain('width: calc(1 / 2 * 100%);')
    expect(await run(['w-1/x'])).toBe('')
  })

  it('reads keywords and theme namespaces', async () => {
    expect(await run(['w-full'])).toContain('width: 100%;')
    expect(await run(['max-w-md'])).toContain('max-width: var(--container-md);')
    expect(await run(['rounded-lg'])).toContain('border-radius: var(--radius-lg);')
  })

  it('inlines `@theme inline` values', async () => {
    expect(await run(['rounded'])).toContain('border-radius: 0.25rem;')
  })

  it('mixes colors with an opacity modifier', async () => {
    expect(await run(['bg-red-500'])).toContain('background-color: var(--color-red-500);')
    expect(await run(['bg-red-500/50'])).toContain('background-color: color-mix(in oklab, var(--color-red-500) 50%, transparent);')
    expect(await run(['bg-red-500/[0.25]'])).toContain('color-mix(in oklab, var(--color-red-500) 25%, transparent)')
    expect(await run(['bg-current'])).toContain('background-color: currentcolor;')
    expect(await run(['bg-red-500/33.3'])).toBe('') // not a multiple of 0.25
  })

  it('accepts arbitrary values and variables', async () => {
    expect(await run(['bg-[#bada55]'])).toContain('background-color: #bada55;')
    expect(await run(['bg-(--brand)/50'])).toContain('color-mix(in oklab, var(--brand) 50%, transparent)')
    expect(await run(['w-[calc(100%-2rem)]'])).toContain('width: calc(100% - 2rem);')
  })

  it('compiles arbitrary properties', async () => {
    expect(await run(['[mask-type:alpha]'])).toBe('.\\[mask-type\\:alpha\\] {\n  mask-type: alpha;\n}')
  })

  describe('shared roots', () => {
    it('tells a font size from a text color', async () => {
      expect(await run(['text-blue-600'])).toContain('color: var(--color-blue-600);')
      expect(await run(['text-lg'])).toBe(
        '.text-lg {\n  font-size: var(--text-lg);\n  line-height: var(--tw-leading, var(--text-lg--line-height));\n}',
      )
      expect(await run(['text-[14px]'])).toContain('font-size: 14px;')
      expect(await run(['text-[#f00]'])).toContain('color: #f00;')
    })

    it('reads the line height from the modifier of a font size', async () => {
      const out = await run(['text-lg/7'])
      expect(out).toContain('font-size: var(--text-lg);')
      expect(out).toContain('line-height: calc(var(--spacing) * 7);')
      expect(await run(['text-sm/[1.1]'])).toContain('line-height: 1.1;')
    })

    it('tells a border width from a border color', async () => {
      expect(await run(['border'])).toContain('border-width: 1px;')
      expect(await run(['border-2'])).toContain('border-width: 2px;')
      expect(await run(['border-[3px]'])).toContain('border-width: 3px;')
      expect(await run(['border-[#f00]'])).toContain('border-color: #f00;')
      expect(await run(['border-[length:var(--w)]'])).toContain('border-width: var(--w);')
      expect(await run(['border-(--c)'])).toContain('border-color: var(--c);') // a bare variable is taken as a color
    })

    it('tells a font family from a font weight', async () => {
      expect(await run(['font-mono'])).toContain('font-family: var(--font-mono);')
      expect(await run(['font-bold'])).toContain('font-weight: var(--font-weight-bold);')
      expect(await run(['font-[600]'])).toContain('font-weight: 600;')
    })
  })

  it('makes composable utilities with @property defaults', async () => {
    const out = await run(['translate-x-4', 'translate-y-2'])
    expect(out).toContain('--tw-translate-x: calc(var(--spacing) * 4);')
    expect(out).toContain('--tw-translate-y: calc(var(--spacing) * 2);')
    expect(out.match(/translate: var\(--tw-translate-x\) var\(--tw-translate-y\);/g)).toHaveLength(2)
    // Each @property once, after the utilities.
    expect(out.match(/@property --tw-translate-x/g)).toHaveLength(1)
    expect(out).toMatch(/@property --tw-translate-y \{\n {2}syntax: "\*";\n {2}inherits: false;\n {2}initial-value: 0;\n\}$/)
  })

  it('lets a style come from a variable another utility sets', async () => {
    const out = await run(['border', 'border-dashed'])
    expect(out).toContain('border-style: var(--tw-border-style);')
    expect(out).toContain('--tw-border-style: dashed;')
    expect(out).toContain('initial-value: solid;')
  })

  it('nests selectors for space-*', async () => {
    expect(await run(['space-x-4'])).toContain(':where(& > :not(:last-child)) {')
  })

  it('marks every declaration important with `!`', async () => {
    expect(await run(['p-4!'])).toContain('padding: calc(var(--spacing) * 4) !important;')
  })

  it('ignores what it cannot compile', async () => {
    expect(await run(['bg-nope-500', 'grid-cols-x', 'z-[#f00]', 'shadow-xxl'])).toBe('')
  })
})

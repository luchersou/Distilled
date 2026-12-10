import { describe, expect, it } from 'vitest'
import { compile } from '../src/index.ts'
import { run, THEME } from './utils.ts'

/** The `:root, :host` block of a build: the theme variables that were printed. */
function themeVariables(output: string): string[] {
  const block = /:root, :host \{\n([^}]*)\}/.exec(output)?.[1] ?? ''
  return [...block.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]!)
}

describe('compile', () => {
  it('puts theme, preflight and utilities in their layers', async () => {
    const out = (await compile('@import "tailwindcss";')).build(['flex'])
    expect(out.startsWith('@layer theme, base, components, utilities;\n@layer theme {\n  :root, :host {')).toBe(true)
    expect(out).toContain('@layer base {\n  *, ::after, ::before, ::backdrop, ::file-selector-button {')
    expect(out).toContain('@layer utilities {\n  .flex {\n    display: flex;\n  }\n}')
  })

  it('leaves the rest of the CSS alone', async () => {
    const out = (await compile('.card { color: red; }\n@tailwind utilities;')).build([])
    expect(out).toBe('.card {\n  color: red;\n}\n')
  })

  describe('theme variables', () => {
    it('prints only the variables something uses, transitively', async () => {
      const out = (await compile('@import "tailwindcss";')).build(['bg-red-500', 'p-4'])
      expect(themeVariables(out)).toEqual([
        '--font-sans', // used by --default-font-family, used by the preflight
        '--font-mono',
        '--color-red-500',
        '--spacing',
        '--default-font-family',
        '--default-mono-font-family',
      ])
    })

    it('prints @theme static variables no matter what', async () => {
      const out = (await compile('@theme static { --color-brand: #f00; } @tailwind utilities;')).build([])
      expect(themeVariables(out)).toEqual(['--color-brand'])
    })

    it('never prints @theme reference variables, but utilities can use them', async () => {
      const compiler = await compile('@theme reference { --color-brand: #f00; } @tailwind utilities;')
      const out = compiler.build(['bg-brand'])
      expect(out).not.toContain(':root')
      expect(out).toContain('background-color: var(--color-brand, #f00);')
    })

    it('lets your theme override and clear the default one', async () => {
      const css = `${THEME} @theme { --color-*: initial; --color-brand: #f00; --spacing-4: 5px; }`
      expect(await run(['bg-red-500'], css)).toBe('')
      expect(await run(['bg-brand'], css)).toContain('var(--color-brand)')
      expect(await run(['p-4'], css)).toContain('var(--spacing-4)')
    })

    it('makes utilities from new namespace keys', async () => {
      const css = `${THEME} @theme { --radius-blob: 30% 70%; --breakpoint-3xl: 120rem; }`
      expect(await run(['rounded-blob'], css)).toContain('border-radius: var(--radius-blob);')
      expect(await run(['3xl:flex'], css)).toContain('@media (width >= 120rem)')
    })

    it('rejects anything but custom properties in @theme', async () => {
      await expect(compile('@theme { color: red; }')).rejects.toThrow('custom properties')
    })
  })

  describe('@utility', () => {
    it('defines static utilities', async () => {
      const css = `${THEME} @utility content-auto { content-visibility: auto; }`
      expect(await run(['content-auto', 'hover:content-auto'], css)).toContain('.content-auto {\n  content-visibility: auto;\n}')
    })

    it('defines functional utilities with --value()', async () => {
      const css = `${THEME}
        @theme { --tab-size-github: 8; }
        @utility tab-* { tab-size: --value(--tab-size-*, integer, [integer], 'auto'); }`
      expect(await run(['tab-github'], css)).toContain('tab-size: var(--tab-size-github);')
      expect(await run(['tab-4'], css)).toContain('tab-size: 4;')
      expect(await run(['tab-[12]'], css)).toContain('tab-size: 12;')
      expect(await run(['tab-auto'], css)).toContain('tab-size: auto;')
      expect(await run(['tab-1.5', 'tab-[1rem]', 'tab-none'], css)).toBe('')
    })

    it('reads modifiers with --modifier(), and drops declarations whose value is missing', async () => {
      const css = `${THEME}
        @utility line-clamp-* {
          -webkit-line-clamp: --value(integer);
          line-height: --modifier(number);
        }`
      expect(await run(['line-clamp-3'], css)).toBe('.line-clamp-3 {\n  -webkit-line-clamp: 3;\n}')
      expect(await run(['line-clamp-3/2'], css)).toContain('line-height: 2;')
    })

    it('can use --spacing() and @apply inside', async () => {
      const css = `${THEME} @utility btn-* { padding: --spacing(--value(integer)); @apply rounded-lg; }`
      const out = await run(['btn-3'], css)
      expect(out).toContain('padding: calc(var(--spacing) * 3);')
      expect(out).toContain('border-radius: var(--radius-lg);')
    })
  })

  describe('@custom-variant', () => {
    it('defines a variant from a selector', async () => {
      const css = `${THEME} @custom-variant dark (&:where(.dark, .dark *));`
      expect(await run(['dark:flex'], css)).toBe('.dark\\:flex {\n  &:where(.dark, .dark *) {\n    display: flex;\n  }\n}')
    })

    it('defines a variant from a body with @slot', async () => {
      const css = `${THEME} @custom-variant pointer-fine { @media (pointer: fine) { &:hover { @slot; } } }`
      expect(await run(['pointer-fine:flex'], css)).toContain('@media (pointer: fine) {\n    &:hover {\n      display: flex;')
    })

    it('makes custom variants composable', async () => {
      const css = `${THEME} @custom-variant hocus (&:hover, &:focus);`
      const out = await run(['group-hocus:flex'], css)
      expect(out).toContain(':is(:where(.group):hover &) {')
      expect(out).toContain(':is(:where(.group):focus &) {')
    })
  })

  describe('@apply and @variant', () => {
    it('inlines utilities, sorted, with their variants', async () => {
      const out = (await compile(`${THEME} .btn { @apply hover:bg-red-500 py-2 px-4; }`)).build([])
      expect(out).toContain(
        '.btn {\n  padding-inline: calc(var(--spacing) * 4);\n  padding-block: calc(var(--spacing) * 2);\n  &:hover {\n    @media (hover: hover) {\n      background-color: var(--color-red-500);',
      )
    })

    it('fails on unknown classes', async () => {
      await expect(compile(`${THEME} .btn { @apply px-4 nope; }`)).rejects.toThrow('Cannot apply unknown utility class `nope`')
    })

    it('wraps CSS in a variant with @variant', async () => {
      const out = (await compile(`${THEME} .card { @variant md { @variant hover { color: red; } } }`)).build([])
      expect(out).toContain('.card {\n  & {\n    @media (width >= 48rem) {\n      & {\n        &:hover {')
    })
  })

  describe('@source', () => {
    it('collects paths to scan, relative to the stylesheet', async () => {
      const compiler = await compile('@source "../app"; @source not "../app/legacy"; @tailwind utilities;', { base: '/repo/styles' })
      expect(compiler.sources).toEqual([
        { base: '/repo/styles', pattern: '../app', negated: false },
        { base: '/repo/styles', pattern: '../app/legacy', negated: true },
      ])
    })

    it('safelists classes with inline(), expanding braces', async () => {
      const compiler = await compile(`${THEME} @source inline("{hover:,}bg-red-{100..300..100}"); @tailwind utilities;`)
      const out = compiler.build([])
      for (const shade of [100, 200, 300]) {
        expect(out).toContain(`.bg-red-${shade} {`)
        expect(out).toContain(`.hover\\:bg-red-${shade} {`)
      }
    })

    it('blocks classes with not inline()', async () => {
      const compiler = await compile(`${THEME} @source not inline("container flex"); @tailwind utilities;`)
      expect(compiler.build(['flex', 'block'])).not.toContain('.flex')
    })
  })

  describe('imports', () => {
    it('loads other stylesheets through loadStylesheet', async () => {
      const files: Record<string, string> = { './buttons.css': '.btn { @apply px-4; }' }
      const compiler = await compile('@import "tailwindcss/theme.css"; @import "./buttons.css" layer(components);', {
        loadStylesheet: async (id, base) => ({ content: files[id]!, base }),
      })
      expect(compiler.build([])).toContain('@layer components {\n  .btn {\n    padding-inline: calc(var(--spacing) * 4);')
    })

    it('fails on stylesheets it cannot find', async () => {
      await expect(compile('@import "./missing.css";')).rejects.toThrow('Could not resolve')
    })
  })

  describe('order', () => {
    it('sorts by property, so the order in your HTML does not matter', async () => {
      for (const input of [['mt-2', 'm-4'], ['m-4', 'mt-2']]) {
        const out = await run(input)
        expect(out.indexOf('.m-4')).toBeLessThan(out.indexOf('.mt-2'))
      }
    })

    it('puts utilities with more declarations first among equals', async () => {
      const out = await run(['px-4', 'p-4', 'py-4'])
      expect([...out.matchAll(/^\.(\S+) \{/gm)].map((m) => m[1])).toEqual(['p-4', 'px-4', 'py-4'])
    })
  })

  describe('builds', () => {
    it('accumulates candidates, and returns the same output when nothing is new', async () => {
      const compiler = await compile(`${THEME} @tailwind utilities;`)
      const first = compiler.build(['flex'])
      const second = compiler.build(['p-4'])
      expect(second).toContain('.flex')
      expect(second).toContain('.p-4')
      expect(compiler.build(['flex', 'p-4'])).toBe(second)
      expect(first).not.toBe(second)
    })

    it('keeps a candidate that fails to compile out of the output, without errors', async () => {
      const compiler = await compile(`${THEME} @tailwind utilities;`)
      expect(compiler.build(['const', 'return', '=>', 'bg-red-500'])).toContain('.bg-red-500')
    })
  })

  it('sorts classes for tools, unknown ones first', async () => {
    const { designSystem } = await compile(THEME)
    const order = designSystem.getClassOrder(['p-4', 'hello', 'flex', 'md:flex'])
    expect(order.map(([c, o]) => [c, o === null ? null : Number(o)])).toEqual([
      ['p-4', 1],
      ['hello', null],
      ['flex', 0],
      ['md:flex', 2],
    ])
  })
})

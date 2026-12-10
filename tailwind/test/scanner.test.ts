import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { expandBraces, extractCandidates, globToRegExp, scanFiles } from '../src/scanner.ts'

describe('extractCandidates', () => {
  it('finds classes in HTML', () => {
    const found = extractCandidates('<div class="flex p-4 hover:bg-red-500/50">Hello</div>')
    expect(found).toEqual(expect.arrayContaining(['flex', 'p-4', 'hover:bg-red-500/50']))
  })

  it('finds classes in JavaScript strings and calls', () => {
    const found = extractCandidates("const cls = clsx('px-2', active && 'md:text-lg', `w-1/2`)")
    expect(found).toEqual(expect.arrayContaining(['px-2', 'md:text-lg', 'w-1/2']))
  })

  it('keeps arbitrary values whole, quotes and all', () => {
    const found = extractCandidates(`<p class="data-[state=open]:block [&>li]:mt-2 content-['hi'] grid-cols-[1fr_2fr]">`)
    expect(found).toEqual(expect.arrayContaining(['data-[state=open]:block', '[&>li]:mt-2', "content-['hi']", 'grid-cols-[1fr_2fr]']))
  })

  it('cannot see classes built at runtime', () => {
    const found = extractCandidates('const cls = `bg-${color}-500`')
    expect(found).not.toContain('bg-red-500')
  })
})

describe('expandBraces', () => {
  it('expands alternatives and ranges, nested', () => {
    expect(expandBraces('{hover:,}flex')).toEqual(['hover:flex', 'flex'])
    expect(expandBraces('p-{1..3}')).toEqual(['p-1', 'p-2', 'p-3'])
    expect(expandBraces('bg-red-{50,{100..300..100}}')).toEqual(['bg-red-50', 'bg-red-100', 'bg-red-200', 'bg-red-300'])
    expect(expandBraces('{a,b}-{1,2}')).toEqual(['a-1', 'a-2', 'b-1', 'b-2'])
  })
})

describe('globToRegExp', () => {
  it('matches like a glob', () => {
    expect(globToRegExp('src/**/*.{html,tsx}').test('src/app/page.tsx')).toBe(true)
    expect(globToRegExp('src/**/*.{html,tsx}').test('src/page.html')).toBe(true)
    expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false)
    expect(globToRegExp('./legacy').test('legacy/old.html')).toBe(true) // a directory means everything in it
  })
})

describe('scanFiles', () => {
  const root = mkdtempSync(join(tmpdir(), 'tw-scan-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src', 'legacy'), { recursive: true })
  mkdirSync(join(root, 'node_modules', 'lib'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.html'), '<div class="flex p-4"></div>')
  writeFileSync(join(root, 'src', 'legacy', 'old.html'), '<div class="float-left"></div>')
  writeFileSync(join(root, 'node_modules', 'lib', 'index.js'), "'underline'")
  writeFileSync(join(root, 'src', 'styles.css'), '.x { @apply italic; }')

  it('scans every file but dependencies and stylesheets by default', () => {
    const found = scanFiles([], root)
    expect(found).toEqual(expect.arrayContaining(['flex', 'p-4', 'float-left']))
    expect(found).not.toContain('underline')
    expect(found).not.toContain('italic')
  })

  it('follows @source entries, negated ones included', () => {
    const found = scanFiles(
      [
        { base: root, pattern: 'src', negated: false },
        { base: root, pattern: 'src/legacy', negated: true },
      ],
      root,
    )
    expect(found).toContain('flex')
    expect(found).not.toContain('float-left')
  })
})

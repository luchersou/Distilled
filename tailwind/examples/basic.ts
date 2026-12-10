/**
 * A small project, from source files to a stylesheet: run with `npm run example`.
 *
 * A stylesheet configures everything (theme, a custom utility, class-based
 * dark mode, a safelist). The scanner reads an HTML page and a component
 * as plain text, the compiler turns what it found into CSS, and then a
 * file changes and the build runs again.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, scanFiles } from '../src/index.ts'

const project = mkdtempSync(join(tmpdir(), 'tailwind-example-'))
const write = (path: string, content: string) => {
  mkdirSync(join(project, path, '..'), { recursive: true })
  writeFileSync(join(project, path), content)
}

write(
  'src/index.html',
  `<main class="mx-auto max-w-md p-6 md:p-10">
  <h1 class="text-2xl font-bold tracking-tight text-gray-900 dark:text-white">Orders</h1>
  <ul class="mt-4 space-y-2">
    <li class="group flex items-center justify-between rounded-lg border p-3 hover:bg-gray-50">
      <span class="truncate group-hover:underline">#1042</span>
      <span class="badge-paid">paid</span>
    </li>
  </ul>
</main>`,
)
write(
  'src/Button.tsx',
  `export function Button({ tone }: { tone: 'red' | 'blue' }) {
  // Built at runtime: the scanner only ever sees the pieces.
  const dynamic = \`bg-\${tone}-600\`
  return <button className={clsx('px-4 py-2 text-white bg-blue-600/90', 'disabled:opacity-50', dynamic)} />
}`,
)

const css = `
@import "tailwindcss";
@source inline("bg-{red,blue}-600"); /* the fix for the dynamic class: a safelist */

@custom-variant dark (&:where(.dark, .dark *));

@theme {
  --color-paid: oklch(72.3% 0.219 149.579);
}

@utility badge-* {
  padding-inline: --spacing(2);
  border-radius: var(--radius-sm);
  background-color: --value(--color-*);
}
`

const compiler = await compile(css, { base: project })

// ── 1. Scan ──────────────────────────────────────────────────────────
let candidates = scanFiles(compiler.sources, project)
console.log(`--- 1. the scanner found ${candidates.length} tokens; some are classes ---`)
console.log(`  ${candidates.slice(0, 18).join('  ')} ...`)

// ── 2. Build ─────────────────────────────────────────────────────────
let output = compiler.build(candidates)
const utilities = (css: string) => css.slice(css.indexOf('@layer utilities'), css.indexOf('@property') === -1 ? undefined : css.indexOf('@property'))
const classes = (css: string) => [...utilities(css).matchAll(/^ {2}\.(\S+) \{/gm)].map((m) => m[1]!.replaceAll('\\', ''))

console.log('\n--- 2. the classes that became CSS, in output order (by variant, then property) ---')
console.log(`  ${classes(output).join('  ')}`)
const ignored = candidates.filter((c) => !classes(output).includes(c))
console.log(`  ignored: ${ignored.length} tokens (${ignored.slice(0, 8).join(', ')}, ...)`)

console.log('\n--- 3. a few rules ---')
for (const name of ['badge-paid', 'bg-blue-600/90', 'md:p-10', 'dark:text-white', 'group-hover:underline']) {
  const escaped = name.replace(/[:/.[\]]/g, (c) => `\\${c}`)
  const start = output.indexOf(`  .${escaped} {`)
  const end = output.indexOf('\n  }\n', start) + 4
  console.log(output.slice(start, end).replace(/^ {2}/gm, '  '))
}

// ── 4. Only used theme variables are printed ─────────────────────────
const rootBlock = /:root, :host \{\n([^}]*)\}/.exec(output)![1]!
const printed = [...rootBlock.matchAll(/^\s*(--[\w-]+):/gm)].map((m) => m[1]!)
const defined = [...compiler.designSystem.theme.values.keys()]
console.log(`\n--- 4. the theme defines ${defined.length} variables; ${printed.length} are printed ---`)
console.log(`  ${printed.join(', ')}`)

// ── 5. A file changes: the next build adds to the last ────────────────
write('src/Footer.tsx', `export const Footer = () => <footer className="mt-8 text-sm text-gray-500 sm:text-center" />`)
const before = classes(output)
candidates = scanFiles(compiler.sources, project)
output = compiler.build(candidates)
console.log('\n--- 5. Footer.tsx was added; the new build has ---')
console.log(`  ${classes(output).filter((c) => !before.includes(c)).join('  ')}`)
console.log(`  a build with nothing new returns the same string: ${compiler.build(candidates) === output}`)
console.log(`\n  ${output.split('\n').length} lines of CSS in all (theme, preflight, utilities)`)

rmSync(project, { recursive: true, force: true })

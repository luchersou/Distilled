# Tailwind CSS — conceptual model

A small, readable reimplementation of the core ideas behind
[**Tailwind CSS v4**](https://github.com/tailwindlabs/tailwindcss), the
utility-first CSS framework, in TypeScript. It is meant to be studied, not
used in production: about 2,400 lines of code (about 3,100 with comments)
that show how the real compiler works. It covers the scanner, the
candidate parser, the theme, the utility and variant registries, sorting,
and the CSS directives that configure everything: `@theme`, `@utility`,
`@custom-variant`, `@apply`, `@variant` and `@source`. Names, data
structures and output follow Tailwind 4, so the original's source reads as
a familiar place afterwards.

Original project: **https://github.com/tailwindlabs/tailwindcss**

## Architecture in one picture

```
 your files ──► scanner: every token that could be a class ──► "flex" "md:hover:bg-red-500/50" "const" ...
                                                                   │
 your CSS ──► parse ──► @import "tailwindcss" (theme, preflight, @tailwind utilities)
                        @theme { --color-*: ... }  ──► Theme (namespaces, options)
                        @utility, @custom-variant  ──► extend the registries
                                                                   │
                       ┌───────────────────── DesignSystem ────────┴──────────────────┐
 "md:hover:bg-red-500/50"                                                               │
   parseCandidate ──► variants [hover, md] · root "bg" (found from the right) · value "red-500" · modifier "50"
   utilities.get("bg") ──► theme: --color-red-500 ──► color-mix(in oklab, var(--color-red-500) 50%, transparent)
   wrap in .md\:hover\:bg-red-500\/50 ──► apply hover (&:hover + @media (hover: hover)) ──► then md (@media)
                       └──────────────────────────────────────────────────────────────┘
                                                                   │
   sort: variant bits ─► property order ─► declaration count ─► name
   print: only the theme variables something uses, @property rules at the end
```

| Concept | Where |
| --- | --- |
| The CSS tree, walking and printing | [src/ast.ts](src/ast.ts) |
| Parsing CSS | [src/css-parser.ts](src/css-parser.ts) |
| The theme: namespaces, `inline`/`reference`/`default`/`static`, nested keys | [src/theme.ts](src/theme.ts) |
| `--spacing()`, `--theme()` and `--alpha()` | [src/css-functions.ts](src/css-functions.ts) |
| Parsing class names and variants | [src/candidate.ts](src/candidate.ts) |
| The utility registry, and the helpers for spacing, colors and values | [src/utilities.ts](src/utilities.ts) |
| ~90 built-in utilities | [src/core-utilities.ts](src/core-utilities.ts) |
| Variants: pseudo-classes, breakpoints, container queries, compounds | [src/variants.ts](src/variants.ts) |
| Compiling candidates, applying variants, sorting | [src/compile.ts](src/compile.ts) |
| The order of properties | [src/property-order.ts](src/property-order.ts) |
| The design system and its caches | [src/design-system.ts](src/design-system.ts) |
| `@utility` with `--value()` and `--modifier()` | [src/css-utility.ts](src/css-utility.ts) |
| `@apply` | [src/apply.ts](src/apply.ts) |
| The scanner, globs and `@source inline()` brace expansion | [src/scanner.ts](src/scanner.ts) |
| The default theme and the preflight (subsets) | [src/stylesheets.ts](src/stylesheets.ts) |
| `compile()`: reading the CSS, and incremental builds | [src/index.ts](src/index.ts) |

## Getting started

Requires **Node.js 22.18+**, so that `.ts` files run directly. There are no
runtime dependencies and nothing to install besides the dev tools.

```bash
npm install
npm test          # candidates, utilities, variants, the directives, the scanner
npm run typecheck # tsc --noEmit
npm run example   # a small project: scan, build, a file changes, build again
```

## API

```ts
import { compile, scanFiles } from './src/index.ts'

const compiler = await compile(
  `
  @import "tailwindcss";
  @theme { --color-brand: oklch(62.3% 0.214 259.815); }
  @custom-variant dark (&:where(.dark, .dark *));
  @utility tab-* { tab-size: --value(integer); }
  @source "../app";
  `,
  { base: '/repo/styles' }, // where relative @source and @import paths start
)

const candidates = scanFiles(compiler.sources, '/repo') // every token in /repo/app
const css = compiler.build(candidates) // the whole stylesheet
compiler.build(['p-4']) // adds to the previous candidates; nothing new returns the same string
```

`compile(css, options)` options: `base`, and `loadStylesheet(id, base)` for
`@import`s other than `tailwindcss` (it returns `{ content, base }`).

`compiler.designSystem` is what the editor tools use:
`parseCandidate(raw)`, `parseVariant(raw)`, `compileAstNodes(candidate)`,
`getClassOrder(classes)` (what the Prettier plugin sorts by), and the
`theme`, `utilities` and `variants` registries.

Other exports: `extractCandidates(text)`, `expandBraces(pattern)`, `parse`
and `toCss`.

### What you can write

```css
@theme { --color-mint: #3eb489; --breakpoint-3xl: 120rem; }   /* bg-mint, text-mint/50, 3xl:flex */
@theme { --color-*: initial; }                                 /* drop the default colors */
@theme static { --color-brand: #f00; }                         /* always printed, used or not */
@theme inline { --font-body: Inter, sans-serif; }              /* utilities use the value, not var() */
@theme reference { ... }                                       /* usable, never printed */

@utility content-auto { content-visibility: auto; }
@utility tab-* { tab-size: --value(--tab-size-*, integer, [integer], 'auto'); }
@utility line-clamp-* { -webkit-line-clamp: --value(integer); line-height: --modifier(number); }

@custom-variant dark (&:where(.dark, .dark *));
@custom-variant pointer-fine { @media (pointer: fine) { @slot; } }

.btn { @apply px-4 py-2 hover:bg-blue-600; }
.card { @variant md { padding: 2rem; } }

@source "../components";             /* scan these */
@source not "../components/legacy";  /* but not these */
@source inline("{hover:,}bg-red-{100..900..100}");  /* always generate these */
@source not inline("container");     /* never generate these */
```

### Behaviors that match Tailwind

- **There is no list of classes.** There are roots (`bg`, `p`,
  `grid-cols`, `-mt`) and a parser. `bg-red-500` is tried as every split
  into a registered root and a value, from the right. `p-13` and `p-2.5`
  work because a bare number is a multiple of `--spacing`, not a key in a
  table. A theme key wins over a computed value.
- **One root, several utilities.** `text-lg` (a size, with its line height
  from `--text-lg--line-height`) and `text-red-500` (a color) are two
  utilities named `text`. `border-[3px]` is a width and `border-[#f00]` a
  color, told apart by the type inferred from the value, or by a hint:
  `border-[length:var(--w)]`.
- **Colors take an opacity** (`/50`, `/[0.37]`, `/(--alpha)`), compiled to
  `color-mix(in oklab, ...)`.
- **Composable utilities.** `translate-x-4` and `translate-y-2` each set a
  `--tw-*` variable and the same `translate` declaration; `@property` gives
  the variables their defaults, so either works alone.
- **Variants wrap, innermost first.** `md:hover:x` is a media query around
  `&:hover`. `hover` only applies where `(hover: hover)` matches. Compound
  variants (`group-*`, `peer-*`, `not-*`, `has-*`, `in-*`) apply the inner
  variant to a placeholder, then rewrite what it produced. `not-hover`
  negates both the selector and the media query (De Morgan). A compound
  that makes no sense (`group-md`, `group-before`) is not a variant.
- **The output order is the cascade order,** independent of your HTML.
  Every variant in use gets a bit; a rule's key is the OR of its variants'
  bits, so stacked variants come after each of their parts. Breakpoints
  share a position and sort by width (`max-*` in reverse). Within the same
  variants, rules sort by their first property (`margin` before
  `margin-top`, so `m-4 mt-2` works in any order), then by count.
- **Only used theme variables are printed,** following `var()` references
  transitively (`--default-font-family` keeps `--font-sans`). A theme with
  every color costs nothing until a class uses one.
- **Everything is CSS.** `@import "tailwindcss"` is three stylesheets in
  three layers: the theme (an `@theme` block), the preflight, and
  `@tailwind utilities`. There is no JavaScript configuration.
- **Builds are incremental.** Parsing and compiling are memoized per class
  name, candidates accumulate across builds, and a build with nothing new
  returns the previous string.
- **The output is nested CSS,** as the compiler in the core produces it.

## What this model leaves out

This model covers only the core of Tailwind. It does not include:

- the Rust scanner (Oxide): its per-language extractors, parallel file
  walking, `.gitignore` handling and automatic source detection. Here the
  scanner splits text on characters a class cannot contain
- Lightning CSS, which the PostCSS, Vite and CLI integrations run after the
  compiler to flatten nesting, add vendor prefixes and minify. The
  integrations themselves too
- most of the catalog: about 90 of several hundred utilities, and the
  common variants. Gradients, transforms beyond translate, filters, masks,
  animations, `@keyframes` in `@theme`, the `container` utility, `divide-*`,
  `ring-*` and the shadow color/opacity composition are not here
- the default theme in full (4 of 22 color palettes, fewer sizes) and the
  full preflight. The values are copied from Tailwind CSS (© Tailwind Labs,
  Inc., MIT License)
- plugins and JavaScript configs (`@plugin`, `@config`, `matchUtilities`),
  prefixes, `@import ... important`, `theme(...)` in v3 syntax, source
  maps, IntelliSense (class lists, completions), canonicalization of class
  names, `@reference`, `@media` conditions on `@import`, and polyfills for
  older browsers (`@supports` fallbacks for `color-mix` and `@property`)
- `--value()` ratios and `--default()`, and nested theme keys in
  `--value()`

## Tests

| File | What it proves |
| --- | --- |
| [test/candidate.test.ts](test/candidate.test.ts) | Roots found from the right, several candidates for one string, modifiers and fractions, arbitrary values (underscores, type hints), `(--var)` shorthand, arbitrary properties, important, variant order and kinds, compounds refused, junk ignored |
| [test/utilities.test.ts](test/utilities.test.ts) | Spacing multiples, theme keys over computed values, negatives, fractions, keywords, `@theme inline`, colors with opacity, arbitrary values, shared roots (`text`, `border`, `font`), line height from a modifier, composable utilities and `@property`, important |
| [test/variants.test.ts](test/variants.test.ts) | Pseudo-classes, hover's media query, innermost-first nesting, breakpoints (theme, `min-[...]`, `max-*`), container queries, group/peer (named, arbitrary), `in`, `has`, `not` (selectors, media queries, De Morgan), data/aria/supports, arbitrary variants, `before`'s content, the order of variants and breakpoints |
| [test/compile.test.ts](test/compile.test.ts) | Layers, untouched CSS, used theme variables (transitive, static, reference), overriding and clearing the theme, `@utility` (static, `--value()` forms, `--modifier()`, `@apply` inside), `@custom-variant` (shorthand, body, compounds), `@apply` and its errors, `@variant`, `@source` paths and `inline()`, `@import` through a loader, sorting by property, incremental builds, `getClassOrder` |
| [test/scanner.test.ts](test/scanner.test.ts) | Candidates from HTML and JavaScript, arbitrary values kept whole, dynamic classes not seen, brace expansion, globs, scanning a directory with `@source` and exclusions |
| [test/css.test.ts](test/css.test.ts) | Parsing and printing nested CSS, strings and `url()` with `;`, license comments, theme resolution and nested keys, the CSS functions |

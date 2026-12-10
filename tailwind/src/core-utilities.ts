/**
 * The built-in utilities: a representative subset of Tailwind's catalog.
 *
 * Tailwind has several hundred utilities. These ~90 cover every pattern
 * the rest are built from: static utilities, the spacing scale, negative
 * values, fractions, colors with opacity, theme values with nested details
 * (font size and its line height), defaults (`border`, `rounded`), shared
 * roots (`text`, `border`, `font`), nested selectors (`space-x`), and
 * *composable* utilities: `translate-x-4` and `translate-y-2` on one element
 * each set their own `--tw-*` variable, and one `translate` declaration
 * combines them, with `@property` giving each variable its default.
 */
import { styleRule, type AstNode } from './ast.ts'
import type { ThemeKey } from './theme.ts'
import type { UtilityHelpers } from './utilities.ts'
import { inferDataType, isPositiveInteger, isValidSpacingMultiplier } from './utils/infer-data-type.ts'

export function registerCoreUtilities(h: UtilityHelpers): void {
  const { theme, utilities, staticUtility, functionalUtility, spacingUtility, colorUtility, property, atRoot, decl } = h
  const statics = (entries: Record<string, Array<[string, string]>>) => {
    for (const [name, declarations] of Object.entries(entries)) staticUtility(name, declarations)
  }

  // ── Layout ───────────────────────────────────────────────────────────
  for (const display of ['block', 'inline-block', 'inline', 'flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'table']) {
    staticUtility(display, [['display', display]])
  }
  staticUtility('hidden', [['display', 'none']])
  for (const position of ['static', 'fixed', 'absolute', 'relative', 'sticky']) staticUtility(position, [['position', position]])
  statics({
    visible: [['visibility', 'visible']],
    invisible: [['visibility', 'hidden']],
    'overflow-hidden': [['overflow', 'hidden']],
    'overflow-auto': [['overflow', 'auto']],
    'overflow-scroll': [['overflow', 'scroll']],
    'overflow-visible': [['overflow', 'visible']],
    'overflow-x-auto': [['overflow-x', 'auto']],
    'overflow-y-auto': [['overflow-y', 'auto']],
    '@container': [['container-type', 'inline-size']],
    'sr-only': [
      ['position', 'absolute'],
      ['width', '1px'],
      ['height', '1px'],
      ['padding', '0'],
      ['margin', '-1px'],
      ['overflow', 'hidden'],
      ['clip-path', 'inset(50%)'],
      ['white-space', 'nowrap'],
      ['border-width', '0'],
    ],
  })
  const insets: Array<[string, string]> = [
    ['inset', 'inset'], ['inset-x', 'inset-inline'], ['inset-y', 'inset-block'],
    ['top', 'top'], ['right', 'right'], ['bottom', 'bottom'], ['left', 'left'],
  ]
  for (const [root, prop] of insets) {
    spacingUtility(root, ['--inset', '--spacing'], (value) => [decl(prop, value)], {
      supportsNegative: true,
      supportsFractions: true,
      staticValues: { auto: 'auto', full: '100%' },
    })
  }
  functionalUtility('z', {
    themeKeys: ['--z-index'],
    supportsNegative: true,
    handleBareValue: ({ value }) => (isPositiveInteger(value) ? value : null),
    staticValues: { auto: 'auto' },
    types: ['integer', 'number'],
    handle: (value) => [decl('z-index', value)],
  })

  // ── Flexbox and grid ─────────────────────────────────────────────────
  statics({
    'flex-row': [['flex-direction', 'row']],
    'flex-row-reverse': [['flex-direction', 'row-reverse']],
    'flex-col': [['flex-direction', 'column']],
    'flex-col-reverse': [['flex-direction', 'column-reverse']],
    'flex-wrap': [['flex-wrap', 'wrap']],
    'flex-nowrap': [['flex-wrap', 'nowrap']],
    'col-span-full': [['grid-column', '1 / -1']],
  })
  const number = ({ value }: { value: string }) => (/^\d+(\.\d+)?$/.test(value) ? value : null)
  functionalUtility('flex', {
    themeKeys: ['--flex'],
    supportsFractions: true,
    handleBareValue: number,
    staticValues: { auto: '1 1 auto', initial: '0 1 auto', none: 'none' },
    handle: (value) => [decl('flex', value)],
  })
  functionalUtility('grow', { defaultValue: '1', handleBareValue: number, handle: (value) => [decl('flex-grow', value)] })
  functionalUtility('shrink', { defaultValue: '1', handleBareValue: number, handle: (value) => [decl('flex-shrink', value)] })
  spacingUtility('basis', ['--flex-basis', '--spacing', '--container'], (value) => [decl('flex-basis', value)], {
    supportsFractions: true,
    staticValues: { auto: 'auto', full: '100%' },
  })
  functionalUtility('grid-cols', {
    themeKeys: ['--grid-template-columns'],
    handleBareValue: ({ value }) => (isPositiveInteger(value) ? `repeat(${value}, minmax(0, 1fr))` : null),
    staticValues: { none: 'none', subgrid: 'subgrid' },
    handle: (value) => [decl('grid-template-columns', value)],
  })
  functionalUtility('col-span', {
    handleBareValue: ({ value }) => (isPositiveInteger(value) ? `span ${value} / span ${value}` : null),
    handle: (value) => [decl('grid-column', value)],
  })
  for (const [root, prop] of [['gap', 'gap'], ['gap-x', 'column-gap'], ['gap-y', 'row-gap']] as const) {
    spacingUtility(root, ['--gap', '--spacing'], (value) => [decl(prop, value)])
  }
  for (const [name, value] of Object.entries({ start: 'flex-start', end: 'flex-end', center: 'center', baseline: 'baseline', stretch: 'stretch' })) {
    staticUtility(`items-${name}`, [['align-items', value]])
  }
  for (const [name, value] of Object.entries({ start: 'flex-start', end: 'flex-end', center: 'center', between: 'space-between', around: 'space-around', evenly: 'space-evenly' })) {
    staticUtility(`justify-${name}`, [['justify-content', value]])
  }

  // ── Spacing ──────────────────────────────────────────────────────────
  const sides: Array<[string, string[]]> = [
    ['', ['']], ['x', ['-inline']], ['y', ['-block']],
    ['t', ['-top']], ['r', ['-right']], ['b', ['-bottom']], ['l', ['-left']],
  ]
  for (const [side, suffixes] of sides) {
    spacingUtility(`p${side}`, ['--padding', '--spacing'], (value) => suffixes.map((s) => decl(`padding${s}`, value)))
    spacingUtility(`m${side}`, ['--margin', '--spacing'], (value) => suffixes.map((s) => decl(`margin${s}`, value)), {
      supportsNegative: true,
      staticValues: { auto: 'auto' },
    })
  }
  // Space between children: a nested rule, aimed at every child but the last.
  for (const axis of ['x', 'y'] as const) {
    const [start, end] = axis === 'x' ? ['margin-inline-start', 'margin-inline-end'] : ['margin-block-start', 'margin-block-end']
    const reverse = `--tw-space-${axis}-reverse`
    spacingUtility(`space-${axis}`, ['--space', '--spacing'], (value) => [
      atRoot([property(reverse, '0')]),
      styleRule(':where(& > :not(:last-child))', [
        decl(reverse, '0'),
        decl(start, `calc(${value} * var(${reverse}))`),
        decl(end, `calc(${value} * calc(1 - var(${reverse})))`),
      ]),
    ], { supportsNegative: true })
  }

  // ── Sizing ───────────────────────────────────────────────────────────
  const sizes = { auto: 'auto', full: '100%', min: 'min-content', max: 'max-content', fit: 'fit-content' }
  const sizing: Array<[string, string[], ThemeKey[], Record<string, string>]> = [
    ['w', ['width'], ['--width', '--spacing', '--container'], { ...sizes, screen: '100vw', dvw: '100dvw' }],
    ['h', ['height'], ['--height', '--spacing'], { ...sizes, screen: '100vh', dvh: '100dvh' }],
    ['size', ['width', 'height'], ['--size', '--spacing'], sizes],
    ['min-w', ['min-width'], ['--min-width', '--spacing', '--container'], sizes],
    ['max-w', ['max-width'], ['--max-width', '--spacing', '--container'], { ...sizes, none: 'none', screen: '100vw' }],
    ['min-h', ['min-height'], ['--min-height', '--spacing'], { ...sizes, screen: '100vh' }],
    ['max-h', ['max-height'], ['--max-height', '--spacing'], { ...sizes, none: 'none', screen: '100vh' }],
  ]
  for (const [root, props, themeKeys, staticValues] of sizing) {
    spacingUtility(root, themeKeys, (value) => props.map((p) => decl(p, value)), { supportsFractions: true, staticValues })
  }

  // ── Typography ───────────────────────────────────────────────────────
  // `font` is two utilities: a family from --font-*, a weight from --font-weight-*.
  functionalUtility('font', {
    themeKeys: ['--font'],
    types: ['family-name'],
    handle: (value) => [decl('font-family', value)],
  })
  functionalUtility('font', {
    themeKeys: ['--font-weight'],
    types: ['number'],
    handleBareValue: ({ value }) => (/^\d+$/.test(value) && Number(value) % 100 === 0 ? value : null),
    handle: (value) => [atRoot([property('--tw-font-weight')]), decl('--tw-font-weight', value), decl('font-weight', value)],
  })
  // `text` is two utilities too: a size (with its line height, or one from the modifier) and a color.
  utilities.functional('text', (candidate) => {
    if (!candidate.value) return
    const lineHeight = (): string | null => {
      const modifier = candidate.modifier
      if (!modifier) return null
      if (modifier.kind === 'arbitrary') return modifier.value
      return theme.resolve(modifier.value, ['--leading']) ?? (isValidSpacingMultiplier(modifier.value) ? `--spacing(${modifier.value})` : null)
    }
    let size: string
    let defaultLineHeight: string | undefined
    if (candidate.value.kind === 'arbitrary') {
      const type = candidate.value.dataType ?? inferDataType(candidate.value.value, ['color', 'length', 'percentage'])
      if (type !== 'length' && type !== 'percentage') return
      size = candidate.value.value
    } else {
      const resolved = theme.resolveWith(candidate.value.value, ['--text'], ['--line-height'])
      if (!resolved) return
      size = resolved[0]
      // A size's own line height yields to a `leading-*` on the same element.
      defaultLineHeight = resolved[1]['--line-height'] && `var(--tw-leading, ${resolved[1]['--line-height']})`
    }
    if (candidate.modifier) {
      const fromModifier = lineHeight()
      if (fromModifier === null) return
      return [decl('font-size', size), decl('line-height', fromModifier)]
    }
    return [decl('font-size', size), decl('line-height', defaultLineHeight)]
  })
  colorUtility('text', { themeKeys: ['--text-color', '--color'], handle: (value) => [decl('color', value)] })
  functionalUtility('leading', {
    themeKeys: ['--leading'],
    staticValues: { none: '1' },
    handleBareValue: ({ value }) => (isValidSpacingMultiplier(value) ? `--spacing(${value})` : null),
    handle: (value) => [atRoot([property('--tw-leading')]), decl('--tw-leading', value), decl('line-height', value)],
  })
  functionalUtility('tracking', {
    themeKeys: ['--tracking'],
    supportsNegative: true,
    handle: (value) => [atRoot([property('--tw-tracking')]), decl('--tw-tracking', value), decl('letter-spacing', value)],
  })
  for (const align of ['left', 'center', 'right', 'justify', 'start', 'end']) staticUtility(`text-${align}`, [['text-align', align]])
  statics({
    italic: [['font-style', 'italic']],
    'not-italic': [['font-style', 'normal']],
    underline: [['text-decoration-line', 'underline']],
    'line-through': [['text-decoration-line', 'line-through']],
    'no-underline': [['text-decoration-line', 'none']],
    uppercase: [['text-transform', 'uppercase']],
    lowercase: [['text-transform', 'lowercase']],
    capitalize: [['text-transform', 'capitalize']],
    'normal-case': [['text-transform', 'none']],
    truncate: [['overflow', 'hidden'], ['text-overflow', 'ellipsis'], ['white-space', 'nowrap']],
    'whitespace-normal': [['white-space', 'normal']],
    'whitespace-nowrap': [['white-space', 'nowrap']],
    'whitespace-pre': [['white-space', 'pre']],
  })

  // ── Backgrounds and borders ──────────────────────────────────────────
  colorUtility('bg', { themeKeys: ['--background-color', '--color'], handle: (value) => [decl('background-color', value)] })
  const borders: Array<[string, string[]]> = [
    ['border', ['border']], ['border-x', ['border-inline']], ['border-y', ['border-block']],
    ['border-t', ['border-top']], ['border-r', ['border-right']], ['border-b', ['border-bottom']], ['border-l', ['border-left']],
  ]
  for (const [root, props] of borders) {
    // Width: `border` alone is 1px, `border-2` is 2px. The style comes from a variable that `border-dashed` sets.
    functionalUtility(root, {
      themeKeys: ['--border-width'],
      defaultValue: '1px',
      types: ['length'],
      handleBareValue: ({ value }) => (isPositiveInteger(value) ? `${value}px` : null),
      handle: (value): AstNode[] => [
        atRoot([property('--tw-border-style', 'solid')]),
        ...props.flatMap((p) => [decl(`${p}-style`, 'var(--tw-border-style)'), decl(`${p}-width`, value)]),
      ],
    })
    colorUtility(root, { themeKeys: ['--border-color', '--color'], handle: (value) => props.map((p) => decl(`${p}-color`, value)) })
  }
  for (const style of ['solid', 'dashed', 'dotted', 'double', 'none']) {
    staticUtility(`border-${style}`, [['--tw-border-style', style], ['border-style', style]])
  }
  functionalUtility('rounded', {
    themeKeys: ['--radius'],
    staticValues: { none: '0', full: 'calc(infinity * 1px)' },
    handle: (value) => [decl('border-radius', value)],
  })

  // ── Effects ──────────────────────────────────────────────────────────
  functionalUtility('shadow', {
    themeKeys: ['--shadow'],
    staticValues: { none: '0 0 #0000' },
    handle: (value) => [decl('box-shadow', value)],
  })
  functionalUtility('opacity', {
    themeKeys: ['--opacity'],
    handleBareValue: ({ value }) => (/^\d+(\.\d+)?$/.test(value) && Number(value) <= 100 ? `${value}%` : null),
    handle: (value) => [decl('opacity', value)],
  })

  // ── Transitions and transforms ───────────────────────────────────────
  const timing = 'var(--tw-ease, var(--default-transition-timing-function))'
  const duration = 'var(--tw-duration, var(--default-transition-duration))'
  statics({
    transition: [
      ['transition-property', 'color, background-color, border-color, opacity, box-shadow, translate, scale, rotate'],
      ['transition-timing-function', timing],
      ['transition-duration', duration],
    ],
    'transition-colors': [
      ['transition-property', 'color, background-color, border-color, text-decoration-color, fill, stroke'],
      ['transition-timing-function', timing],
      ['transition-duration', duration],
    ],
    'transition-none': [['transition-property', 'none']],
  })
  functionalUtility('duration', {
    handleBareValue: ({ value }) => (isPositiveInteger(value) ? `${value}ms` : null),
    handle: (value) => [atRoot([property('--tw-duration')]), decl('--tw-duration', value), decl('transition-duration', value)],
  })
  functionalUtility('ease', {
    themeKeys: ['--ease'],
    staticValues: { linear: 'linear' },
    handle: (value) => [atRoot([property('--tw-ease')]), decl('--tw-ease', value), decl('transition-timing-function', value)],
  })
  for (const axis of ['x', 'y'] as const) {
    spacingUtility(`translate-${axis}`, ['--translate', '--spacing'], (value) => [
      atRoot([property('--tw-translate-x', '0'), property('--tw-translate-y', '0')]),
      decl(`--tw-translate-${axis}`, value),
      decl('translate', 'var(--tw-translate-x) var(--tw-translate-y)'),
    ], { supportsNegative: true, supportsFractions: true, staticValues: { full: '100%' } })
  }

  // ── Interactivity ────────────────────────────────────────────────────
  for (const cursor of ['auto', 'default', 'pointer', 'wait', 'text', 'move', 'help', 'not-allowed', 'grab']) {
    staticUtility(`cursor-${cursor}`, [['cursor', cursor]])
  }
  statics({
    'select-none': [['user-select', 'none']],
    'select-text': [['user-select', 'text']],
    'pointer-events-none': [['pointer-events', 'none']],
    'pointer-events-auto': [['pointer-events', 'auto']],
  })
}

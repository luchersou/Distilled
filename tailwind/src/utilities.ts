/**
 * The utility registry, and the helpers every utility is built with.
 *
 * A utility is a root plus a function from a candidate to declarations.
 * *Static* utilities have no value (`flex`, `italic`). *Functional* ones
 * take a value, and that value goes through the same steps everywhere:
 *
 *   arbitrary  w-[37px]         → used as is (after type checks)
 *   theme      w-md             → var(--container-md), from the namespaces the utility reads
 *   fraction   w-1/2            → calc(1/2 * 100%)
 *   bare       w-4, z-10, opacity-50 → computed: --spacing(4), 10, 50%
 *
 * That is why `p-13` or `p-2.5` work without being listed anywhere: the
 * value is a multiplier of `--spacing`, not a key in a table. The order
 * matters too: a theme key wins over a bare value, so `--spacing-4` in your
 * theme would override `p-4`.
 *
 * Several utilities can share a root. `text-red-500` and `text-lg` are two
 * utilities named `text`. Each is tried, and each answers only for values
 * it understands.
 */
import { atRoot, atRule, decl, type AstNode } from './ast.ts'
import type { Candidate } from './candidate.ts'
import { withAlpha } from './css-functions.ts'
import { registerCoreUtilities } from './core-utilities.ts'
import type { Theme, ThemeKey } from './theme.ts'
import { inferDataType, isPositiveInteger, isValidOpacityValue, isValidSpacingMultiplier, type DataType } from './utils/infer-data-type.ts'
import { segment } from './utils/segment.ts'

type Functional = Extract<Candidate, { kind: 'functional' }>
type Static = Extract<Candidate, { kind: 'static' }>

/** `undefined`: "not for me", try the next utility. `null`: "this candidate is invalid", stop. */
export type CompileResult = AstNode[] | undefined | null

export type Utility =
  | { kind: 'static'; compileFn: (candidate: Static) => CompileResult }
  | { kind: 'functional'; compileFn: (candidate: Functional) => CompileResult }

export class Utilities {
  readonly #utilities = new Map<string, Utility[]>()

  static(name: string, compileFn: (candidate: Static) => CompileResult): void {
    this.#add(name, { kind: 'static', compileFn })
  }

  functional(name: string, compileFn: (candidate: Functional) => CompileResult): void {
    this.#add(name, { kind: 'functional', compileFn })
  }

  #add(name: string, utility: Utility): void {
    if (!this.#utilities.has(name)) this.#utilities.set(name, [])
    this.#utilities.get(name)!.push(utility)
  }

  has(name: string, kind: Utility['kind']): boolean {
    return this.#utilities.get(name)?.some((u) => u.kind === kind) ?? false
  }

  get(name: string): readonly Utility[] {
    return this.#utilities.get(name) ?? []
  }

  keys(kind: Utility['kind']): string[] {
    return [...this.#utilities].filter(([, list]) => list.some((u) => u.kind === kind)).map(([name]) => name)
  }
}

/** `@property --tw-x`: a typed custom property with an initial value, so composable utilities have a default. */
export function property(name: string, initialValue?: string, syntax = '*'): AstNode {
  return atRule('@property', name, [
    decl('syntax', `"${syntax}"`),
    decl('inherits', 'false'),
    ...(initialValue === undefined ? [] : [decl('initial-value', initialValue)]),
  ])
}

/** A color with an opacity modifier: `/50`, `/[0.37]`, or a key of the `--opacity` namespace. */
export function asColor(value: string, modifier: Functional['modifier'], theme: Theme): string | null {
  if (!modifier) return value
  if (modifier.kind === 'arbitrary') return withAlpha(value, modifier.value)
  const fromTheme = theme.resolve(modifier.value, ['--opacity'])
  if (fromTheme) return withAlpha(value, fromTheme)
  if (!isValidOpacityValue(modifier.value)) return null
  return withAlpha(value, `${modifier.value}%`)
}

export interface FunctionalDescription {
  /** Namespaces to look the value up in, in order. */
  themeKeys?: ThemeKey[]
  /** The value when there is none: `border` alone is `border-1px`. */
  defaultValue?: string | null
  supportsNegative?: boolean
  supportsFractions?: boolean
  /** A value not found in the theme: `z-10`, `p-4`. Return null to refuse. */
  handleBareValue?: (value: { value: string }) => string | null
  /** `-mt-4` → `--spacing(-4)` rather than `calc(--spacing(4) * -1)`. Already negative: not wrapped again. */
  handleNegativeBareValue?: (value: { value: string }) => string | null
  /** Keywords that are not theme keys: `w-full`, `w-screen`. */
  staticValues?: Record<string, string>
  /**
   * The types an arbitrary value may be (by hint or by inference). Needed
   * when a root is shared: `border-[3px]` is a width, `border-[#f00]` a color.
   */
  types?: DataType[]
  handle: (value: string, dataType: string | null) => AstNode[] | undefined
}

export type UtilityHelpers = ReturnType<typeof createHelpers>

function createHelpers(theme: Theme, utilities: Utilities) {
  /** A utility with no value: `staticUtility('italic', [['font-style', 'italic']])`. */
  function staticUtility(name: string, declarations: Array<[string, string] | (() => AstNode)>): void {
    utilities.static(name, () => declarations.map((d) => (typeof d === 'function' ? d() : decl(d[0], d[1]))))
  }

  function functionalUtility(root: string, desc: FunctionalDescription): void {
    const compile = (negative: boolean) => (candidate: Functional) => {
      let value: string | null = null
      let dataType: string | null = null
      if (!candidate.value) {
        if (candidate.modifier) return
        value = desc.defaultValue !== undefined ? desc.defaultValue : theme.resolve(null, desc.themeKeys ?? [])
      } else if (candidate.value.kind === 'arbitrary') {
        if (candidate.modifier) return
        value = candidate.value.value
        dataType = candidate.value.dataType
        if (desc.types) {
          dataType ??= inferDataType(value, [...desc.types, ...COLOR_OR_OTHER])
          if (dataType === null || !desc.types.includes(dataType as DataType)) return
        }
      } else {
        const named = candidate.value
        value = theme.resolve(named.fraction ?? named.value, desc.themeKeys ?? [])
        if (value === null && desc.supportsFractions && named.fraction) {
          const [lhs = '', rhs = ''] = segment(named.fraction, '/')
          if (!isPositiveInteger(lhs) || !isPositiveInteger(rhs)) return
          value = `calc(${lhs} / ${rhs} * 100%)`
        }
        if (value === null && candidate.modifier) return // a modifier only makes sense as a fraction here
        if (value === null && negative && desc.handleNegativeBareValue) {
          const negated = desc.handleNegativeBareValue(named)
          if (negated !== null) return desc.handle(negated, null)
        }
        if (value === null && desc.handleBareValue) value = desc.handleBareValue(named)
        if (value === null && desc.staticValues && !negative) value = desc.staticValues[named.value] ?? null
      }
      if (value === null) return
      return desc.handle(negative ? `calc(${value} * -1)` : value, dataType)
    }
    // `-mt-4` is its own root: the minus is part of the name, not of the value.
    if (desc.supportsNegative) utilities.functional(`-${root}`, compile(true))
    utilities.functional(root, compile(false))
  }

  /** Spacing scale: theme keys first, then any multiple of `--spacing` (`p-4`, `p-2.5`), plus `px`. */
  function spacingUtility(
    root: string,
    themeKeys: ThemeKey[],
    handle: (value: string) => AstNode[] | undefined,
    options: { supportsNegative?: boolean; supportsFractions?: boolean; staticValues?: Record<string, string> } = {},
  ): void {
    if (options.supportsNegative) utilities.static(`-${root}-px`, () => handle('-1px'))
    utilities.static(`${root}-px`, () => handle('1px'))
    functionalUtility(root, {
      themeKeys,
      defaultValue: null,
      supportsNegative: options.supportsNegative ?? false,
      supportsFractions: options.supportsFractions ?? false,
      ...(options.staticValues && { staticValues: options.staticValues }),
      handleBareValue: ({ value }) => {
        if (theme.get('--spacing') === undefined || !isValidSpacingMultiplier(value)) return null
        return `--spacing(${value})`
      },
      handleNegativeBareValue: ({ value }) => {
        if (theme.get('--spacing') === undefined || !isValidSpacingMultiplier(value)) return null
        return `--spacing(-${value})`
      },
      handle,
    })
  }

  /**
   * Colors: a theme color, `current`/`transparent`/`inherit`, or an
   * arbitrary value that is a color (or a `var()`, which could be). The
   * modifier is the opacity.
   */
  function colorUtility(root: string, desc: { themeKeys: ThemeKey[]; handle: (value: string) => AstNode[] | undefined }): void {
    utilities.functional(root, (candidate) => {
      if (!candidate.value) return
      let value: string | null
      if (candidate.value.kind === 'arbitrary') {
        const type: string | null = candidate.value.dataType ?? inferDataType(candidate.value.value, COLOR_OR_OTHER)
        if (type !== null && type !== 'color') return
        value = candidate.value.value
      } else {
        const keyword = { current: 'currentcolor', transparent: 'transparent', inherit: 'inherit' }[candidate.value.value]
        value = keyword ?? theme.resolve(candidate.value.value, desc.themeKeys)
        if (value === null) return
      }
      value = asColor(value, candidate.modifier, theme)
      if (value === null) return
      return desc.handle(value)
    })
  }

  return { theme, utilities, staticUtility, functionalUtility, spacingUtility, colorUtility, property, atRoot, decl }
}

const COLOR_OR_OTHER: DataType[] = ['color', 'length', 'percentage', 'number', 'url', 'angle', 'family-name']

export function createUtilities(theme: Theme): Utilities {
  const utilities = new Utilities()
  registerCoreUtilities(createHelpers(theme, utilities))
  return utilities
}

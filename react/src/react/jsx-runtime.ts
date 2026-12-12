/**
 * The module the compiler imports for JSX (`"jsx": "react-jsx"`).
 * package.json maps `#react/jsx-runtime` here, and tsconfig.json sets
 * `jsxImportSource` to `#react`, so `<div />` in the tests calls this
 * model's `jsx()`.
 *
 * The `JSX` namespace tells TypeScript what JSX may contain.
 */
import { Fragment, jsx, type Key, type ReactElement, type ReactNode } from './element.ts'

export { Fragment, jsx }
/** `jsxs` is `jsx` with a static children array (the original skips a key warning). */
export const jsxs = jsx
export const jsxDEV = jsx

export namespace JSX {
  export type Element = ReactElement
  export type ElementType = string | ((props: any) => ReactNode)
  export interface ElementChildrenAttribute {
    children: {}
  }
  export interface IntrinsicAttributes {
    key?: Key | number
  }
  export interface IntrinsicElements {
    [tag: string]: Record<string, any>
  }
}

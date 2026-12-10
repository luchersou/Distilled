import { optimizeAst, toCss } from '../src/ast.ts'
import { compileCandidates } from '../src/compile.ts'
import { compile } from '../src/index.ts'

/** The default theme, with no preflight and no theme variables printed: just the utilities. */
export const THEME = '@import "tailwindcss/theme.css";'

/** The CSS of these candidates alone, sorted as Tailwind sorts them. */
export async function run(candidates: string[], css = THEME): Promise<string> {
  const { designSystem } = await compile(css)
  return toCss(optimizeAst(compileCandidates(candidates, designSystem).astNodes)).trim()
}

import { defineConfig } from 'vitest/config'

export default defineConfig({
  // JSX in the tests compiles to this model's own jsx(), not to React's.
  oxc: { jsx: { runtime: 'automatic', importSource: '#react' } },
  test: {
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'],
  },
})

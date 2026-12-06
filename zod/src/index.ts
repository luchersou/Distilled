/**
 * Public entry point. Use it as the original:
 *
 *   import { z } from './src/index.ts'
 *   const User = z.object({ name: z.string() })
 *   type User = z.infer<typeof User>
 */
export * as z from './external.ts'
export * from './external.ts'

/** The patterns behind the string formats. The original has dozens more (cuid, ulid, ipv4, ISO dates...). */

/** Practical email check: no leading, trailing or doubled dots, and a TLD of 2+ letters. */
export const email = /^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/

/** RFC 9562 UUID (versions 1–8), plus the nil and max UUIDs. */
export const uuid =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/

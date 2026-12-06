/**
 * The default English messages: the last error map in the chain.
 *
 * Because issues are data, a translation is just another function from issue
 * to string, installed with `z.config(locale())`. The original ships dozens of
 * them, all with this shape.
 */
import type { ZodConfig } from '../core.ts'
import type { ErrorMap } from '../errors.ts'
import { joinValues, parsedType, stringifyPrimitive } from '../util.ts'

const sizing: Record<string, string> = { string: 'characters', array: 'items' }

const formatNames: Record<string, string> = {
  regex: 'input',
  email: 'email address',
  url: 'URL',
  uuid: 'UUID',
}

const errorMap: ErrorMap = (issue) => {
  switch (issue.code) {
    case 'invalid_type':
      return `Invalid input: expected ${issue.expected}, received ${parsedType(issue.input)}`
    case 'invalid_value':
      if (issue.values.length === 1) return `Invalid input: expected ${stringifyPrimitive(issue.values[0])}`
      return `Invalid option: expected one of ${joinValues(issue.values, '|')}`
    case 'too_big': {
      const adj = issue.exact ? 'exactly ' : issue.inclusive ? '<=' : '<'
      const unit = sizing[issue.origin]
      if (unit) return `Too big: expected ${issue.origin} to have ${adj}${issue.maximum} ${unit}`
      return `Too big: expected ${issue.origin} to be ${adj}${issue.maximum}`
    }
    case 'too_small': {
      const adj = issue.exact ? 'exactly ' : issue.inclusive ? '>=' : '>'
      const unit = sizing[issue.origin]
      if (unit) return `Too small: expected ${issue.origin} to have ${adj}${issue.minimum} ${unit}`
      return `Too small: expected ${issue.origin} to be ${adj}${issue.minimum}`
    }
    case 'invalid_format':
      if (issue.format === 'starts_with') return `Invalid string: must start with "${issue.prefix}"`
      if (issue.format === 'ends_with') return `Invalid string: must end with "${issue.suffix}"`
      if (issue.format === 'includes') return `Invalid string: must include "${issue.includes}"`
      if (issue.format === 'regex') return `Invalid string: must match pattern ${issue.pattern}`
      return `Invalid ${formatNames[issue.format] ?? issue.format}`
    case 'not_multiple_of':
      return `Invalid number: must be a multiple of ${issue.divisor}`
    case 'unrecognized_keys':
      return `Unrecognized key${issue.keys.length > 1 ? 's' : ''}: ${joinValues(issue.keys, ', ')}`
    case 'invalid_key':
      return `Invalid key in ${issue.origin}`
    default:
      return 'Invalid input'
  }
}

export default function en(): Pick<ZodConfig, 'localeError'> {
  return { localeError: errorMap }
}

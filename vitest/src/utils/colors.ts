/**
 * Terminal colors, on only when the output is a terminal (Vitest uses
 * tinyrainbow, which makes the same decision). `setColors(false)` turns them
 * off, so tests can compare plain text.
 */
import process from 'node:process'

let enabled = !process.env.NO_COLOR && (Boolean(process.env.FORCE_COLOR) || process.stdout.isTTY === true)

export function setColors(on: boolean): void {
  enabled = on
}

const wrap = (open: number, close: number) => (text: string | number) =>
  enabled ? `\x1b[${open}m${text}\x1b[${close}m` : String(text)

export const c = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),
  bgRed: wrap(41, 49),
  bgGreen: wrap(42, 49),
  bgCyan: wrap(46, 49),
}

export const stripAnsi = (text: string): string => text.replace(/\x1b\[\d+m/g, '')

export function formatCount(count: number): string {
  return count === 1 ? 'clicked once' : `clicked ${count} times`
}

export function formatDuration(ms: number): string {
  // Never imported: tree shaking leaves this function out of the build.
  return `${(ms / 1000).toFixed(1)}s`
}

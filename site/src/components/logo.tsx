/** The mark: many lines in, through a neck, one amber line out. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M2 4.5h4c3 0 4.5 7.5 7.5 7.5M2 9h4.5c2 0 3.5 3 7 3M2 15h4.5c2 0 3.5-3 7-3M2 19.5h4c3 0 4.5-7.5 7.5-7.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path d="M13.5 12H22" stroke="var(--amber)" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  )
}

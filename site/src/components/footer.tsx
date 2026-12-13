"use client"

import { useRef } from "react"
import { motion, useMotionTemplate, useScroll, useTransform } from "motion/react"
import { ArrowUp } from "lucide-react"
import { GitHubMark } from "@/components/hero"
import { Logo } from "@/components/logo"

interface FooterProps {
  repoUrl: string
  models: { name: string; folder: string }[]
}

/** Height of one stripe of the wordmark, in pixels: a line and the gap under it. */
const STRIPE = 9

/**
 * Links on top; under them a dark band where the wordmark is drawn in thin
 * lines, like the code streaming through the hero, that thicken into solid
 * letters as the page ends: the whole site's idea, said once more.
 */
export function Footer({ repoUrl, models }: FooterProps) {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start end", "end end"] })
  const y = useTransform(scrollYProgress, [0, 1], [70, 0])
  // Each stripe's line grows from a hairline to the full stripe, closing the gaps
  const line = useTransform(scrollYProgress, [0.25, 0.95], [1.2, STRIPE])
  const stripes = useMotionTemplate`repeating-linear-gradient(to bottom, var(--paper) 0 ${line}px, transparent ${line}px ${STRIPE}px)`
  const half = Math.ceil(models.length / 2)

  return (
    <footer className="relative overflow-hidden border-t border-line bg-paper">
      <div className="mx-auto grid max-w-6xl gap-12 px-6 py-20 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div>
          <a href="#top" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Logo className="size-7" />
            Distilled
          </a>
          <p className="mt-4 max-w-xs text-ink-2">The idea behind the codebase, in small and tested TypeScript.</p>
        </div>
        {[models.slice(0, half), models.slice(half)].map((group, i) => (
          <nav key={i} aria-label={i === 0 ? "Models, first half" : "Models, second half"}>
            <p className="text-sm font-medium text-ink">{i === 0 ? "Models" : "More models"}</p>
            <ul className="mt-4 space-y-2 text-sm text-ink-2">
              {group.map((m) => (
                <li key={m.folder}>
                  <a className="transition-colors hover:text-ink" href={`${repoUrl}/tree/main/${m.folder}`}>
                    {m.name}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ))}
        <nav aria-label="Project">
          <p className="text-sm font-medium text-ink">Project</p>
          <ul className="mt-4 space-y-2 text-sm text-ink-2">
            <li><a className="transition-colors hover:text-ink" href={repoUrl}>Repository</a></li>
            <li><a className="transition-colors hover:text-ink" href={`${repoUrl}#readme`}>README</a></li>
            <li><a className="transition-colors hover:text-ink" href="#study">How to study a model</a></li>
            <li><a className="transition-colors hover:text-ink" href={`${repoUrl}/issues`}>Issues</a></li>
          </ul>
        </nav>
      </div>

      <div ref={ref} className="relative overflow-hidden bg-night">
        {/* Amber light rising from under the word */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-full bg-[radial-gradient(ellipse_55%_70%_at_50%_100%,oklch(68%_0.18_52/0.35),transparent_70%)]"
        />
        <div className="relative mx-auto max-w-6xl px-6 pt-16 md:pt-24">
          <motion.p
            aria-hidden="true"
            style={{ y, backgroundImage: stripes }}
            className="bg-clip-text pb-[0.06em] text-center text-[clamp(4.75rem,20.5vw,18.5rem)] leading-[0.9] font-semibold tracking-[-0.065em] text-transparent select-none motion-reduce:bg-none motion-reduce:text-paper"
          >
            Distilled
          </motion.p>
          <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-t border-night-line py-6 text-sm text-[oklch(66%_0.01_65)] md:mt-14">
            <a href={repoUrl} className="flex items-center gap-2 transition-colors hover:text-paper">
              <GitHubMark className="size-4" />
              luchersou/Distilled
            </a>
            <a href="#top" className="flex items-center gap-1.5 transition-colors hover:text-paper">
              Back to top
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </footer>
  )
}

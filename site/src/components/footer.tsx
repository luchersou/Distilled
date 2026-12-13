"use client"

import { useRef } from "react"
import { motion, useScroll, useTransform } from "motion/react"
import { Logo } from "@/components/logo"

interface FooterProps {
  repoUrl: string
  models: { name: string; folder: string }[]
}

/** Links on top; under them the wordmark rises out of an amber glow as the page ends. */
export function Footer({ repoUrl, models }: FooterProps) {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start end", "end end"] })
  const y = useTransform(scrollYProgress, [0, 1], ["55%", "6%"])
  const opacity = useTransform(scrollYProgress, [0, 0.6], [0, 1])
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

      <div ref={ref} className="relative h-[clamp(9rem,22vw,20rem)] overflow-hidden">
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-b from-paper via-amber-soft to-amber/80"
        />
        <motion.p
          aria-hidden="true"
          style={{ y, opacity }}
          className="absolute inset-x-0 bottom-0 text-center text-[clamp(6rem,24vw,22rem)] leading-[0.8] font-semibold tracking-[-0.07em] text-ink select-none"
        >
          Distilled
        </motion.p>
      </div>
    </footer>
  )
}

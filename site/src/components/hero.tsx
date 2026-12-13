"use client"

import type { ReactNode } from "react"
import { motion, type Variants } from "motion/react"
import { HeroField } from "@/components/hero-field"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const rise: Variants = {
  hidden: { opacity: 0, y: 24, filter: "blur(8px)" },
  shown: (i: number) => ({
    opacity: 1,
    y: 0,
    filter: "blur(0px)",
    transition: { duration: 0.9, delay: 0.1 + i * 0.12, ease: [0.16, 1, 0.3, 1] },
  }),
}

export function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" className={className} aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  )
}

interface HeroProps {
  modelCount: number
  repoUrl: string
  /** The product panel under the headline. */
  children: ReactNode
}

export function Hero({ modelCount, repoUrl, children }: HeroProps) {
  return (
    <section id="top" className="relative overflow-hidden pt-32 md:pt-36">
      <HeroField className="absolute inset-x-0 top-0 h-[78svh] w-full" />
      {/* A soft wash keeps the headline legible where the stream is densest */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[78svh] bg-[radial-gradient(ellipse_75%_42%_at_50%_44%,var(--paper)_45%,transparent_100%)] md:bg-[radial-gradient(ellipse_38%_30%_at_50%_40%,var(--paper)_20%,transparent_100%)]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-[58svh] h-[20svh] bg-gradient-to-b from-transparent to-paper"
      />

      <div className="relative mx-auto max-w-6xl px-6 text-center">
        <motion.a
          href="#models"
          custom={0}
          variants={rise}
          initial="hidden"
          animate="shown"
          className="inline-flex items-center gap-2 rounded-full border border-line bg-paper/80 py-1 pr-3 pl-1 text-sm text-ink-2 backdrop-blur transition-colors hover:border-amber/50 hover:text-ink"
        >
          <span className="rounded-full bg-amber-soft px-2 py-0.5 text-xs font-medium text-amber-deep">New</span>
          etcd joins the collection, {modelCount} models in all
        </motion.a>

        <motion.h1
          custom={1}
          variants={rise}
          initial="hidden"
          animate="shown"
          className="mt-6 text-[clamp(2.5rem,5.6vw,4.75rem)] leading-[1] font-semibold tracking-[-0.045em] text-balance"
        >
          Don’t read the whole codebase.
          <span className="block text-faint">Read the idea behind it.</span>
        </motion.h1>

        <motion.p
          custom={2}
          variants={rise}
          initial="hidden"
          animate="shown"
          className="mx-auto mt-6 max-w-2xl text-lg leading-relaxed text-ink-2 text-pretty md:text-xl"
        >
          Small, tested TypeScript rewrites of Redis, Git, Kafka and {modelCount - 3} more. The architecture stays,
          the edge cases go, and the comments explain why.
        </motion.p>

        <motion.div
          custom={3}
          variants={rise}
          initial="hidden"
          animate="shown"
          className="mt-10 flex flex-wrap items-center justify-center gap-3"
        >
          <a href="#models" className={cn(buttonVariants({ size: "lg" }), "h-12 rounded-full px-6 text-[15px]")}>
            Explore the models
          </a>
          <a
            href={repoUrl}
            className={cn(
              buttonVariants({ variant: "outline", size: "lg" }),
              "h-12 gap-2 rounded-full bg-paper/80 px-6 text-[15px] backdrop-blur",
            )}
          >
            <GitHubMark className="size-4" />
            Read on GitHub
          </a>
        </motion.div>
      </div>

      <div className="relative mx-auto mt-16 max-w-6xl px-4 md:px-6">{children}</div>
    </section>
  )
}

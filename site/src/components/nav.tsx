"use client"

import { useState } from "react"
import { motion, useMotionValueEvent, useScroll } from "motion/react"
import { Logo } from "@/components/logo"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"

const LINKS = [
  { href: "#models", label: "Models" },
  { href: "#study", label: "How to study" },
  { href: "#scale", label: "Why it works" },
]

/** Full width over the hero; past it, the bar folds into a floating pill. */
export function Nav({ repoUrl }: { repoUrl: string }) {
  const { scrollY } = useScroll()
  const [compact, setCompact] = useState(false)
  useMotionValueEvent(scrollY, "change", (y) => setCompact(y > 80))

  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center px-4 pt-3">
      <motion.nav
        layout
        transition={{ type: "spring", stiffness: 260, damping: 32 }}
        className={cn(
          "pointer-events-auto flex items-center justify-between gap-8",
          compact
            ? "w-full max-w-2xl rounded-full border border-line bg-paper/80 py-2 pr-2 pl-5 shadow-[0_8px_30px_-12px_oklch(19%_0.012_60/0.25)] backdrop-blur-xl"
            : "w-full max-w-7xl rounded-none border border-transparent px-2 py-3",
        )}
      >
        <motion.a layout="position" href="#top" className="flex items-center gap-2 font-semibold tracking-tight">
          <Logo className="size-6" />
          <span className="text-[17px]">Distilled</span>
        </motion.a>
        <motion.ul layout="position" className="hidden items-center gap-7 text-sm text-ink-2 md:flex">
          {LINKS.map((link) => (
            <li key={link.href}>
              <a className="transition-colors hover:text-ink" href={link.href}>
                {link.label}
              </a>
            </li>
          ))}
        </motion.ul>
        <motion.a
          layout="position"
          href={repoUrl}
          className={cn(buttonVariants({ size: "lg" }), "h-9 rounded-full px-4")}
        >
          Star on GitHub
        </motion.a>
      </motion.nav>
    </div>
  )
}

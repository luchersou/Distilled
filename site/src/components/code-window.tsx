"use client"

import { useRef, useState } from "react"
import { motion, useScroll, useTransform } from "motion/react"
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs"
import type { TreeEntry } from "@/lib/content"
import { cn } from "@/lib/utils"

export interface WindowFile {
  name: string
  path: string
  lines: number
  html: string
}

interface CodeWindowProps {
  files: WindowFile[]
  tree: TreeEntry[]
  tests: number
}

/**
 * The product, shown as it is: the Redis model's own source in an editor.
 * It enters tilted back and stands up as the page scrolls toward it.
 */
export function CodeWindow({ files, tree, tests }: CodeWindowProps) {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start end", "start 0.25"] })
  const rotateX = useTransform(scrollYProgress, [0, 1], [22, 0])
  const scale = useTransform(scrollYProgress, [0, 1], [0.9, 1])
  const y = useTransform(scrollYProgress, [0, 1], [60, 0])
  const [active, setActive] = useState(files[0].name)

  return (
    <div ref={ref} className="[perspective:1400px]">
      <motion.div
        style={{ rotateX, scale, y }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ duration: 1, delay: 0.6 }}
        className="origin-top overflow-hidden rounded-2xl border border-night-line bg-night text-[13px] text-[oklch(80%_0.01_70)] shadow-[0_40px_120px_-30px_oklch(30%_0.06_50/0.45)]"
      >
        <Tabs value={active} onValueChange={(v) => setActive(String(v))} className="gap-0">
          <div className="flex items-center gap-4 border-b border-night-line px-4">
            <span className="hidden py-3 font-mono text-xs text-[oklch(58%_0.01_65)] sm:block">redis/src</span>
            <TabsList variant="line" className="h-auto gap-1 bg-transparent p-0">
              {files.map((file) => (
                <TabsTrigger
                  key={file.name}
                  value={file.name}
                  className="h-auto rounded-none px-3 py-3 font-mono text-xs text-[oklch(62%_0.01_65)] hover:text-[oklch(92%_0.01_80)] data-active:bg-transparent! data-active:text-[oklch(94%_0.01_80)]! after:bg-amber"
                >
                  {file.name}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <div className="grid md:grid-cols-[220px_minmax(0,1fr)]">
            <aside className="hidden max-h-[514px] overflow-auto border-r border-night-line py-3 font-mono text-xs [scrollbar-width:none] md:block" aria-label="Files of the Redis model">
              {tree.map((entry, i) => {
                const open = !entry.isDir && entry.name === active
                return (
                  <div
                    key={i}
                    className={cn(
                      "truncate py-[3px] pr-3",
                      entry.isDir ? "text-[oklch(70%_0.01_65)]" : "text-[oklch(56%_0.01_65)]",
                      open && "bg-night-2 text-[oklch(92%_0.06_75)]",
                    )}
                    style={{ paddingLeft: 16 + entry.depth * 14 }}
                  >
                    {entry.isDir ? `${entry.name}/` : entry.name}
                  </div>
                )
              })}
            </aside>

            <div className="min-w-0">
              {files.map((file) => (
                <TabsContent key={file.name} value={file.name} className="m-0">
                  <div
                    className="code h-[420px] overflow-auto px-2 py-4 md:h-[480px] [scrollbar-color:oklch(35%_0.01_60)_transparent]"
                    dangerouslySetInnerHTML={{ __html: file.html }}
                  />
                  <div className="flex items-center justify-between gap-4 border-t border-night-line px-4 py-2 font-mono text-[11px] text-[oklch(58%_0.01_65)]">
                    <span>
                      {file.path}, {file.lines} lines
                    </span>
                    <span className="flex items-center gap-2">
                      <span className="size-1.5 rounded-full bg-[oklch(72%_0.15_150)]" aria-hidden="true" />
                      {tests} tests passing
                    </span>
                  </div>
                </TabsContent>
              ))}
            </div>
          </div>
        </Tabs>
      </motion.div>
    </div>
  )
}

"use client"

import { motion } from "motion/react"

export interface ModelCard {
  name: string
  description: string
  folder: string
  ratio: number
  modelLines: number
  original: string
}

export function Models({ models, repoUrl }: { models: ModelCard[]; repoUrl: string }) {
  return (
    <section id="models" className="mx-auto max-w-6xl scroll-mt-24 px-6 py-32 md:py-44">
      <div className="mb-14 flex flex-wrap items-end justify-between gap-6">
        <h2 className="max-w-xl text-[clamp(2rem,4.5vw,3.5rem)] leading-[1.05] font-semibold tracking-[-0.04em] text-balance">
          {models.length} projects, read down to the idea
        </h2>
        <p className="max-w-sm text-ink-2">
          Each folder is a model with its own README, tests and example. Pick the one you use every day.
        </p>
      </div>

      <div className="frame grid gap-px bg-line sm:grid-cols-2 lg:grid-cols-3">
        <span className="cross cross-tl" />
        <span className="cross cross-tr" />
        <span className="cross cross-bl" />
        <span className="cross cross-br" />
        {models.map((model, i) => (
          <a
            key={model.folder}
            href={`${repoUrl}/tree/main/${model.folder}`}
            className="group relative bg-paper transition-colors hover:bg-paper-2"
          >
            <motion.div
              initial={{ opacity: 0, y: 24 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, margin: "-8% 0px" }}
              transition={{ duration: 0.6, delay: (i % 3) * 0.08, ease: [0.16, 1, 0.3, 1] }}
              className="flex h-full flex-col justify-between gap-5 p-6 sm:min-h-48"
            >
            <div>
              <div className="flex items-baseline justify-between gap-4">
                <h3 className="text-xl font-semibold tracking-tight">{model.name}</h3>
                <span className="font-mono text-sm text-amber-deep tabular-nums">1 : {model.ratio}</span>
              </div>
              <p className="mt-2 text-sm leading-relaxed text-ink-2">{model.description}</p>
            </div>
            <div className="flex items-center justify-between font-mono text-xs text-faint">
              <span>{model.folder}/</span>
              <span className="translate-x-[-4px] opacity-0 transition-[opacity,transform,color] duration-300 group-hover:translate-x-0 group-hover:opacity-100 group-hover:text-ink">
                Read the model
              </span>
            </div>
            </motion.div>
            <span
              aria-hidden="true"
              className="absolute inset-x-0 bottom-0 h-0.5 origin-left scale-x-0 bg-amber transition-transform duration-500 group-hover:scale-x-100"
            />
          </a>
        ))}
      </div>
    </section>
  )
}

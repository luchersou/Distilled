import { CodeWindow } from "@/components/code-window"
import { Cta } from "@/components/cta"
import { Footer } from "@/components/footer"
import { Hero } from "@/components/hero"
import { Models } from "@/components/models"
import { Nav } from "@/components/nav"
import { ParticleHeading } from "@/components/particle-heading"
import { Principles } from "@/components/principles"
import { Scale } from "@/components/scale"
import { Statement } from "@/components/statement"
import { Study } from "@/components/study"
import {
  countLines,
  highlightFile,
  readModels,
  readReadingOrder,
  readTree,
  REDIS_TEST_RUN,
  REPO_URL,
} from "@/lib/content"

/** The files the hero's editor opens, from the Redis model. */
const HERO_FILES = ["src/storage/dict.ts", "src/server.ts", "src/storage/skiplist.ts"]

export default async function Home() {
  const models = readModels()
  const git = models.find((m) => m.folder === "git")!

  const files = await Promise.all(
    HERO_FILES.map(async (file) => {
      const path = `redis/${file}`
      const lines = countLines(path)
      return { name: file.split("/").pop()!, path, lines, html: await highlightFile(path, lines) }
    }),
  )

  return (
    <>
      <Nav repoUrl={REPO_URL} />
      <main>
        <Hero modelCount={models.length} repoUrl={REPO_URL}>
          <CodeWindow files={files} tree={readTree("redis/src")} tests={REDIS_TEST_RUN.total} />
        </Hero>

        <Statement
          lead="Large open source projects hide a small, elegant core under years of edge cases."
          text="Distilled extracts that core. Each folder rebuilds one project in readable TypeScript, keeps its architecture, drops everything else, and proves it works with tests."
        />

        <ParticleHeading lines={["Every codebase", "has an idea at its centre."]} />

        <Scale rows={models} featured={git} />

        <Principles />

        <Study readingOrder={readReadingOrder("redis")} testRun={REDIS_TEST_RUN} />

        <Models models={models} repoUrl={REPO_URL} />

        <Cta repoUrl={REPO_URL} />
      </main>
      <Footer repoUrl={REPO_URL} models={models} />
    </>
  )
}

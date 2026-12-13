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
  readEditorFiles,
  readModels,
  readReadingOrder,
  readSourceTree,
  REDIS_TEST_RUN,
  REPO_URL,
} from "@/lib/content"

export default async function Home() {
  const models = readModels()
  const git = models.find((m) => m.folder === "git")!

  const files = await readEditorFiles()

  return (
    <>
      <Nav repoUrl={REPO_URL} />
      <main>
        <Hero modelCount={models.length} repoUrl={REPO_URL}>
          <CodeWindow files={files} tree={readSourceTree("redis")} testRun={REDIS_TEST_RUN} repoUrl={REPO_URL} />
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

# Distilled site

The landing page for this repository, built with Next.js (static export),
Tailwind, shadcn/ui on Base UI, Motion and Shiki.

It reads its content from the repository at build time: the models table in
the root `README.md`, the Redis model's source and its README. A model added to
the root README shows up on the page.

```sh
npm install
npm run dev     # http://localhost:3000
npm run build   # writes the static site to out/
```

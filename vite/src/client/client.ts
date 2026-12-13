/// <reference lib="dom" />
// The script the dev server adds to every page, as /@vite/client. It is
// served like any module: through the plugins, types stripped. It opens the
// HMR WebSocket, applies updates, and keeps the <style> tags of imported CSS.

import { HMRClient, HMRContext, type Update } from './hmr.ts'

type Payload =
  | { type: 'connected' }
  | { type: 'update'; updates: Update[] }
  | { type: 'full-reload'; path?: string }
  | { type: 'prune'; paths: string[] }

const hmrClient = new HMRClient(({ acceptedPath, timestamp }) => {
  const [path, query] = acceptedPath.split('?')
  // Not JavaScript (CSS, JSON, an image): ask for its JS module form.
  const explicitImport = !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path!) && /\.\w+$/.test(path!)
  return import(`${path}?${explicitImport ? 'import&' : ''}t=${timestamp}${query ? `&${query}` : ''}`)
}, console.debug)

const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`, 'vite-hmr')
socket.addEventListener('message', ({ data }) => handleMessage(JSON.parse(data)))
socket.addEventListener('close', () => console.log('[vite] server connection lost'))

async function handleMessage(payload: Payload): Promise<void> {
  switch (payload.type) {
    case 'connected':
      console.debug('[vite] connected.')
      break
    case 'update':
      for (const update of payload.updates.filter((u) => u.type === 'css-update')) updateLink(update)
      await hmrClient.handleUpdates(payload.updates.filter((u) => u.type === 'js-update'))
      break
    case 'full-reload':
      if (!payload.path || payload.path === location.pathname || payload.path === '/index.html') location.reload()
      break
    case 'prune':
      await hmrClient.prune(payload.paths)
      break
  }
}

/** A stylesheet from a <link>: point the tag at the new version. */
function updateLink({ path, timestamp }: Update): void {
  const file = path.split('?')[0]!
  const link = [...document.querySelectorAll<HTMLLinkElement>('link')].find(
    (el) => new URL(el.href).pathname === file,
  )
  if (link) link.href = `${file}?t=${timestamp}`
}

export function createHotContext(ownerPath: string): HMRContext {
  return new HMRContext(hmrClient, ownerPath)
}

const sheets = new Map<string, HTMLStyleElement>()

export function updateStyle(id: string, content: string): void {
  let style = sheets.get(id)
  if (!style) {
    style = document.createElement('style')
    style.setAttribute('data-vite-dev-id', id)
    document.head.appendChild(style)
    sheets.set(id, style)
  }
  style.textContent = content
}

export function removeStyle(id: string): void {
  sheets.get(id)?.remove()
  sheets.delete(id)
}

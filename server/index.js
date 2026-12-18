// Local Redline server: the API plus the UI on one port.
// In development it mounts Vite as middleware; with NODE_ENV=production it serves dist/.
// Storage is SQLite in data/ unless DATABASE_URL points at Postgres.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { openDb } from './db.js'
import { createApp } from './app.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = process.env.HOST ?? '127.0.0.1'
const PORT = Number(process.env.PORT ?? 4321)
const PROD = process.env.NODE_ENV === 'production'

/** The owner key lives next to the database, unless REDLINE_OWNER_KEY is set. */
function loadOwnerKey(dbFile) {
  if (process.env.REDLINE_OWNER_KEY) return process.env.REDLINE_OWNER_KEY
  if (dbFile === ':memory:') return randomBytes(32).toString('base64url')
  const file = path.join(path.dirname(dbFile), 'owner.key')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600 })
  return fs.readFileSync(file, 'utf8').trim()
}

/** The app for a local server: a browser on this machine is the owner. */
export async function createLocalApp({
  dbFile = process.env.REDLINE_DB ?? path.join(root, 'data', 'redline.db'),
  url = process.env.DATABASE_URL,
  ownerKey,
  aiReviewer,
  fetchUrl,
  sendMail,
} = {}) {
  const store = await openDb(url ? { url } : { file: dbFile })
  // `npm run share` writes the tunnel address here while it runs, so new links use it.
  const publicUrlFile = dbFile === ':memory:' ? null : path.join(path.dirname(dbFile), 'public-url')
  const publicUrl = () => {
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '')
    try {
      return publicUrlFile ? fs.readFileSync(publicUrlFile, 'utf8').trim() || null : null
    } catch {
      return null
    }
  }
  return createApp({
    store,
    ownerKey: ownerKey ?? loadOwnerKey(dbFile),
    localOwner: true,
    publicUrl,
    ...(aiReviewer === undefined ? {} : { aiReviewer }),
    ...(fetchUrl ? { fetchUrl } : {}),
    ...(sendMail ? { sendMail } : {}),
  })
}

// ------------------------------------------------------------ static files (production)

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
}
function serveStatic(req, res) {
  const dist = path.join(root, 'dist')
  let urlPath
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
  } catch {
    res.writeHead(400).end('Bad request')
    return
  }
  let file = path.join(dist, urlPath)
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html')
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
}

async function main() {
  const app = await createLocalApp()
  const server = http.createServer()
  let vite
  if (!PROD) {
    const { createServer } = await import('vite')
    // allowedHosts: let tunnel hosts through Vite's dev host check. Access control is ours (owner cookie only on localhost).
    vite = await createServer({
      root,
      server: { middlewareMode: true, ws: { server }, allowedHosts: ['.trycloudflare.com', '.ngrok-free.app', '.ts.net'] },
      appType: 'spa',
    })
  } else if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
    console.error('No build found. Run `npm run build` first.')
    process.exit(1)
  }
  server.on('request', (req, res) => {
    if (req.url.startsWith('/api/')) return app.handleApi(req, res)
    if (vite) return vite.middlewares(req, res)
    return serveStatic(req, res)
  })
  server.listen(PORT, HOST, () => console.log(`Redline on http://${HOST}:${PORT}${PROD ? '' : ' (dev)'} · storage: ${app.store.kind}`))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()

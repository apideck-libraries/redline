// Vercel function: every /api/* request (see the rewrite in vercel.json). Storage is Postgres (DATABASE_URL, set by the Neon
// integration). The owner signs in with REDLINE_OWNER_KEY; there is no "local browser" here.
import { openDb } from '../server/db.js'
import { createApp } from '../server/app.js'
import { waitUntil } from '@vercel/functions'

let appPromise = null
const getApp = () =>
  (appPromise ??= (async () => {
    const url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    const store = await openDb({ url })
    return createApp({ store, ownerKey: process.env.REDLINE_OWNER_KEY, localOwner: false, secureCookie: true, background: waitUntil })
  })().catch((e) => {
    appPromise = null // retry on the next request instead of caching the failure
    throw e
  }))

// vercel.json rewrites /api/<rest> to /api?__path=<rest>. Put the original path back.
function restoreUrl(req) {
  const url = new URL(req.url, 'http://localhost')
  const rest = url.searchParams.get('__path')
  if (rest === null) return
  url.searchParams.delete('__path')
  const qs = url.searchParams.toString()
  req.url = `/api/${rest}${qs ? `?${qs}` : ''}`
}

export default async function handler(req, res) {
  try {
    restoreUrl(req)
    const app = await getApp()
    return await app.handleApi(req, res)
  } catch (e) {
    process.stderr.write(`[redline] ${e.stack}\n`)
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ error: 'Server not configured' }))
  }
}

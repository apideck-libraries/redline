#!/usr/bin/env node
// Import a spec from disk: npm run import -- <file> [--name "Apideck Accounting"] [--into <documentId>]
//   [--label v0.3] [--author GJ] [--no-comments] [--anonymous]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../server/db.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(`--${name}`)
  return i === -1 ? undefined : args[i + 1]
}
const file = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.match(/^--(name|into|label|author)$/))
if (!file) {
  console.error(
    'Usage: npm run import -- <spec.yaml|json> [--name N] [--into DOC_ID] [--label L] [--author A] [--no-comments] [--anonymous]',
  )
  process.exit(2)
}
const source = fs.readFileSync(file, 'utf8')
// DATABASE_URL imports into Postgres (e.g. the deployed Neon database); otherwise the local SQLite file.
const store = await openDb(
  process.env.DATABASE_URL ? { url: process.env.DATABASE_URL } : { file: process.env.REDLINE_DB ?? path.join(root, 'data', 'redline.db') },
)
const opts = {
  source,
  filename: path.basename(file),
  label: flag('label'),
  createdBy: flag('author') ?? 'import',
  importComments: !args.includes('--no-comments'),
  includeAnonymous: args.includes('--anonymous'),
}
const into = flag('into')
if (into) {
  const v = await store.addVersion(into, opts)
  console.log(`Added v${v.number} to ${into}; imported ${v.imported} inline comments, skipped ${v.skipped} already in the review.`)
} else {
  const d = await store.createDocument({ name: flag('name') ?? path.basename(file).replace(/\.(ya?ml|json)$/, ''), ...opts })
  console.log(`Created review ${d.id}; imported ${d.version.imported} inline comments.`)
  console.log(`Open http://127.0.0.1:${process.env.PORT ?? 4321}/#/d/${d.id}`)
}
await store.end?.()

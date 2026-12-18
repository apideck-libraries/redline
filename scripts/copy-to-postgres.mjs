#!/usr/bin/env node
// Copy the local SQLite database into Postgres, row for row (ids, timestamps and links kept).
//   DATABASE_URL=postgres://... node scripts/copy-to-postgres.mjs [path/to/redline.db]
// Refuses to write into a Postgres database that already holds documents.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../server/db.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = process.argv[2] ?? path.join(root, 'data', 'redline.db')
if (!process.env.DATABASE_URL) {
  console.error('Set DATABASE_URL to the target Postgres database.')
  process.exit(2)
}
// Opening the SQLite store first runs its migrations (seq, updated_at) on the source.
const local = await openDb({ file })
const src = new DatabaseSync(file, { readOnly: true })
const pg = await import('pg')
const pool = new pg.default.Pool({ connectionString: process.env.DATABASE_URL })
const target = await openDb({ url: process.env.DATABASE_URL }) // creates the schema
await target.end()
const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM documents')
if (rows[0].n > 0) {
  console.error(`Target already has ${rows[0].n} documents; not copying.`)
  process.exit(1)
}
const TABLES = ['documents', 'versions', 'threads', 'comments', 'share_links', 'deleted_threads']
const client = await pool.connect()
try {
  await client.query('BEGIN')
  for (const t of TABLES) {
    const data = src.prepare(`SELECT * FROM ${t}`).all()
    if (!data.length) continue
    const cols = Object.keys(data[0])
    for (const r of data) {
      await client.query(
        `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => r[c]),
      )
    }
    console.log(`${t}: ${data.length}`)
  }
  await client.query('COMMIT')
} catch (e) {
  await client.query('ROLLBACK')
  throw e
} finally {
  client.release()
  await pool.end()
  void local
}

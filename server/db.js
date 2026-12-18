// Storage. One store, two drivers behind the same small async interface:
// - SQLite (Node's built-in node:sqlite) for local use and tests: nothing to install or run.
// - Postgres (pg) when DATABASE_URL is set, e.g. Neon on Vercel.
// The SQL is written once, in the subset both accept; `?` placeholders become `$n` for Postgres.

import { randomUUID, randomBytes } from 'node:crypto'
import { indexSpec, extractInlineComments, nodeHash } from '../shared/spec.js'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT, icon TEXT,
    required_approvals INTEGER
  );
  CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, label TEXT, filename TEXT,
    source TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    pointer TEXT NOT NULL, node_hash TEXT, line INTEGER, excerpt TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    origin TEXT NOT NULL DEFAULT 'app',
    import_start INTEGER, import_end INTEGER,
    created_at TEXT NOT NULL, resolved_by TEXT, resolved_at TEXT,
    seq BIGINT, updated_at TEXT, severity TEXT
  );
  CREATE TABLE IF NOT EXISTS comments (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    author TEXT NOT NULL, color TEXT, body TEXT NOT NULL,
    created_at TEXT NOT NULL, edited_at TEXT, author_id TEXT, seq BIGINT
  );
  CREATE TABLE IF NOT EXISTS share_links (
    token TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('comment', 'view')),
    label TEXT, created_at TEXT NOT NULL, expires_at TEXT, revoked_at TEXT,
    approver INTEGER NOT NULL DEFAULT 0, email TEXT
  );
  CREATE TABLE IF NOT EXISTS deleted_threads (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL, deleted_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS presence (
    document_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT,
    pointer TEXT, seen_at TEXT NOT NULL, PRIMARY KEY (document_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS ai_reviews (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    status TEXT NOT NULL, findings INTEGER, error TEXT,
    started_at TEXT NOT NULL, finished_at TEXT
  );
  -- History: one row per change, never updated or deleted (except with the whole review).
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, document_id TEXT NOT NULL, seq BIGINT NOT NULL, at TEXT NOT NULL,
    action TEXT NOT NULL, actor_name TEXT, actor_id TEXT, actor_via TEXT,
    thread_id TEXT, comment_id TEXT, version_id TEXT, data TEXT
  );
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    approver TEXT NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, withdrawn_at TEXT, email TEXT
  );
  -- One-time codes that prove an approver link is used by the person whose inbox it names.
  CREATE TABLE IF NOT EXISTS email_codes (
    id TEXT PRIMARY KEY, link_token TEXT NOT NULL, email TEXT NOT NULL, code_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS email_codes_link ON email_codes(link_token, created_at);
  CREATE INDEX IF NOT EXISTS events_doc ON events(document_id, seq);
  CREATE INDEX IF NOT EXISTS approvals_version ON approvals(version_id);
  CREATE INDEX IF NOT EXISTS threads_doc ON threads(document_id);
  CREATE UNIQUE INDEX IF NOT EXISTS versions_doc_number ON versions(document_id, number);
  CREATE INDEX IF NOT EXISTS comments_thread ON comments(thread_id);
`

// ---------------------------------------------------------------- drivers
// Each driver: all(sql, params) -> rows, get(sql, params) -> row|undefined,
// run(sql, params) -> {changes}, tx(async (q) => ...) where q has the same three methods.

async function sqliteDriver(file) {
  const { DatabaseSync } = await import('node:sqlite')
  const fs = await import('node:fs')
  const path = await import('node:path')
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  // Columns added after the first local release; CREATE TABLE IF NOT EXISTS skips existing tables.
  const hasTable = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
  const addColumn = (t, c, type) => {
    if (hasTable(t) && !db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = ?`).get(c))
      db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`)
  }
  addColumn('comments', 'author_id', 'TEXT')
  addColumn('comments', 'seq', 'BIGINT')
  addColumn('threads', 'seq', 'BIGINT')
  addColumn('threads', 'updated_at', 'TEXT')
  addColumn('documents', 'updated_at', 'TEXT')
  addColumn('documents', 'icon', 'TEXT')
  addColumn('documents', 'required_approvals', 'INTEGER')
  addColumn('threads', 'severity', 'TEXT')
  addColumn('share_links', 'approver', 'INTEGER NOT NULL DEFAULT 0')
  addColumn('share_links', 'email', 'TEXT')
  addColumn('approvals', 'email', 'TEXT')
  db.exec(SCHEMA)
  db.exec(
    'UPDATE comments SET seq = rowid WHERE seq IS NULL; UPDATE threads SET seq = rowid WHERE seq IS NULL; UPDATE threads SET updated_at = created_at WHERE updated_at IS NULL;',
  )
  const q = {
    all: async (sql, p = []) => db.prepare(sql).all(...p),
    get: async (sql, p = []) => db.prepare(sql).get(...p),
    run: async (sql, p = []) => ({ changes: Number(db.prepare(sql).run(...p).changes) }),
  }
  // node:sqlite is synchronous and single-connection: serialize transactions so two requests never interleave.
  let chain = Promise.resolve()
  const tx = (fn) => {
    const next = chain.then(async () => {
      db.exec('BEGIN')
      try {
        const r = await fn(q)
        db.exec('COMMIT')
        return r
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    })
    chain = next.catch(() => undefined)
    return next
  }
  return { ...q, tx, kind: 'sqlite' }
}

async function postgresDriver(url) {
  const { default: pg } = await import('pg')
  // pg 8 treats sslmode=require as verify-full and warns that v9 will not; say verify-full explicitly.
  const conn = url.replace(/([?&])sslmode=(prefer|require|verify-ca)(?=&|$)/, '$1sslmode=verify-full')
  const pool = new pg.Pool({ connectionString: conn, max: 5 })
  try {
    // Let Vercel close idle connections before the instance suspends.
    const { attachDatabasePool } = await import('@vercel/functions')
    attachDatabasePool(pool)
  } catch {}
  const toPg = (sql) => {
    let i = 0
    return sql.replace(/\?/g, () => `$${++i}`)
  }
  // COUNT() and BIGINT come back as strings from pg; the app expects numbers.
  const fix = (row) => {
    if (!row) return row
    for (const k of ['seq', 'version_count', 'open_threads', 'n', 'number', 'line', 'import_start', 'import_end'])
      if (typeof row[k] === 'string') row[k] = Number(row[k])
    return row
  }
  const on = (c) => ({
    all: async (sql, p = []) => (await c.query(toPg(sql), p)).rows.map(fix),
    get: async (sql, p = []) => fix((await c.query(toPg(sql), p)).rows[0]),
    run: async (sql, p = []) => ({ changes: (await c.query(toPg(sql), p)).rowCount ?? 0 }),
  })
  // Cold starts in several regions run this at once, and CREATE ... IF NOT EXISTS is not safe
  // against a parallel run (a duplicate pg_type row fails it). One lock, held for the transaction,
  // makes them take turns; DDL is transactional in Postgres, so a failure leaves nothing half done.
  const setup = await pool.connect()
  try {
    await setup.query('BEGIN')
    await setup.query('SELECT pg_advisory_xact_lock(74261101)')
    await setup.query(SCHEMA)
    await setup.query(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS icon TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS required_approvals INTEGER;
    ALTER TABLE threads ADD COLUMN IF NOT EXISTS severity TEXT;
    ALTER TABLE share_links ADD COLUMN IF NOT EXISTS approver INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE share_links ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE approvals ADD COLUMN IF NOT EXISTS email TEXT;`)
    await setup.query('COMMIT')
  } catch (e) {
    await setup.query('ROLLBACK').catch(() => undefined)
    throw e
  } finally {
    setup.release()
  }
  const tx = async (fn) => {
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      const r = await fn(on(c))
      await c.query('COMMIT')
      return r
    } catch (e) {
      await c.query('ROLLBACK')
      throw e
    } finally {
      c.release()
    }
  }
  return { ...on(pool), tx, kind: 'postgres', end: () => pool.end() }
}

/** Opens the store: Postgres when a URL is given, otherwise SQLite at `file`. */
export async function openDb({ file, url } = {}) {
  return createStore(url ? await postgresDriver(url) : await sqliteDriver(file))
}

const now = () => new Date().toISOString()

// Ordering key for rows created in the same millisecond (imports create dozens at once).
let lastSeq = 0
const nextSeq = () => (lastSeq = Math.max(lastSeq + 1, Date.now() * 1000))

// One colour per author name, so imported authors get a stable colour too.
const PALETTE = ['#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#12a594', '#0090ff', '#6e56cf', '#d6409f']
export function colorFor(name) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}

function createStore(db) {
  const getThread = async (id, q = db) => {
    const t = await q.get('SELECT * FROM threads WHERE id = ?', [id])
    if (!t) return null
    t.comments = await q.all('SELECT * FROM comments WHERE thread_id = ? ORDER BY seq', [id])
    return t
  }

  /**
   * Appends one history event. `actor` is who did it: { name, id, via } where via is 'owner',
   * 'link:<label>', 'ai' or 'system'. The name is what the person typed; `via` is what the server knows.
   */
  const log = (q, documentId, action, actor, { threadId = null, commentId = null, versionId = null, data = null } = {}) =>
    q.run(
      `INSERT INTO events (id, document_id, seq, at, action, actor_name, actor_id, actor_via, thread_id, comment_id, version_id, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        documentId,
        nextSeq(),
        now(),
        action,
        actor?.name ? String(actor.name).slice(0, 80) : null,
        actor?.id ?? null,
        actor?.via ?? 'system',
        threadId,
        commentId,
        versionId,
        data === null ? null : JSON.stringify(data),
      ],
    )

  /** Moves a thread to another node of its own version (history keeps the old anchor). */
  const moveThreadIn = async (q, threadId, pointer, actor) => {
    const t = await q.get('SELECT * FROM threads WHERE id = ?', [threadId])
    if (!t) return null
    const v = await q.get('SELECT source FROM versions WHERE id = ?', [t.version_id])
    const index = indexSpec(v.source)
    if (!index.nodes.has(pointer)) return null
    const line = index.nodes.get(pointer).line ?? null
    await q.run('UPDATE threads SET pointer = ?, node_hash = ?, line = ?, excerpt = ?, updated_at = ? WHERE id = ?', [
      pointer,
      nodeHash(index.data, pointer),
      line,
      line ? index.lines[line - 1].trim().slice(0, 160) : null,
      now(),
      threadId,
    ])
    await log(q, t.document_id, 'thread.move', actor, { threadId, data: { before: t.pointer, after: pointer } })
    return getThread(threadId, q)
  }

  const touchThread = (q, id) => q.run('UPDATE threads SET updated_at = ? WHERE id = ?', [now(), id])

  const insertThread = async (
    q,
    {
      documentId,
      versionId,
      pointer,
      nodeHash: hash,
      line,
      excerpt,
      origin = 'app',
      importStart = null,
      importEnd = null,
      severity = null,
    },
  ) => {
    const id = randomUUID()
    const t = now()
    await q.run(
      `INSERT INTO threads (id, document_id, version_id, pointer, node_hash, line, excerpt, origin, import_start, import_end, created_at, seq, updated_at, severity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        documentId,
        versionId,
        pointer,
        hash ?? null,
        line ?? null,
        excerpt ?? null,
        origin,
        importStart,
        importEnd,
        t,
        nextSeq(),
        t,
        severity,
      ],
    )
    return id
  }

  const insertComment = async (q, threadId, author, color, body, authorId = null) => {
    const id = randomUUID()
    await q.run('INSERT INTO comments (id, thread_id, author, color, body, created_at, author_id, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      id,
      threadId,
      author,
      color ?? colorFor(author),
      body,
      now(),
      authorId,
      nextSeq(),
    ])
    return id
  }

  const addVersionIn = async (
    q,
    documentId,
    { source, label, filename, createdBy, importComments = false, includeAnonymous = false, actor = null },
  ) => {
    const index = indexSpec(source)
    if (index.errors.length || index.data === null || typeof index.data !== 'object') {
      const err = new Error(index.errors[0] ? `Cannot parse: ${index.errors[0]}` : 'Not a YAML or JSON document')
      err.status = 422
      throw err
    }
    // Touch the document first: on Postgres that locks its row, so two uploads at once cannot both take
    // the same next number (a unique index backs this up). SQLite runs one write transaction at a time.
    await q.run('UPDATE documents SET updated_at = ? WHERE id = ?', [now(), documentId])
    const number = ((await q.get('SELECT MAX(number) AS n FROM versions WHERE document_id = ?', [documentId]))?.n ?? 0) + 1
    const id = randomUUID()
    await q.run(
      'INSERT INTO versions (id, document_id, number, label, filename, source, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, documentId, number, label ?? null, filename ?? null, source, now(), createdBy ?? null],
    )
    await q.run('UPDATE documents SET updated_at = ? WHERE id = ?', [now(), documentId])
    let imported = 0
    let skipped = 0
    if (importComments) {
      // A new draft often still carries last round's inline comments. Skip any whose author,
      // text and node already open a thread in this review, so re-uploads do not duplicate them.
      // (The node is part of the key: one reviewer often leaves the same note on several fields.)
      const norm = (pointer, author, body) => `${pointer}\u0000${author}\u0000${body.replace(/\s+/g, ' ').trim()}`
      const firsts = await q.all(
        `SELECT t.pointer, c.author, c.body FROM comments c JOIN threads t ON t.id = c.thread_id
        WHERE t.document_id = ? AND c.seq = (SELECT MIN(seq) FROM comments WHERE thread_id = t.id)`,
        [documentId],
      )
      const seen = new Set(firsts.map((r) => norm(r.pointer, r.author, r.body)))
      for (const c of extractInlineComments(index, { includeAnonymous })) {
        const key = norm(c.pointer, c.author, c.body)
        if (seen.has(key)) {
          skipped++
          continue
        }
        seen.add(key)
        const threadId = await insertThread(q, {
          documentId,
          versionId: id,
          pointer: c.pointer,
          nodeHash: nodeHash(index.data, c.pointer),
          line: c.line,
          excerpt: index.lines[c.line - 1]?.trim().slice(0, 160),
          origin: 'import',
          importStart: c.startLine,
          importEnd: c.endLine,
        })
        await insertComment(q, threadId, c.author, null, c.body)
        imported++
      }
    }
    await log(q, documentId, 'version.upload', actor, {
      versionId: id,
      data: { number, label: label ?? null, filename: filename ?? null, imported },
    })
    return { id, number, imported, skipped }
  }

  return {
    kind: db.kind,
    end: db.end,

    listDocuments: () =>
      db.all(`SELECT d.id, d.name, d.icon, d.created_at,
          CAST((SELECT COUNT(*) FROM versions v WHERE v.document_id = d.id) AS INTEGER) AS version_count,
          CAST((SELECT COUNT(*) FROM threads t WHERE t.document_id = d.id AND t.status = 'open') AS INTEGER) AS open_threads,
          (SELECT MAX(created_at) FROM versions v WHERE v.document_id = d.id) AS updated_at
        FROM documents d ORDER BY updated_at DESC`),

    createDocument: ({ name, ...version }) =>
      db.tx(async (q) => {
        const id = randomUUID()
        await q.run('INSERT INTO documents (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)', [id, name, now(), now()])
        await log(q, id, 'document.create', version.actor, { data: { name } })
        return { id, version: await addVersionIn(q, id, version) }
      }),

    getDocument: async (id) => {
      const doc = await db.get('SELECT * FROM documents WHERE id = ?', [id])
      if (!doc) return null
      doc.versions = await db.all(
        'SELECT id, number, label, filename, created_at, created_by FROM versions WHERE document_id = ? ORDER BY number',
        [id],
      )
      return doc
    },

    /** AI review runs: one row per run, newest last. */
    startAiReview: async (documentId, versionId, actor = null) => {
      const id = randomUUID()
      await log(db, documentId, 'ai_review.start', actor, { versionId })
      await db.run('INSERT INTO ai_reviews (id, document_id, version_id, status, started_at) VALUES (?, ?, ?, ?, ?)', [
        id,
        documentId,
        versionId,
        'running',
        now(),
      ])
      return db.get('SELECT * FROM ai_reviews WHERE id = ?', [id])
    },
    finishAiReview: async (id, { findings = null, error = null }) => {
      await db.run('UPDATE ai_reviews SET status = ?, findings = ?, error = ?, finished_at = ? WHERE id = ?', [
        error ? 'failed' : 'done',
        findings,
        error,
        now(),
        id,
      ])
      const run = await db.get('SELECT document_id, version_id FROM ai_reviews WHERE id = ?', [id])
      if (run)
        await log(
          db,
          run.document_id,
          error ? 'ai_review.fail' : 'ai_review.finish',
          { name: 'Claude', id: 'ai:claude', via: 'ai' },
          {
            versionId: run.version_id,
            data: error ? { error } : { findings },
          },
        )
    },
    latestAiReview: (versionId) =>
      db.get('SELECT * FROM ai_reviews WHERE version_id = ? ORDER BY started_at DESC, id DESC LIMIT 1', [versionId]),

    setDocumentIcon: (id, icon, actor = null) =>
      db.tx(async (q) => {
        await q.run('UPDATE documents SET icon = ?, updated_at = ? WHERE id = ?', [icon, now(), id])
        await log(q, id, icon ? 'document.icon' : 'document.icon_clear', actor)
      }),
    renameDocument: (id, name, actor = null) =>
      db.tx(async (q) => {
        const before = (await q.get('SELECT name FROM documents WHERE id = ?', [id]))?.name ?? null
        await q.run('UPDATE documents SET name = ?, updated_at = ? WHERE id = ?', [name, now(), id])
        await log(q, id, 'document.rename', actor, { data: { before, after: name } })
      }),
    deleteDocument: (id) =>
      db.tx(async (q) => {
        // Explicit order: foreign-key cascades are on in both drivers, but this keeps it independent of that.
        await q.run('DELETE FROM comments WHERE thread_id IN (SELECT id FROM threads WHERE document_id = ?)', [id])
        for (const t of ['approvals', 'events', 'threads', 'share_links', 'presence', 'deleted_threads', 'versions'])
          await q.run(`DELETE FROM ${t} WHERE document_id = ?`, [id])
        await q.run('DELETE FROM documents WHERE id = ?', [id])
      }),

    addVersion: (documentId, input) => db.tx((q) => addVersionIn(q, documentId, input)),
    getVersion: (id) => db.get('SELECT * FROM versions WHERE id = ?', [id]),

    /** All threads of a document with their comments; with `since`, only threads changed after it. */
    listThreads: async (documentId, since = null) => {
      const extra = since ? ' AND t.updated_at > ?' : ''
      const args = since ? [documentId, since] : [documentId]
      const threads = await db.all(`SELECT * FROM threads t WHERE t.document_id = ?${extra} ORDER BY t.seq`, args)
      if (!threads.length) return []
      const comments = await db.all(
        `SELECT c.* FROM comments c JOIN threads t ON t.id = c.thread_id
        WHERE t.document_id = ?${extra} ORDER BY c.seq`,
        args,
      )
      const byThread = new Map(threads.map((t) => [t.id, { ...t, comments: [] }]))
      for (const c of comments) byThread.get(c.thread_id)?.comments.push(c)
      return [...byThread.values()]
    },

    getThread: (id) => getThread(id),

    createThread: async ({ documentId, versionId, pointer, author, authorId, color, body, severity = null, actor = null }) => {
      const version = await db.get('SELECT * FROM versions WHERE id = ? AND document_id = ?', [versionId, documentId])
      if (!version) return null
      const index = indexSpec(version.source)
      const line = index.nodes.get(pointer)?.line ?? null
      return db.tx(async (q) => {
        const id = await insertThread(q, {
          documentId,
          versionId,
          pointer,
          nodeHash: nodeHash(index.data, pointer),
          line,
          excerpt: line ? index.lines[line - 1].trim().slice(0, 160) : null,
          severity,
        })
        const commentId = await insertComment(q, id, author, color, body, authorId)
        await log(q, documentId, 'thread.create', actor ?? { name: author, id: authorId }, {
          threadId: id,
          commentId,
          versionId,
          data: { pointer, body, severity },
        })
        return getThread(id, q)
      })
    },

    reply: (threadId, { author, authorId, color, body, actor = null }) =>
      db.tx(async (q) => {
        const t = await q.get('SELECT document_id FROM threads WHERE id = ?', [threadId])
        if (!t) return null
        const commentId = await insertComment(q, threadId, author, color, body, authorId)
        await log(q, t.document_id, 'comment.add', actor ?? { name: author, id: authorId }, { threadId, commentId, data: { body } })
        await touchThread(q, threadId)
        return getThread(threadId, q)
      }),

    setStatus: (threadId, status, by, actor = null) =>
      db.tx(async (q) => {
        const t = await q.get('SELECT document_id, status FROM threads WHERE id = ?', [threadId])
        if (!t) return null
        await q.run('UPDATE threads SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?', [
          status,
          status === 'resolved' ? by : null,
          status === 'resolved' ? now() : null,
          now(),
          threadId,
        ])
        if (t.status !== status)
          await log(q, t.document_id, status === 'resolved' ? 'thread.resolve' : 'thread.reopen', actor ?? { name: by }, { threadId })
        return getThread(threadId, q)
      }),

    /** Marks a thread major (it blocks approval) or clears that; null clears. */
    setSeverity: (threadId, severity, actor = null) =>
      db.tx(async (q) => {
        const t = await q.get('SELECT document_id, severity FROM threads WHERE id = ?', [threadId])
        if (!t) return null
        if ((t.severity ?? null) !== severity) {
          await q.run('UPDATE threads SET severity = ?, updated_at = ? WHERE id = ?', [severity, now(), threadId])
          await log(q, t.document_id, 'thread.severity', actor, { threadId, data: { before: t.severity ?? null, after: severity } })
        }
        return getThread(threadId, q)
      }),

    moveThread: (threadId, pointer, actor = null) => db.tx((q) => moveThreadIn(q, threadId, pointer, actor)),

    // ---- lookups for access checks: which document does this id belong to?
    docOfVersion: async (id) => (await db.get('SELECT document_id FROM versions WHERE id = ?', [id]))?.document_id ?? null,
    docOfThread: async (id) => (await db.get('SELECT document_id FROM threads WHERE id = ?', [id]))?.document_id ?? null,
    docOfComment: async (id) =>
      (await db.get('SELECT t.document_id FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?', [id]))?.document_id ?? null,
    getComment: async (id) => (await db.get('SELECT * FROM comments WHERE id = ?', [id])) ?? null,

    // ---- secret links
    createShareLink: async (documentId, { role, label, expiresInDays, approver = false, email = null }, actor = null) => {
      // 24 random bytes = 192 bits: not guessable, so the link itself is the credential.
      const token = randomBytes(24).toString('base64url')
      const expires = expiresInDays ? new Date(Date.now() + expiresInDays * 86400000).toISOString() : null
      await db.run(
        'INSERT INTO share_links (token, document_id, role, label, created_at, expires_at, approver, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [token, documentId, role, label ?? null, now(), expires, approver ? 1 : 0, email],
      )
      await log(db, documentId, 'link.create', actor, {
        data: { role, label: label ?? null, approver: Boolean(approver), email, expiresAt: expires },
      })
      return db.get('SELECT * FROM share_links WHERE token = ?', [token])
    },
    listShareLinks: (documentId) =>
      db.all('SELECT * FROM share_links WHERE document_id = ? AND revoked_at IS NULL ORDER BY created_at DESC', [documentId]),
    revokeShareLink: async (token, actor = null) => {
      const l = await db.get('SELECT * FROM share_links WHERE token = ? AND revoked_at IS NULL', [token])
      if (!l) return false
      await db.run('UPDATE share_links SET revoked_at = ? WHERE token = ?', [now(), token])
      await log(db, l.document_id, 'link.revoke', actor, { data: { role: l.role, label: l.label, approver: Boolean(l.approver) } })
      return true
    },
    /** The link if it exists, is not revoked and has not expired; otherwise null. */
    activeShareLink: async (token) => {
      if (typeof token !== 'string' || !/^[\w-]{20,64}$/.test(token)) return null
      const l = await db.get('SELECT * FROM share_links WHERE token = ? AND revoked_at IS NULL', [token])
      if (!l || (l.expires_at && l.expires_at <= now())) return null
      return l
    },

    editComment: (commentId, body, actor = null) =>
      db.tx(async (q) => {
        const c = await q.get(
          'SELECT c.thread_id, c.body, t.document_id FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?',
          [commentId],
        )
        if (!c) return null
        if (c.body === body) return getThread(c.thread_id, q)
        await q.run('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?', [body, now(), commentId])
        await log(q, c.document_id, 'comment.edit', actor, { threadId: c.thread_id, commentId, data: { before: c.body, after: body } })
        await touchThread(q, c.thread_id)
        return getThread(c.thread_id, q)
      }),

    /** Deletes a comment; deleting a thread's last comment deletes the thread. Returns the thread or {deleted}. */
    deleteComment: (commentId, actor = null) =>
      db.tx(async (q) => {
        const c = await q.get(
          'SELECT c.thread_id, c.author, c.body, t.document_id FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?',
          [commentId],
        )
        if (!c) return null
        await q.run('DELETE FROM comments WHERE id = ?', [commentId])
        await log(q, c.document_id, 'comment.delete', actor, {
          threadId: c.thread_id,
          commentId,
          data: { author: c.author, before: c.body },
        })
        const left = (await q.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM comments WHERE thread_id = ?', [c.thread_id])).n
        if (left === 0) {
          await q.run('DELETE FROM threads WHERE id = ?', [c.thread_id])
          // A tombstone, so polling clients learn the thread is gone.
          await q.run('INSERT INTO deleted_threads (id, document_id, deleted_at) VALUES (?, ?, ?)', [c.thread_id, c.document_id, now()])
          return { deleted: c.thread_id, documentId: c.document_id }
        }
        await touchThread(q, c.thread_id)
        return getThread(c.thread_id, q)
      }),

    // ---- history
    /** History of a review, oldest first; with threadId, only that thread's events. */
    listEvents: async (documentId, { threadId = null, limit = 500 } = {}) => {
      const rows = await db.all(
        `SELECT * FROM events WHERE document_id = ?${threadId ? ' AND thread_id = ?' : ''} ORDER BY seq DESC LIMIT ?`,
        threadId ? [documentId, threadId, limit] : [documentId, limit],
      )
      return rows.reverse().map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : null }))
    },

    // ---- approvals
    setRequiredApprovals: (documentId, n, actor = null) =>
      db.tx(async (q) => {
        const before = (await q.get('SELECT required_approvals FROM documents WHERE id = ?', [documentId]))?.required_approvals ?? 1
        await q.run('UPDATE documents SET required_approvals = ?, updated_at = ? WHERE id = ?', [n, now(), documentId])
        if (before !== n) await log(q, documentId, 'approval.required', actor, { data: { before, after: n } })
      }),
    /** Approvals of a version that have not been withdrawn, oldest first. */
    activeApprovals: (versionId) =>
      db.all('SELECT * FROM approvals WHERE version_id = ? AND withdrawn_at IS NULL ORDER BY at', [versionId]),
    /** Open threads marked major: these block approval. */
    openMajorThreads: async (documentId) =>
      (
        await db.get(
          `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM threads WHERE document_id = ? AND status = 'open' AND severity = 'major'`,
          [documentId],
        )
      ).n,
    approverLinks: (documentId) =>
      db.all(
        'SELECT token, label, expires_at FROM share_links WHERE document_id = ? AND approver = 1 AND revoked_at IS NULL ORDER BY created_at',
        [documentId],
      ),
    approve: (documentId, versionId, approver, name, actor = null, email = null) =>
      db.tx(async (q) => {
        await q.run('UPDATE documents SET updated_at = ? WHERE id = ?', [now(), documentId])
        const existing = await q.get('SELECT id FROM approvals WHERE version_id = ? AND approver = ? AND withdrawn_at IS NULL', [
          versionId,
          approver,
        ])
        if (existing) return false
        await q.run('INSERT INTO approvals (id, document_id, version_id, approver, name, at, email) VALUES (?, ?, ?, ?, ?, ?, ?)', [
          randomUUID(),
          documentId,
          versionId,
          approver,
          name,
          now(),
          email,
        ])
        await log(q, documentId, 'approval.approve', actor, { versionId, data: { name, ...(email ? { verifiedEmail: email } : {}) } })
        return true
      }),
    withdrawApproval: (documentId, versionId, approver, actor = null) =>
      db.tx(async (q) => {
        const changed = (
          await q.run('UPDATE approvals SET withdrawn_at = ? WHERE version_id = ? AND approver = ? AND withdrawn_at IS NULL', [
            now(),
            versionId,
            approver,
          ])
        ).changes
        if (!changed) return false
        await q.run('UPDATE documents SET updated_at = ? WHERE id = ?', [now(), documentId])
        await log(q, documentId, 'approval.withdraw', actor, { versionId })
        return true
      }),

    // ---- email codes
    /** Codes sent for a link since `since` (for the rate limit). */
    codesSince: async (token, since) =>
      (await db.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM email_codes WHERE link_token = ? AND created_at > ?', [token, since])).n,
    saveCode: (token, email, codeHash, expiresAt) =>
      db.run('INSERT INTO email_codes (id, link_token, email, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)', [
        randomUUID(),
        token,
        email,
        codeHash,
        now(),
        expiresAt,
      ]),
    /** The newest code of a link (only the newest counts), or null. */
    latestCode: async (token) =>
      (await db.get('SELECT * FROM email_codes WHERE link_token = ? ORDER BY created_at DESC, id LIMIT 1', [token])) ?? null,
    countCodeAttempt: (id) => db.run('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?', [id]),
    useCode: (id) => db.run('UPDATE email_codes SET used_at = ? WHERE id = ?', [now(), id]),
    logEvent: (documentId, action, actor, extra) => log(db, documentId, action, actor, extra),

    // ---- live updates by polling
    /** Records that a user has the document open; returns who else has it open now. */
    heartbeat: async (documentId, user) => {
      if (user?.id) {
        await db.run(
          `INSERT INTO presence (document_id, user_id, name, color, pointer, seen_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (document_id, user_id) DO UPDATE SET name = excluded.name, color = excluded.color, pointer = excluded.pointer, seen_at = excluded.seen_at`,
          [
            documentId,
            String(user.id).slice(0, 64),
            String(user.name ?? 'Anonymous').slice(0, 80),
            String(user.color ?? '#888').slice(0, 20),
            typeof user.pointer === 'string' ? user.pointer : null,
            now(),
          ],
        )
      }
      const fresh = new Date(Date.now() - 15000).toISOString()
      return db.all('SELECT user_id AS id, name, color, pointer FROM presence WHERE document_id = ? AND seen_at > ? ORDER BY name', [
        documentId,
        fresh,
      ])
    },
    deletedSince: async (documentId, since) =>
      (await db.all('SELECT id FROM deleted_threads WHERE document_id = ? AND deleted_at > ?', [documentId, since])).map((r) => r.id),
    documentUpdatedAt: async (documentId) =>
      (await db.get('SELECT updated_at FROM documents WHERE id = ?', [documentId]))?.updated_at ?? null,
  }
}

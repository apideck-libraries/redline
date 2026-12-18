// Redline HTTP API. Runtime-neutral: the local Node server (server/index.js) and the Vercel
// function (api/[...path].js) both call handleApi(req, res) with Node request/response objects.
// Live updates are by polling (POST /api/documents/:id/poll), so nothing needs a long-lived socket.

import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { exportAnnotatedYaml, exportMarkdown, extractInlineComments, indexSpec, safeDecode } from '../shared/spec.js'
import { mockRequest } from '../shared/mock.js'
import { AI_AUTHOR, anchorOf, findingText, reviewSpec } from './ai-review.js'
import { FetchError, fetchSpec } from './fetch-url.js'
import { maskEmail, sendMail as resendMail } from './mail.js'

const MAX_BODY = 25 * 1024 * 1024
const PORTMAN_WORKER = fileURLToPath(new URL('./portman-worker.mjs', import.meta.url))
// Never runs: a static reference so the Vercel bundler traces the worker and its dependencies.
if (process.env.REDLINE_TRACE_ONLY === 'never') await import('./portman-worker.mjs')

/**
 * A copy of the spec with every external $ref replaced by an empty schema. Portman resolves a $ref
 * that is a file path or a URL, and puts what it finds into the collection, which any view guest
 * may download: a spec could otherwise read files on the server (the owner key) or reach internal URLs.
 */
export function localRefsOnly(node) {
  if (Array.isArray(node)) return node.map(localRefsOnly)
  if (!node || typeof node !== 'object') return node
  if (typeof node.$ref === 'string' && !node.$ref.startsWith('#')) return {}
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, localRefsOnly(v)]))
}

// Each export is a Node process for a few seconds. A few at a time, so a burst cannot exhaust the host.
const PORTMAN_MAX = 2
let portmanRunning = 0

/** Portman, in a child process with its own temp dir: a Postman collection with contract tests. */
async function portmanCollection(data, { baseUrl, name, share }) {
  if (portmanRunning >= PORTMAN_MAX) throw new HttpError(429, 'Busy exporting; try again in a few seconds')
  portmanRunning++
  const dir = await mkdtemp(`${tmpdir()}/redline-portman-`)
  try {
    await writeFile(`${dir}/spec.json`, JSON.stringify(localRefsOnly(data)))
    await new Promise((resolve, reject) =>
      execFile(
        process.execPath,
        [PORTMAN_WORKER, 'spec.json', 'out.json', baseUrl, name, share ?? ''],
        // No inherited environment: the child must never see the database URL or the owner key.
        { cwd: dir, timeout: 50_000, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH ?? '', HOME: dir, NODE_ENV: 'production' } },
        (err, stdout, stderr) =>
          err ? reject(new Error(`Portman failed: ${(stderr || stdout || err.message).slice(-500)}`)) : resolve(undefined),
      ),
    )
    return await readFile(`${dir}/out.json`, 'utf8')
  } finally {
    portmanRunning--
    await rm(dir, { recursive: true, force: true })
  }
}

// Response headers a spec may not set through the mock: they act on the app itself (cookies, policies,
// transport) rather than describe the API. Values must be plain header text.
const MOCK_HEADER_DENY =
  /^(set-cookie2?|content-security-policy(-report-only)?|clear-site-data|strict-transport-security|access-control-.*|refresh|content-length|transfer-encoding|connection|keep-alive|upgrade|trailer|content-encoding|x-frame-options|cross-origin-.*|permissions-policy|service-worker-allowed)$/i
const mockHeaderAllowed = (name, value) =>
  /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) && !MOCK_HEADER_DENY.test(name) && !/[\r\n\0]/.test(String(value))

const originOf = (req, publicUrl) =>
  publicUrl ??
  `${req.headers['x-forwarded-proto']?.split(',')[0] ?? (req.socket?.encrypted ? 'https' : 'http')}://${req.headers['x-forwarded-host'] ?? req.headers.host}`
export const OWNER_COOKIE = 'redline_owner'
const LOCAL_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A request straight from this machine, not relayed by a tunnel or proxy (they set forwarding headers). */
function isLocalRequest(req) {
  if (!LOCAL_ADDRS.has(req.socket?.remoteAddress)) return false
  if (req.headers['x-forwarded-for'] || req.headers['forwarded'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip'])
    return false
  const host = (req.headers.host ?? '').replace(/:\d+$/, '')
  return LOCAL_HOSTS.has(host)
}

function cookieValue(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return safeDecode(v.join('='))
  }
  return undefined
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * @param {object} o
 * @param {object} o.store         from openDb()
 * @param {string} o.ownerKey      the owner secret; the owner cookie holds it
 * @param {boolean} o.localOwner   grant the owner cookie to a browser on this machine (local server only)
 * @param {boolean} o.secureCookie mark cookies Secure (HTTPS deployments)
 * @param {() => string|null} [o.publicUrl] base URL for share links, when it differs from the browser's
 */
export function createApp({
  store,
  ownerKey,
  localOwner = false,
  secureCookie = false,
  publicUrl = () => null,
  // The AI reviewer: null when no Anthropic key is configured (the button then explains why it is off).
  aiReviewer = process.env.ANTHROPIC_API_KEY ? reviewSpec : null,
  // Keeps work alive after the response: waitUntil on Vercel, a plain promise elsewhere.
  background = (promise) => void promise,
  // Fetches a spec from a public URL for the upload dialog (replaced in tests).
  fetchUrl = fetchSpec,
  // Sends the approval codes (replaced in tests).
  sendMail = resendMail,
}) {
  if (!ownerKey || ownerKey.length < 16) throw new Error('Owner key missing or shorter than 16 characters')
  const ownerBuf = Buffer.from(ownerKey)
  const matchesOwner = (v) => {
    if (typeof v !== 'string') return false
    const b = Buffer.from(v)
    return b.length === ownerBuf.length && timingSafeEqual(b, ownerBuf)
  }
  const isOwner = (req) => matchesOwner(cookieValue(req, OWNER_COOKIE))
  const ownerCookie = (value, maxAge) =>
    `${OWNER_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`

  // ------------------------------------------------------------ http helpers

  const readJson = async (req) => {
    // Vercel's Node runtime may already have parsed the body.
    if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body
    if (typeof req.body === 'string') return parse(req.body)
    if (Buffer.isBuffer(req.body)) return parse(req.body.toString('utf8'))
    return new Promise((resolve, reject) => {
      let size = 0
      const chunks = []
      req.on('data', (c) => {
        size += c.length
        if (size > MAX_BODY) reject(new HttpError(413, 'Body too large'))
        else chunks.push(c)
      })
      req.on('end', () => {
        try {
          resolve(chunks.length ? parse(Buffer.concat(chunks).toString('utf8')) : {})
        } catch (e) {
          reject(e)
        }
      })
      req.on('error', reject)
    })
  }
  const parse = (s) => {
    try {
      return s ? JSON.parse(s) : {}
    } catch {
      throw new HttpError(400, 'Invalid JSON')
    }
  }
  // A handler returns a plain body (200), or reply(status, body) for anything else.
  class Reply {
    constructor(status, body) {
      this.status = status
      this.body = body
    }
  }
  const reply = (status, body) => new Reply(status, body)
  const send = (res, status, body) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  }
  const need = (v, msg) => {
    if (v === undefined || v === null || v === '') throw new HttpError(400, msg)
    return v
  }
  /** A spec source that parses to an object, with a bounded size and alias count; else a 400 naming why. */
  const specSource = (v) => {
    if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'source is required')
    const { data, errors } = indexSpec(v)
    if (errors.length || !data || typeof data !== 'object')
      throw new HttpError(422, `Not a valid YAML or JSON document: ${errors[0] ?? 'empty'}`)
    return v
  }
  const found = (v, what = 'Not found') => {
    if (!v) throw new HttpError(404, what)
    return v
  }
  const text = (v, field, max = 20000) => {
    if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${field} is required`)
    if (v.length > max) throw new HttpError(400, `${field} is too long`)
    return v.trim()
  }

  /** A colour is drawn into other people's pages as a CSS value: only plain hex, else none. */
  const colorOf = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v) ? v : null)
  /** A JSON Pointer into the spec ('' is the root). Bounded: it is stored and sent to every viewer. */
  const pointerOf = (v, required = false) => {
    if (typeof v !== 'string' || (v !== '' && !v.startsWith('/')) || v.length > 2000) {
      if (required) throw new HttpError(400, 'pointer must be a JSON Pointer of at most 2000 characters')
      return null
    }
    return v
  }

  // ------------------------------------------------------------ access

  // A person's id has a public part, stored on their comments and shown to everyone, and a
  // signature only their browser holds. The browser sends "<id>.<signature>" as x-redline-user;
  // a copied public id alone proves nothing, so nobody can edit someone else's comments.
  const idKey = createHmac('sha256', ownerKey).update('redline/user-id/v1').digest()
  const signature = (id) => createHmac('sha256', idKey).update(id).digest('base64url')
  const mintUserKey = () => {
    const id = randomBytes(12).toString('base64url')
    return `${id}.${signature(id)}`
  }
  /** The public id if the key is genuine, else null. */
  const userIdOf = (key) => {
    if (typeof key !== 'string' || key.length > 128) return null
    const [id, sig] = key.split('.')
    if (!id || !sig || !/^[\w-]{8,32}$/.test(id)) return null
    const want = Buffer.from(signature(id))
    const got = Buffer.from(sig)
    return want.length === got.length && timingSafeEqual(want, got) ? id : null
  }

  /** Who is asking: the owner, a secret-link guest, or nobody; and which person, if their key is genuine. */
  const who = async (req, url) => {
    const token = req.headers['x-redline-share'] ?? url.searchParams.get('share') ?? undefined
    return {
      owner: isOwner(req),
      link: token ? await store.activeShareLink(String(token)) : null,
      userId: userIdOf(req.headers['x-redline-user']),
    }
  }
  const ROLE_RANK = { view: 1, comment: 2 }
  /** Throws unless the caller may act on this document at this level ('owner', 'comment' or 'view'). */
  const allow = (ctx, documentId, level) => {
    if (ctx.owner) return
    if (level !== 'owner' && documentId && ctx.link && ctx.link.document_id === documentId && ROLE_RANK[ctx.link.role] >= ROLE_RANK[level])
      return
    // 404, not 403, for other documents: a link must not reveal what else exists.
    if (ctx.link && ctx.link.document_id !== documentId) throw new HttpError(404, 'Not found')
    throw new HttpError(ctx.link ? 403 : 401, ctx.link ? 'This link does not allow that' : 'Open this review through its link')
  }
  const mayEditComment = (ctx, comment) => ctx.owner || (ctx.userId && comment.author_id === ctx.userId)

  /**
   * Who did it, for the history: the name the browser reports (display only), its genuine user id,
   * and how the server let them in. A link's label is set by the owner, so it is the trusted part.
   */
  const actorOf = (req, ctx) => {
    let name = null
    try {
      const raw = req.headers['x-redline-name']
      if (typeof raw === 'string' && raw) name = decodeURIComponent(raw).trim().slice(0, 80) || null
    } catch {
      /* a malformed name is just left out */
    }
    const via = ctx.owner ? 'owner' : ctx.link ? `link:${ctx.link.label || ctx.link.role}` : 'system'
    return { name, id: ctx.userId ?? null, via }
  }

  // ------------------------------------------------------------ approvals
  // The owner names approvers by giving them an approver link; the owner may approve too.
  // An approval is for one version: a new version starts again at zero. Open threads marked
  // major block approval. A link approval is recorded under the link's label, not a typed name.

  // ---- email verification of approver links
  // An approver link that names an email approves only after its holder proves that inbox: a code
  // goes to the address, and a correct code gives this browser a pass for 30 days. The pass is
  // signed and bound to the link, the address and the browser's own signed id, so a forwarded
  // link (or a copied pass) cannot approve.
  const CODE_TTL_MS = 10 * 60_000
  const CODE_ATTEMPTS = 5
  const PASS_TTL_MS = 30 * 86400_000
  const verifyKey = createHmac('sha256', ownerKey).update('redline/email-verify/v1').digest()
  const mac = (s) => createHmac('sha256', verifyKey).update(s).digest('base64url')
  const sameMac = (a, b) => {
    const x = Buffer.from(String(a))
    const y = Buffer.from(String(b))
    return x.length === y.length && timingSafeEqual(x, y)
  }
  const passFor = (link, userId, exp) => `${exp}.${mac(`pass|${link.token}|${link.email}|${userId}|${exp}`)}`
  const hasPass = (req, ctx) => {
    const l = ctx.link
    if (!l?.email || !ctx.userId) return false
    const [exp, sig] = String(req.headers['x-redline-verified'] ?? '').split('.')
    if (!/^\d{10,16}$/.test(exp ?? '') || Number(exp) < Date.now()) return false
    return sameMac(passFor(l, ctx.userId, exp), `${exp}.${sig}`)
  }
  /** 'none' (no email on this link, or the owner), 'needed' or 'verified'. */
  const verificationOf = (req, ctx) =>
    ctx.owner || !ctx.link?.approver || !ctx.link.email ? 'none' : hasPass(req, ctx) ? 'verified' : 'needed'

  const approverKeyOf = (ctx) => (ctx.owner ? 'owner' : ctx.link?.approver && ctx.link.role === 'comment' ? `link:${ctx.link.token}` : null)
  const approvalState = async (documentId, ctx, req) => {
    const doc = found(await store.getDocument(documentId))
    const latest = doc.versions.at(-1)
    const required = doc.required_approvals ?? 1
    const [approvals, majorOpen, links] = await Promise.all([
      store.activeApprovals(latest.id),
      store.openMajorThreads(documentId),
      store.approverLinks(documentId),
    ])
    const mine = approverKeyOf(ctx)
    const done = new Set(approvals.map((a) => a.approver))
    return {
      versionId: latest.id,
      versionNumber: latest.number,
      required,
      approvals: approvals.map((a) => ({
        name: a.name,
        at: a.at,
        byOwner: a.approver === 'owner',
        mine: a.approver === mine,
        verified: Boolean(a.email),
      })),
      pending: links.filter((l) => !done.has(`link:${l.token}`)).map((l) => l.label || 'Unnamed approver'),
      majorOpen,
      canApprove: Boolean(mine),
      approvedByMe: Boolean(mine && done.has(mine)),
      verification: req ? verificationOf(req, ctx) : 'none',
      verifyEmail: !ctx.owner && ctx.link?.approver && ctx.link.email ? maskEmail(ctx.link.email) : null,
      state: majorOpen > 0 ? 'blocked' : approvals.length >= required ? 'approved' : 'pending',
    }
  }

  /** History as a guest may see it: no share-link events, and no old text of edited or deleted comments. */
  const historyFor = (events, ctx) =>
    ctx.owner
      ? events
      : events
          .filter((e) => !e.action.startsWith('link.'))
          .map((e) => ({
            ...e,
            actor_via: e.actor_via?.startsWith('link:') ? 'link' : e.actor_via,
            data:
              (e.action === 'comment.edit' || e.action === 'comment.delete') && e.data
                ? { ...e.data, before: undefined }
                : e.data?.verifiedEmail
                  ? { ...e.data, verifiedEmail: maskEmail(e.data.verifiedEmail) }
                  : e.data,
          }))

  // ------------------------------------------------------------ routes
  // Each route: [method, path, access level, document resolver, handler]. The resolver maps the
  // path ids to the document the request touches, so one check covers every route.

  const byDoc = async ([id]) => id
  const byVersion = ([id]) => store.docOfVersion(id)
  const byThread = ([id]) => store.docOfThread(id)
  const byComment = ([id]) => store.docOfComment(id)
  const none = async () => null

  /** One AI review run: ask Claude, then post each finding as a thread by Claude on its node. */
  async function runAiReview(run, version) {
    try {
      const index = indexSpec(version.source)
      const threads = (await store.listThreads(version.document_id)).filter((t) => t.status === 'open')
      const existing = threads.map((t) => ({ line: t.line ?? null, pointer: t.pointer, body: t.comments[0]?.body ?? '' }))
      const findings = await aiReviewer({ source: version.source, existing })
      let posted = 0
      for (const f of findings) {
        const pointer = anchorOf(index.data, index.lineStartPointer[f.line] ?? index.lineToPointer[f.line] ?? '')
        const t = await store.createThread({
          documentId: version.document_id,
          versionId: version.id,
          pointer,
          author: AI_AUTHOR.name,
          authorId: AI_AUTHOR.id,
          color: AI_AUTHOR.color,
          body: findingText(f),
          severity: f.severity === 'major' ? 'major' : null,
          actor: { name: AI_AUTHOR.name, id: AI_AUTHOR.id, via: 'ai' },
        })
        if (t) posted++
      }
      await store.finishAiReview(run.id, { findings: posted })
    } catch (e) {
      await store.finishAiReview(run.id, { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) })
    }
  }

  // Parsed specs for the mock, by version id. Versions never change, so the cache never goes stale.
  const parsed = new Map()
  const specOf = async (documentId, which) => {
    const doc = await store.getDocument(documentId)
    if (!doc) return null
    const meta = which === 'latest' ? doc.versions.at(-1) : doc.versions.find((v) => String(v.number) === which.replace(/^v/i, ''))
    if (!meta) return null
    if (!parsed.has(meta.id)) {
      if (parsed.size > 50) parsed.delete(parsed.keys().next().value)
      parsed.set(meta.id, indexSpec((await store.getVersion(meta.id)).source).data)
    }
    return { spec: parsed.get(meta.id), version: meta.number }
  }
  const POSTMAN_LABEL = 'Postman collection (mock access)'
  const postmanLink = async (documentId) => {
    const now = new Date().toISOString()
    const existing = (await store.listShareLinks(documentId)).find(
      (l) => l.label === POSTMAN_LABEL && l.role === 'view' && (!l.expires_at || l.expires_at > now),
    )
    return (existing ?? (await store.createShareLink(documentId, { role: 'view', label: POSTMAN_LABEL }))).token
  }
  const MOCK_CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
    'access-control-expose-headers': 'x-redline-mock-operation, x-redline-mock-operation-id, x-redline-mock-notes, x-redline-mock-version',
  }

  const routes = [
    // Live mock: any method under /api/mock/<document>/<v2|latest>/<path of the API>.
    [
      '*',
      /^\/api\/mock\/([\w-]+)\/(latest|v?\d+)(\/.*)?$/,
      'view',
      byDoc,
      async (req, [id, which, rest], url, ctx, res) => {
        for (const [k, v] of Object.entries(MOCK_CORS)) res.setHeader(k, v)
        const found2 = found(await specOf(id, which), `No version ${which} in this review`)
        let body
        const type = String(req.headers['content-type'] ?? '')
        const hasBody =
          !['GET', 'HEAD'].includes(req.method) &&
          (Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] || req.body !== undefined)
        if (hasBody) {
          try {
            body = /json/i.test(type) || !type ? await readJson(req) : undefined
          } catch {
            return reply(400, { error: 'The request body is not valid JSON' })
          }
          if (
            body &&
            typeof body === 'object' &&
            !Array.isArray(body) &&
            Object.keys(body).length === 0 &&
            !Number(req.headers['content-length'] ?? 0)
          )
            body = undefined
        }
        const query = new URLSearchParams(url.searchParams)
        query.delete('share')
        const headers = Object.fromEntries(
          Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)]),
        )
        const out = mockRequest(found2.spec, { method: req.method, path: rest || '/', query, headers, body })
        query.delete('__code')
        res.setHeader('x-redline-mock-version', `v${found2.version}`)
        for (const [k, v] of Object.entries(out.headers)) if (v !== undefined && v !== '' && mockHeaderAllowed(k, v)) res.setHeader(k, v)
        // The mock answers on the app's own origin with content a spec author chose (HTML, SVG, …):
        // it must never run as a page there. A sandboxed, script-less document cannot touch the app.
        res.setHeader('content-security-policy', "sandbox; default-src 'none'")
        res.setHeader('x-content-type-options', 'nosniff')
        if (out.body === undefined) return { mockRaw: true, status: out.status, raw: '' }
        return {
          mockRaw: true,
          status: out.status,
          raw:
            typeof out.body === 'string' && !/json/.test(String(out.headers['content-type']))
              ? out.body
              : JSON.stringify(out.body, null, 2),
          type: out.headers['content-type'] ?? 'application/json',
        }
      },
    ],

    ['GET', /^\/api\/documents$/, 'owner', none, () => store.listDocuments()],

    [
      'POST',
      /^\/api\/documents$/,
      'owner',
      none,
      async (req, m, url, ctx) => {
        const b = await readJson(req)
        const doc = await store.createDocument({
          actor: actorOf(req, ctx),
          name: text(b.name, 'name', 200),
          source: specSource(b.source),
          filename: b.filename,
          label: b.label,
          createdBy: b.author,
          importComments: Boolean(b.importComments),
          includeAnonymous: Boolean(b.includeAnonymous),
        })
        return reply(201, doc)
      },
    ],

    ['GET', /^\/api\/documents\/([\w-]+)$/, 'view', byDoc, async (req, [id]) => found(await store.getDocument(id))],

    [
      'PATCH',
      /^\/api\/documents\/([\w-]+)$/,
      'owner',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        found(await store.getDocument(id))
        await store.renameDocument(id, text(b.name, 'name', 200), actorOf(req, ctx))
        return store.getDocument(id)
      },
    ],

    // The review's icon on cards and in the top bar: a small image as a data URL, or null to clear it.
    [
      'PUT',
      /^\/api\/documents\/([\w-]+)\/icon$/,
      'owner',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        found(await store.getDocument(id))
        const icon = b.icon ?? null
        if (
          icon !== null &&
          (typeof icon !== 'string' ||
            icon.length > 300_000 ||
            !/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(icon))
        ) {
          return reply(400, { error: 'icon must be a PNG, JPEG, WebP, GIF or SVG data URL under 200 KB' })
        }
        await store.setDocumentIcon(id, icon, actorOf(req, ctx))
        return store.getDocument(id)
      },
    ],

    [
      'DELETE',
      /^\/api\/documents\/([\w-]+)$/,
      'owner',
      byDoc,
      async (req, [id]) => {
        found(await store.getDocument(id))
        await store.deleteDocument(id)
        return reply(204, null)
      },
    ],

    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/versions$/,
      'owner',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        found(await store.getDocument(id))
        const v = await store.addVersion(id, {
          actor: actorOf(req, ctx),
          source: specSource(b.source),
          label: b.label,
          filename: b.filename,
          createdBy: b.author,
          importComments: Boolean(b.importComments),
          includeAnonymous: Boolean(b.includeAnonymous),
        })
        return reply(201, v)
      },
    ],

    ['GET', /^\/api\/versions\/([\w-]+)$/, 'view', byVersion, async (req, [id]) => found(await store.getVersion(id))],

    // Upload from a URL: the owner's browser cannot fetch most URLs itself (CORS), so the server does, safely.
    [
      'POST',
      /^\/api\/fetch-spec$/,
      'owner',
      none,
      async (req) => {
        const b = await readJson(req)
        try {
          return await fetchUrl(text(b.url, 'url', 2000))
        } catch (e) {
          if (e instanceof FetchError) throw new HttpError(400, e.message)
          throw e
        }
      },
    ],

    // AI review: owner only. Starts a run in the background; findings arrive as threads through the normal poll.
    ['GET', /^\/api\/versions\/([\w-]+)\/ai-review$/, 'owner', byVersion, async (req, [id]) => (await store.latestAiReview(id)) ?? null],
    [
      'POST',
      /^\/api\/versions\/([\w-]+)\/ai-review$/,
      'owner',
      byVersion,
      async (req, [id], url, ctx) => {
        if (!aiReviewer) throw new HttpError(503, 'AI review is not set up on this server (no ANTHROPIC_API_KEY)')
        const version = found(await store.getVersion(id))
        const last = await store.latestAiReview(id)
        if (last?.status === 'running' && Date.now() - Date.parse(last.started_at) < 15 * 60_000)
          throw new HttpError(409, 'An AI review of this version is already running')
        const run = await store.startAiReview(version.document_id, id, actorOf(req, ctx))
        background(runAiReview(run, version))
        return reply(202, run)
      },
    ],

    [
      'GET',
      /^\/api\/versions\/([\w-]+)\/export$/,
      'view',
      byVersion,
      async (req, [id], url, ctx) => {
        const version = found(await store.getVersion(id))
        const doc = await store.getDocument(version.document_id)
        if (url.searchParams.get('format') === 'postman') {
          // Points at this version's live mock, so the collection runs as downloaded. A guest's
          // collection carries their own link token. The owner's gets a view link of its own, labelled
          // so it shows in Share: revoking it there switches every downloaded collection off.
          const data = (await specOf(doc.id, `v${version.number}`))?.spec
          if (!data?.openapi) return reply(422, { error: 'Postman export needs an OpenAPI 3 document' })
          const raw = await portmanCollection(data, {
            baseUrl: `${originOf(req, publicUrl())}/api/mock/${doc.id}/v${version.number}`,
            name: `${doc.name} v${version.number} (contract tests)`,
            share: ctx.link?.token ?? (await postmanLink(doc.id)),
          })
          const base = (doc.name.replace(/[^\w.-]+/g, '-') || 'spec') + `-v${version.number}`
          return { raw, type: 'application/json; charset=utf-8', file: `${base}.postman_collection.json` }
        }
        const withResolved = url.searchParams.get('resolved') === '1'
        const all = await store.listThreads(version.document_id)
        const threads = all.filter((t) => withResolved || t.status === 'open')
        // Inline comments in this source that are also threads (imported from this or an earlier
        // version) are dropped and written back from the threads, so each appears once, with its replies.
        const key = (pointer, author, body) => `${pointer}\u0000${author}\u0000${body.replace(/\s+/g, ' ').trim()}`
        const known = new Set(all.map((t) => t.comments[0] && key(t.pointer, t.comments[0].author, t.comments[0].body)))
        const removeLines = new Set()
        for (const c of extractInlineComments(indexSpec(version.source), { includeAnonymous: true })) {
          if (known.has(key(c.pointer, c.author, c.body))) for (let l = c.startLine; l <= c.endLine; l++) removeLines.add(l)
        }
        const base = (doc.name.replace(/[^\w.-]+/g, '-') || 'spec') + `-v${version.number}`
        const format = url.searchParams.get('format') ?? 'yaml'
        if (format === 'md')
          return {
            raw: exportMarkdown(`${doc.name} v${version.number}`, version.source, threads),
            type: 'text/markdown; charset=utf-8',
            file: `${base}-review.md`,
          }
        return {
          raw: exportAnnotatedYaml(version.source, threads, { removeLines }),
          type: 'application/yaml; charset=utf-8',
          file: `${base}-review.yaml`,
        }
      },
    ],

    ['GET', /^\/api\/documents\/([\w-]+)\/threads$/, 'view', byDoc, (req, [id]) => store.listThreads(id)],

    // Live updates: say "I am here, looking at <pointer>", get everything that changed since `since`.
    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/poll$/,
      'view',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        const at = new Date().toISOString()
        // Overlap the window by a few seconds: the client merges by id, so a repeat costs nothing and a gap would lose a change.
        const sinceMs = typeof b.since === 'string' && b.since ? Date.parse(b.since) : null
        if (Number.isNaN(sinceMs)) return reply(400, { error: 'since must be an ISO date' })
        const since = sinceMs === null ? null : new Date(sinceMs - 5000).toISOString()
        // Presence only for a genuine person, under their own id; never an id the body claims.
        const user =
          ctx.userId && b.user && typeof b.user === 'object'
            ? {
                id: ctx.userId,
                name: typeof b.user.name === 'string' ? b.user.name.slice(0, 80) : 'Anonymous',
                color: colorOf(b.user.color),
                pointer: pointerOf(b.pointer),
              }
            : null
        const [presence, threads, deleted, documentUpdatedAt] = await Promise.all([
          store.heartbeat(id, user),
          since ? store.listThreads(id, since) : Promise.resolve(null),
          since ? store.deletedSince(id, since) : Promise.resolve([]),
          store.documentUpdatedAt(id),
        ])
        return { at, presence, threads, deleted, documentUpdatedAt }
      },
    ],

    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/threads$/,
      'comment',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        const t = found(
          await store.createThread({
            documentId: id,
            versionId: need(b.versionId, 'versionId is required'),
            pointer: pointerOf(b.pointer, true),
            author: text(b.author, 'author', 80),
            authorId: ctx.userId,
            color: colorOf(b.color),
            body: text(b.body, 'body'),
            actor: { ...actorOf(req, ctx), name: text(b.author, 'author', 80) },
          }),
          'Version not found',
        )
        return reply(201, t)
      },
    ],

    [
      'POST',
      /^\/api\/threads\/([\w-]+)\/replies$/,
      'comment',
      byThread,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        const t = found(
          await store.reply(id, {
            author: text(b.author, 'author', 80),
            authorId: ctx.userId,
            color: colorOf(b.color),
            body: text(b.body, 'body'),
            actor: { ...actorOf(req, ctx), name: text(b.author, 'author', 80) },
          }),
        )
        return reply(201, t)
      },
    ],

    [
      'PATCH',
      /^\/api\/threads\/([\w-]+)$/,
      'comment',
      byThread,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        found(await store.getThread(id))
        const actor = actorOf(req, ctx)
        let t = null
        if ('severity' in b) {
          if (b.severity !== null && b.severity !== 'major') throw new HttpError(400, 'severity must be major or null')
          t = await store.setSeverity(id, b.severity, actor)
        }
        if ('status' in b) {
          if (!['open', 'resolved'].includes(b.status)) throw new HttpError(400, 'status must be open or resolved')
          const by = typeof b.by === 'string' ? b.by.slice(0, 80) : null
          t = await store.setStatus(id, b.status, by, { ...actor, name: actor.name ?? by })
        }
        if (!t) throw new HttpError(400, 'Nothing to change: send status or severity')
        return t
      },
    ],

    [
      'PATCH',
      /^\/api\/comments\/([\w-]+)$/,
      'comment',
      byComment,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        if (!mayEditComment(ctx, found(await store.getComment(id)))) throw new HttpError(403, 'You can only edit your own comments')
        return found(await store.editComment(id, text(b.body, 'body'), actorOf(req, ctx)))
      },
    ],

    [
      'DELETE',
      /^\/api\/comments\/([\w-]+)$/,
      'comment',
      byComment,
      async (req, [id], url, ctx) => {
        if (!mayEditComment(ctx, found(await store.getComment(id)))) throw new HttpError(403, 'You can only delete your own comments')
        return found(await store.deleteComment(id, actorOf(req, ctx)))
      },
    ],

    // Who am I? Locally, grants the owner cookie to a browser on this machine. Describes a link otherwise.
    [
      'GET',
      /^\/api\/session$/,
      'public',
      none,
      async (req, m, url, ctx, res) => {
        let owner = ctx.owner
        if (!owner && localOwner && isLocalRequest(req)) {
          res.setHeader('set-cookie', ownerCookie(ownerKey, 31536000))
          owner = true
        }
        const l = ctx.link
        const doc = l ? await store.getDocument(l.document_id) : null
        return {
          owner,
          // Deployed servers have no "this machine": the owner signs in with the key instead.
          ownerSignIn: !localOwner,
          publicUrl: owner ? publicUrl() : null,
          aiReview: owner ? Boolean(aiReviewer) : undefined,
          link:
            l && doc
              ? { documentId: l.document_id, documentName: doc.name, role: l.role, approver: Boolean(l.approver), expiresAt: l.expires_at }
              : null,
          // A browser without a genuine key gets one here, once, and keeps it.
          userKey: ctx.userId ? undefined : mintUserKey(),
        }
      },
    ],

    // Owner sign-in with the owner key (deployed servers). A wrong key waits a little, against guessing.
    [
      'POST',
      /^\/api\/session\/owner$/,
      'public',
      none,
      async (req, m, url, ctx, res) => {
        const b = await readJson(req)
        if (!matchesOwner(b.key)) {
          await new Promise((r) => setTimeout(r, 800))
          throw new HttpError(401, 'That is not the owner key')
        }
        res.setHeader('set-cookie', ownerCookie(ownerKey, 31536000))
        return { owner: true }
      },
    ],

    [
      'DELETE',
      /^\/api\/session\/owner$/,
      'public',
      none,
      async (req, m, url, ctx, res) => {
        res.setHeader('set-cookie', ownerCookie('', 0))
        return reply(204, null)
      },
    ],

    // History: every change, who made it and when. Guests see it without link events or old comment text.
    [
      'GET',
      /^\/api\/documents\/([\w-]+)\/history$/,
      'view',
      byDoc,
      async (req, [id], url, ctx) => {
        const threadId = url.searchParams.get('thread')
        if (threadId && (await store.docOfThread(threadId)) !== id) throw new HttpError(404, 'Not found')
        return historyFor(await store.listEvents(id, { threadId }), ctx)
      },
    ],

    ['GET', /^\/api\/documents\/([\w-]+)\/approval$/, 'view', byDoc, (req, [id], url, ctx) => approvalState(id, ctx, req)],
    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/approval$/,
      'comment',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        const key = approverKeyOf(ctx)
        if (!key) throw new HttpError(403, 'Only the owner and approvers can approve')
        const state = await approvalState(id, ctx, req)
        if (state.verification === 'needed') throw new HttpError(403, `Confirm your email (${state.verifyEmail}) before you approve`)
        if (b.versionId !== state.versionId) throw new HttpError(409, `Only the latest version (v${state.versionNumber}) can be approved`)
        if (state.majorOpen > 0)
          throw new HttpError(409, `${state.majorOpen} open major thread${state.majorOpen === 1 ? '' : 's'} must be resolved first`)
        const actor = actorOf(req, ctx)
        // A link approval carries the label the owner gave the link, so it names the right person.
        const name = ctx.owner ? (actor.name ?? 'Owner') : ctx.link.label || 'Approver'
        await store.approve(id, state.versionId, key, name, { ...actor, name }, ctx.owner ? null : (ctx.link.email ?? null))
        return approvalState(id, ctx, req)
      },
    ],
    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/approval\/code$/,
      'comment',
      byDoc,
      async (req, [id], url, ctx) => {
        const l = ctx.link
        if (ctx.owner || !l?.approver || !l.email) throw new HttpError(400, 'This link has no email to confirm')
        if (!ctx.userId) throw new HttpError(400, 'Reload the page and try again')
        const hour = new Date(Date.now() - 3600_000).toISOString()
        if ((await store.codesSince(l.token, hour)) >= 5) throw new HttpError(429, 'Too many codes this hour. Try again later.')
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
        await store.saveCode(l.token, l.email, mac(`code|${l.token}|${code}`), new Date(Date.now() + CODE_TTL_MS).toISOString())
        const doc = found(await store.getDocument(id))
        try {
          await sendMail({
            to: l.email,
            subject: `${code} is your Redline approval code`,
            text: [
              `Your code is ${code}.`,
              '',
              `Enter it in Redline to confirm that you approve "${doc.name}" as ${l.label || 'approver'}.`,
              'The code expires in 10 minutes.',
              '',
              'You did not ask for this code? Then ignore this email. Nobody can approve for you without it.',
            ].join('\n'),
          })
        } catch {
          throw new HttpError(502, 'The email could not be sent. Try again in a minute.')
        }
        return { sentTo: maskEmail(l.email), expiresInMinutes: CODE_TTL_MS / 60_000 }
      },
    ],
    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/approval\/verify$/,
      'comment',
      byDoc,
      async (req, [id], url, ctx) => {
        const l = ctx.link
        if (ctx.owner || !l?.approver || !l.email) throw new HttpError(400, 'This link has no email to confirm')
        if (!ctx.userId) throw new HttpError(400, 'Reload the page and try again')
        const b = await readJson(req)
        const code = String(b.code ?? '').replace(/\s/g, '')
        const c = await store.latestCode(l.token)
        if (!c || c.used_at || c.email !== l.email || Date.parse(c.expires_at) < Date.now())
          throw new HttpError(400, 'The code expired or was used. Ask for a new one.')
        if (c.attempts >= CODE_ATTEMPTS) throw new HttpError(429, 'Too many wrong tries. Ask for a new code.')
        if (!/^\d{6}$/.test(code) || !sameMac(mac(`code|${l.token}|${code}`), c.code_hash)) {
          await store.countCodeAttempt(c.id)
          const left = CODE_ATTEMPTS - c.attempts - 1
          throw new HttpError(
            400,
            left > 0 ? `Wrong code. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Wrong code. Ask for a new one.',
          )
        }
        await store.useCode(c.id)
        await store.logEvent(id, 'approval.verify', actorOf(req, ctx), { data: { verifiedEmail: l.email } })
        const exp = Date.now() + PASS_TTL_MS
        return { pass: passFor(l, ctx.userId, exp), expiresAt: new Date(exp).toISOString() }
      },
    ],
    [
      'DELETE',
      /^\/api\/documents\/([\w-]+)\/approval$/,
      'comment',
      byDoc,
      async (req, [id], url, ctx) => {
        const key = approverKeyOf(ctx)
        if (!key) throw new HttpError(403, 'Only the owner and approvers can approve')
        const state = await approvalState(id, ctx, req)
        // Withdrawing speaks for the approver as much as approving does: a forwarded link must not undo it.
        if (state.verification === 'needed') throw new HttpError(403, `Confirm your email (${state.verifyEmail}) before you withdraw`)
        await store.withdrawApproval(id, state.versionId, key, actorOf(req, ctx))
        return approvalState(id, ctx, req)
      },
    ],
    [
      'PUT',
      /^\/api\/documents\/([\w-]+)\/approval\/settings$/,
      'owner',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        const n = Number(b.required)
        if (!Number.isInteger(n) || n < 1 || n > 10) throw new HttpError(400, 'required must be a whole number from 1 to 10')
        found(await store.getDocument(id))
        await store.setRequiredApprovals(id, n, actorOf(req, ctx))
        return approvalState(id, ctx, req)
      },
    ],

    ['GET', /^\/api\/documents\/([\w-]+)\/links$/, 'owner', byDoc, (req, [id]) => store.listShareLinks(id)],

    // The token a curl or Postman call outside the browser uses for the mock: the owner's cookie
    // cannot travel, so it is a view link of its own, listed in Share where it can be revoked.
    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/mock-link$/,
      'owner',
      byDoc,
      async (req, [id]) => {
        found(await store.getDocument(id))
        return { token: await postmanLink(id) }
      },
    ],

    [
      'POST',
      /^\/api\/documents\/([\w-]+)\/links$/,
      'owner',
      byDoc,
      async (req, [id], url, ctx) => {
        const b = await readJson(req)
        found(await store.getDocument(id))
        if (b.approver && b.role !== 'comment') throw new HttpError(400, 'Only a comment link can approve')
        const email = typeof b.email === 'string' && b.email.trim() ? b.email.trim().toLowerCase() : null
        if (email && (!b.approver || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200))
          throw new HttpError(400, b.approver ? 'That email address is not valid' : 'Only an approver link takes an email')
        if (b.approver && !email) throw new HttpError(400, "An approver link needs the approver's email address")
        if (b.approver && !(typeof b.label === 'string' && b.label.trim()))
          throw new HttpError(400, "An approver link needs the approver's name")
        if (!['comment', 'view'].includes(b.role)) throw new HttpError(400, 'role must be comment or view')
        const days = b.expiresInDays === null || b.expiresInDays === undefined ? null : Number(b.expiresInDays)
        if (days !== null && !(days > 0 && days <= 3650)) throw new HttpError(400, 'expiresInDays must be between 1 and 3650')
        return reply(
          201,
          await store.createShareLink(
            id,
            {
              role: b.role,
              label: typeof b.label === 'string' ? b.label.trim().slice(0, 100) || null : null,
              expiresInDays: days,
              approver: Boolean(b.approver),
              email,
            },
            actorOf(req, ctx),
          ),
        )
      },
    ],

    [
      'DELETE',
      /^\/api\/links\/([\w-]+)$/,
      'owner',
      none,
      async (req, [token], url, ctx) => {
        if (!(await store.revokeShareLink(token, actorOf(req, ctx)))) throw new HttpError(404, 'No such link')
        // Takes effect on the guest's next poll (within a few seconds): their requests now get 401.
        return reply(204, null)
      },
    ],
  ]

  async function handleApi(req, res) {
    const url = new URL(req.url, 'http://localhost')
    // CORS preflight for the mock. Browsers send it without credentials or custom headers, so it is
    // answered before the access check; it reveals nothing and the real request is still checked.
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] && url.pathname.startsWith('/api/mock/')) {
      res.statusCode = 204
      for (const [k, v] of Object.entries(MOCK_CORS)) res.setHeader(k, v)
      res.setHeader('access-control-max-age', '600')
      return res.end()
    }
    for (const [method, re, level, docOf, fn] of routes) {
      const m = url.pathname.match(re)
      if (!m || (method !== '*' && req.method !== method)) continue
      try {
        const ctx = await who(req, url)
        if (level !== 'public') {
          const documentId = await docOf(m.slice(1))
          // An id that resolves to no document is a 404, for the owner and for guests.
          if (docOf !== none && !documentId) throw new HttpError(404, 'Not found')
          allow(ctx, documentId, level)
        }
        let out = await fn(req, m.slice(1), url, ctx, res)
        let status = 200
        if (out instanceof Reply) ({ status, body: out } = out)
        if (out?.mockRaw) {
          res.statusCode = out.status
          if (out.type) res.setHeader('content-type', out.type)
          res.setHeader('cache-control', 'no-store')
          return res.end(req.method === 'HEAD' ? undefined : out.raw)
        }
        if (out?.raw !== undefined) {
          res.statusCode = 200
          res.setHeader('content-type', out.type)
          res.setHeader('content-disposition', `attachment; filename="${out.file}"`)
          return res.end(out.raw)
        }
        if (status === 204) {
          res.statusCode = 204
          return res.end()
        }
        return send(res, status, out)
      } catch (e) {
        const status = e.status ?? 500
        if (status === 500) process.stderr.write(`[redline] ${e.stack}\n`)
        return send(res, status, { error: status === 500 ? 'Server error' : e.message })
      }
    }
    return send(res, 404, { error: 'No such route' })
  }

  return { handleApi, store }
}

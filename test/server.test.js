import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createLocalApp } from '../server/index.js'

const SPEC = `openapi: 3.0.0\ninfo:\n  title: T\n  version: '1'\npaths:\n  /a:\n    # apideck: rename this\n    get:\n      responses: {}\n`

async function withServer(fn, options = {}) {
  const app = await createLocalApp({ dbFile: ':memory:', url: process.env.TEST_DATABASE_URL, aiReviewer: null, ...options })
  const server = http.createServer((req, res) => app.handleApi(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  // headers: extra request headers. A guest is simulated as a request relayed by a tunnel.
  const raw = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    return {
      status: res.status,
      headers: res.headers,
      body: res.headers.get('content-type')?.includes('json') && text ? JSON.parse(text) : text,
    }
  }
  const session = await raw('GET', '/api/session')
  const cookie = session.headers.get('set-cookie').split(';')[0]
  // One server-issued user key per test person, as a browser would keep it.
  const keys = new Map([['gj', session.body.userKey]])
  const keyOf = async (person) => {
    if (!keys.has(person)) keys.set(person, (await raw('GET', '/api/session', null, { 'x-forwarded-for': '203.0.113.9' })).body.userKey)
    return keys.get(person)
  }
  const call = async (method, path, body) => raw(method, path, body, { cookie, 'x-redline-user': await keyOf('gj') })
  call.guest =
    (token, person = 'guest-1', extra = {}) =>
    async (method, path, body) =>
      raw(method, path, body, {
        'x-forwarded-for': '203.0.113.9',
        ...(token ? { 'x-redline-share': token } : {}),
        'x-redline-user': await keyOf(person),
        ...extra,
      })
  /** The public id the server stores for a test person. */
  call.idOf = async (person) => (await keyOf(person)).split('.')[0]
  call.raw = raw
  call.base = base
  try {
    await fn(call)
  } finally {
    server.close()
    await app.store.end?.()
  }
}

test('create, import, comment, reply, resolve, version, export', () =>
  withServer(async (call) => {
    const created = await call('POST', '/api/documents', { name: 'T', source: SPEC, author: 'GJ', importComments: true })
    assert.equal(created.status, 201)
    assert.equal(created.body.version.imported, 1)
    const docId = created.body.id
    const v1 = created.body.version.id

    let threads = (await call('GET', `/api/documents/${docId}/threads`)).body
    assert.equal(threads.length, 1)
    assert.equal(threads[0].pointer, '/paths/~1a/get')
    assert.equal(threads[0].comments[0].author, 'apideck')

    const t = await call('POST', `/api/documents/${docId}/threads`, {
      versionId: v1,
      pointer: '/info/title',
      author: 'GJ',
      body: 'Better title',
    })
    assert.equal(t.status, 201)
    assert.equal(t.body.line, 3)
    const r = await call('POST', `/api/threads/${t.body.id}/replies`, { author: 'apideck', body: 'Agreed' })
    assert.equal(r.body.comments.length, 2)
    const resolved = await call('PATCH', `/api/threads/${t.body.id}`, { status: 'resolved', by: 'GJ' })
    assert.equal(resolved.body.status, 'resolved')

    assert.equal(
      (await call('POST', `/api/documents/${docId}/threads`, { versionId: v1, pointer: '/x', author: 'GJ', body: '  ' })).status,
      400,
    )
    assert.equal((await call('POST', `/api/documents/${docId}/versions`, { source: 'a: [', author: 'GJ' })).status, 422)

    const v2 = await call('POST', `/api/documents/${docId}/versions`, {
      source: SPEC.replace('title: T', 'title: T2').replace('    # apideck: rename this\n', ''),
      author: 'GJ',
    })
    assert.equal(v2.status, 201, JSON.stringify(v2.body))
    assert.equal(v2.body.number, 2)

    const yaml1 = await call('GET', `/api/versions/${v1}/export?format=yaml`)
    assert.equal((yaml1.body.match(/# apideck: rename this/g) ?? []).length, 1, 'imported comment written once, not duplicated')
    assert.doesNotMatch(yaml1.body, /Better title/, 'resolved threads left out by default')
    const yaml2 = await call('GET', `/api/versions/${v2.body.id}/export?format=yaml&resolved=1`)
    assert.match(yaml2.body, /# \[resolved\] GJ: Better title\n {2}# re apideck: Agreed\n {2}title: T2/)
    const md = await call('GET', `/api/versions/${v2.body.id}/export?format=md&resolved=1`)
    assert.match(md.body, /## info › title/)

    const del = await call('DELETE', `/api/comments/${threads[0].comments[0].id}`)
    assert.equal(del.body.deleted, threads[0].id)
    threads = (await call('GET', `/api/documents/${docId}/threads`)).body
    assert.equal(threads.length, 1)
    assert.equal((await call('GET', '/api/documents')).body[0].open_threads, 0)
  }))

test('re-uploading a draft that still has old inline comments does not duplicate them', () =>
  withServer(async (call) => {
    const d = await call('POST', '/api/documents', { name: 'T', source: SPEC, author: 'GJ', importComments: true })
    const next = SPEC.replace(
      'responses: {}',
      'responses: {}\n      # gj: new point\n      summary: x\n      # apideck: rename this\n      description: y',
    )
    const v2 = await call('POST', `/api/documents/${d.body.id}/versions`, { source: next, author: 'GJ', importComments: true })
    assert.deepEqual([v2.body.imported, v2.body.skipped], [2, 1], 'same note on another node is a new comment')
    assert.equal((await call('GET', `/api/documents/${d.body.id}/threads`)).body.length, 3)
  }))

test('exporting a later version does not repeat comments imported from an earlier one', () =>
  withServer(async (call) => {
    const d = await call('POST', '/api/documents', { name: 'T', source: SPEC, author: 'GJ', importComments: true })
    const v2 = await call('POST', `/api/documents/${d.body.id}/versions`, {
      source: SPEC.replace('title: T', 'title: U'),
      author: 'GJ',
      importComments: true,
    })
    const out = await call('GET', `/api/versions/${v2.body.id}/export?format=yaml`)
    assert.equal((out.body.match(/# apideck: rename this/g) ?? []).length, 1)
  }))

test('secret links: guests reach only their review, at their role', () =>
  withServer(async (call) => {
    const a = (await call('POST', '/api/documents', { name: 'A', source: SPEC, author: 'GJ', importComments: true })).body
    const b = (await call('POST', '/api/documents', { name: 'B', source: SPEC, author: 'GJ' })).body
    const nobody = call.guest(null)

    // Without a link, a relayed request gets nothing, and never the owner cookie.
    assert.equal((await nobody('GET', '/api/documents')).status, 401)
    const s0 = await nobody('GET', '/api/session')
    assert.equal(s0.body.owner, false)
    assert.equal(s0.headers.get('set-cookie'), null)
    // A tunnel that forwards the public host name but no forwarding header: still not the owner.
    const viaHost = await new Promise((resolve, reject) => {
      const r = http.request(call.base + '/api/session', { headers: { host: 'redline.example.com' } }, (res) => {
        let d = ''
        res.on('data', (c) => (d += c)).on('end', () => resolve({ cookie: res.headers['set-cookie'], body: JSON.parse(d) }))
      })
      r.on('error', reject)
      r.end()
    })
    assert.deepEqual([viaHost.body.owner, viaHost.cookie], [false, undefined])

    const view = (await call('POST', `/api/documents/${a.id}/links`, { role: 'view', label: 'Kumaran' })).body
    const comment = (await call('POST', `/api/documents/${a.id}/links`, { role: 'comment', expiresInDays: 7 })).body
    assert.match(view.token, /^[\w-]{32}$/)

    const viewer = call.guest(view.token)
    const s1 = (await viewer('GET', '/api/session')).body
    assert.deepEqual([s1.owner, s1.link.documentId, s1.link.role], [false, a.id, 'view'])
    assert.equal((await viewer('GET', `/api/documents/${a.id}/threads`)).status, 200)
    assert.equal((await viewer('GET', `/api/versions/${a.version.id}/export?format=md&share=${view.token}`)).status, 200)
    assert.equal(
      (await viewer('POST', `/api/documents/${a.id}/threads`, { versionId: a.version.id, pointer: '/info', author: 'K', body: 'x' }))
        .status,
      403,
    )
    assert.equal((await viewer('GET', `/api/documents/${b.id}`)).status, 404, 'other reviews do not exist for a guest')
    assert.equal((await viewer('GET', `/api/versions/${b.version.id}`)).status, 404)
    assert.equal((await viewer('GET', '/api/documents')).status, 404)

    const commenter = call.guest(comment.token, 'browser-k')
    const t = await commenter('POST', `/api/documents/${a.id}/threads`, {
      versionId: a.version.id,
      pointer: '/info',
      author: 'K',
      body: 'from a guest',
    })
    assert.equal(t.status, 201)
    assert.equal(t.body.comments[0].author_id, await call.idOf('browser-k'))

    // A copied public id is not enough: without the signature the server does not know who you are.
    const forged = await call.raw(
      'PATCH',
      `/api/comments/${t.body.comments[0].id}`,
      { body: 'forged' },
      {
        'x-forwarded-for': '203.0.113.9',
        'x-redline-share': comment.token,
        'x-redline-user': `${await call.idOf('browser-k')}.forged-signature`,
      },
    )
    assert.equal(forged.status, 403, 'a forged user key cannot edit')
    assert.equal((await commenter('PATCH', `/api/threads/${t.body.id}`, { status: 'resolved', by: 'K' })).status, 200)
    assert.equal((await commenter('POST', `/api/documents/${a.id}/versions`, { source: SPEC, author: 'K' })).status, 403)
    assert.equal((await commenter('POST', `/api/documents/${a.id}/links`, { role: 'comment' })).status, 403)
    assert.equal((await commenter('PATCH', `/api/documents/${a.id}`, { name: 'hijack' })).status, 403)

    // Guests edit and delete only their own comments; the owner can moderate.
    const apideckComment = (await call('GET', `/api/documents/${a.id}/threads`)).body.find((x) => x.comments[0].author === 'apideck')
      .comments[0]
    assert.equal((await commenter('PATCH', `/api/comments/${apideckComment.id}`, { body: 'edited' })).status, 403)
    assert.equal((await call.guest(comment.token, 'browser-other')('DELETE', `/api/comments/${t.body.comments[0].id}`)).status, 403)
    assert.equal((await commenter('PATCH', `/api/comments/${t.body.comments[0].id}`, { body: 'fixed typo' })).status, 200)
    assert.equal((await call('DELETE', `/api/comments/${apideckComment.id}`)).status, 200)

    // Revoke: the link stops working at once.
    assert.equal((await call('DELETE', `/api/links/${comment.token}`)).status, 204)
    assert.equal((await commenter('GET', `/api/documents/${a.id}/threads`)).status, 401)
    assert.equal((await commenter('GET', '/api/session')).body.link, null)
    assert.deepEqual(
      (await call('GET', `/api/documents/${a.id}/links`)).body.map((l) => l.token),
      [view.token],
    )
    assert.equal((await call('POST', `/api/documents/${a.id}/links`, { role: 'admin' })).status, 400)
  }))

test('secret links: an expired link does not work', () =>
  withServer(async (call) => {
    const a = (await call('POST', '/api/documents', { name: 'A', source: SPEC, author: 'GJ' })).body
    const l = (await call('POST', `/api/documents/${a.id}/links`, { role: 'view', expiresInDays: 0.000001 })).body
    await new Promise((r) => setTimeout(r, 300))
    assert.equal((await call.guest(l.token)('GET', `/api/documents/${a.id}`)).status, 401)
  }))

test('live updates by polling: changes, deletions, presence, revocation', () =>
  withServer(async (call) => {
    const a = (await call('POST', '/api/documents', { name: 'A', source: SPEC, author: 'GJ', importComments: true })).body
    const first = await call('POST', `/api/documents/${a.id}/poll`, { user: { id: 'gj', name: 'GJ', color: '#00f' }, pointer: '/paths' })
    assert.equal(first.status, 200)
    assert.equal(first.body.threads, null, 'the first poll only sets the cursor')
    assert.deepEqual(
      first.body.presence.map((p) => [p.name, p.pointer]),
      [['GJ', '/paths']],
    )

    const link = (await call('POST', `/api/documents/${a.id}/links`, { role: 'comment' })).body
    const k = call.guest(link.token, 'browser-k')
    const t = (await k('POST', `/api/documents/${a.id}/threads`, { versionId: a.version.id, pointer: '/info', author: 'K', body: 'new' }))
      .body
    const second = await call('POST', `/api/documents/${a.id}/poll`, { since: first.body.at, user: { id: 'gj', name: 'GJ' } })
    assert.ok(
      second.body.threads.some((x) => x.id === t.id),
      'a new thread shows up',
    )

    await k('DELETE', `/api/comments/${t.comments[0].id}`)
    const kPoll = await k('POST', `/api/documents/${a.id}/poll`, { since: second.body.at, user: { id: 'spoofed', name: 'K' } })
    assert.deepEqual(kPoll.body.deleted, [t.id], 'a deleted thread is reported')
    assert.deepEqual(
      kPoll.body.presence.map((p) => p.id).sort(),
      [await call.idOf('browser-k'), await call.idOf('gj')].sort(),
      'presence uses the verified id, not the body',
    )

    await call('DELETE', `/api/links/${link.token}`)
    assert.equal((await k('POST', `/api/documents/${a.id}/poll`, { since: kPoll.body.at })).status, 401, 'a revoked link stops polling')
  }))

test('deployed mode: no local owner, sign in with the key', async () => {
  const { openDb } = await import('../server/db.js')
  const { createApp } = await import('../server/app.js')
  const store = await openDb(process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL } : { file: ':memory:' })
  const app = createApp({ store, ownerKey: 'k'.repeat(40), localOwner: false, secureCookie: true })
  const server = http.createServer((req, res) => app.handleApi(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const s = await fetch(base + '/api/session')
    assert.equal(s.headers.get('set-cookie'), null, 'a local browser is not the owner when deployed')
    assert.equal((await s.json()).ownerSignIn, true)
    const bad = await fetch(base + '/api/session/owner', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'nope' }),
    })
    assert.equal(bad.status, 401)
    const good = await fetch(base + '/api/session/owner', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'k'.repeat(40) }),
    })
    const cookie = good.headers.get('set-cookie')
    assert.match(cookie, /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure/)
    assert.equal((await fetch(base + '/api/documents', { headers: { cookie: cookie.split(';')[0] } })).status, 200)
  } finally {
    server.close()
    await store.end?.()
  }
})

test('live mock route: access, versions, body over the wire, CORS', () =>
  withServer(async (call) => {
    const V1 = `openapi: 3.0.0\ninfo: {title: T, version: '1'}\npaths:\n  /items/{id}:\n    get:\n      parameters: [{name: id, in: path, required: true, schema: {type: integer}}]\n      responses:\n        '200': {description: ok, content: {application/json: {example: {id: 1, v: 1}}}}\n  /items:\n    post:\n      requestBody: {required: true, content: {application/json: {schema: {type: object, required: [name], properties: {name: {type: string}}}}}}\n      responses:\n        '201': {description: created, content: {application/json: {example: {id: 2}}}}\n`
    const a = (await call('POST', '/api/documents', { name: 'M', source: V1, author: 'GJ' })).body
    await call('POST', `/api/documents/${a.id}/versions`, { source: V1.replace('v: 1', 'v: 2'), author: 'GJ' })

    const one = await call('GET', `/api/mock/${a.id}/v1/items/7`)
    assert.deepEqual([one.status, one.body, one.headers.get('x-redline-mock-version')], [200, { id: 1, v: 1 }, 'v1'])
    assert.equal((await call('GET', `/api/mock/${a.id}/latest/items/7`)).body.v, 2)
    assert.equal((await call('GET', `/api/mock/${a.id}/v1/items/seven`)).status, 400)
    assert.equal((await call('GET', `/api/mock/${a.id}/v9/items/7`)).status, 404)

    // No link, no mock. A view link may call it (it changes nothing).
    const nobody = call.guest(null)
    assert.equal((await nobody('GET', `/api/mock/${a.id}/v1/items/7`)).status, 401)
    const view = (await call('POST', `/api/documents/${a.id}/links`, { role: 'view' })).body
    assert.equal(
      (await call.raw('GET', `/api/mock/${a.id}/v1/items/7?share=${view.token}`, null, { 'x-forwarded-for': '203.0.113.9' })).status,
      200,
      'token in the query; it is not seen as an API parameter',
    )

    const viewer = call.guest(view.token)
    const bad = await viewer('POST', `/api/mock/${a.id}/v1/items`, { nam: 'typo' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.details[0].at, 'body.name')
    assert.equal((await viewer('POST', `/api/mock/${a.id}/v1/items`, { name: 'ok' })).status, 201)
    assert.equal((await viewer('POST', `/api/mock/${a.id}/v1/items`)).status, 400, 'missing required body')
    // A browser's preflight carries no token and no cookie.
    const pre = await call.raw('OPTIONS', `/api/mock/${a.id}/v1/items`, null, {
      'x-forwarded-for': '203.0.113.9',
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-redline-share, content-type',
    })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-origin'), '*')
    assert.equal(
      (await nobody('OPTIONS', `/api/mock/${a.id}/v1/items`)).status,
      401,
      'a plain OPTIONS call is a mock call and needs access',
    )
    const cross = await viewer('POST', `/api/mock/${a.id}/v1/items`, { name: 'ok' })
    assert.equal(cross.headers.get('access-control-allow-origin'), '*', 'the real response carries CORS too')
  }))

test('Postman export: Portman contract tests that pass against the live mock', () =>
  withServer(async (call) => {
    const SRC = `openapi: 3.0.0\ninfo: {title: T, version: '1'}\npaths:\n  /items/{id}:\n    get:\n      parameters:\n        - {name: id, in: path, required: true, schema: {type: integer}}\n        - {name: Authorization, in: header, required: true, schema: {type: string}, example: Bearer x}\n      responses:\n        '200':\n          description: ok\n          content: {application/json: {schema: {type: object, required: [id], properties: {id: {type: integer}}}, example: {id: 1}}}\n`
    const created = (await call('POST', '/api/documents', { name: 'P', source: SRC, author: 'GJ' })).body
    const a = (await call('GET', `/api/documents/${created.id}`)).body
    const res = await call('GET', `/api/versions/${a.versions[0].id}/export?format=postman`)
    assert.equal(res.status, 200)
    const c = res.body
    const vars = Object.fromEntries(c.variable.map((v) => [v.key, v.value]))
    assert.match(vars.baseUrl, new RegExp(`/api/mock/${a.id}/v1$`))
    assert.ok(vars.redlineShare, 'the owner export gets a view link of its own')
    assert.equal(vars.Authorization, 'Bearer redline-mock-token', 'a required Authorization header gets a neutral token, not the example')
    const links = (await call('GET', `/api/documents/${a.id}/links`)).body
    assert.deepEqual(
      links.map((l) => [l.label, l.role]),
      [['Postman collection (mock access)', 'view']],
    )
    await call('GET', `/api/versions/${a.versions[0].id}/export?format=postman`)
    assert.equal((await call('GET', `/api/documents/${a.id}/links`)).body.length, 1, 'a second export reuses the link')

    // Run it: every contract test passes against the mock.
    const { default: newman } = await import('newman')
    const summary = await new Promise((resolve, reject) =>
      newman.run({ collection: c, reporters: [] }, (err, s) => (err ? reject(err) : resolve(s))),
    )
    const failures = summary.run.failures.map((f) => f.error.message)
    assert.deepEqual(failures, [])
    assert.ok(summary.run.stats.assertions.total >= 4)
  }))

test('hostile specs: no files through $ref, no script or cookies through the mock, no hangs', () =>
  withServer(async (call) => {
    // An external $ref never reaches Portman.
    const { localRefsOnly } = await import('../server/app.js')
    assert.deepEqual(
      localRefsOnly({ a: { $ref: '/etc/passwd' }, b: [{ $ref: 'https://169.254.169.254/x' }], c: { $ref: '#/components/schemas/X' } }),
      {
        a: {},
        b: [{}],
        c: { $ref: '#/components/schemas/X' },
      },
    )

    const SRC = [
      'openapi: 3.0.0',
      "info: {title: T, version: '1'}",
      'paths:',
      '  /page:',
      '    get:',
      '      responses:',
      "        '200':",
      '          description: ok',
      '          headers:',
      "            Set-Cookie: {schema: {type: string}, example: 'redline_owner=x; Path=/api'}",
      '            X-Rate-Limit: {schema: {type: integer}, example: 10}',
      "          content: {text/html: {example: '<script>alert(1)</script>'}}",
      '  /q:',
      '    get:',
      "      parameters: [{name: q, in: query, required: true, schema: {type: string, pattern: '^(a+)+$'}}]",
      "      responses: {'200': {description: ok}}",
    ].join('\n')
    const a = (await call('POST', '/api/documents', { name: 'H', source: SRC, author: 'GJ' })).body
    const page = await call('GET', `/api/mock/${a.id}/v1/page`)
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('set-cookie'), null, 'a spec cannot set cookies on the app')
    assert.equal(page.headers.get('x-rate-limit'), '10', 'ordinary spec headers still come through')
    assert.match(page.headers.get('content-security-policy'), /sandbox/)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')

    const t0 = Date.now()
    const q = await call('GET', `/api/mock/${a.id}/v1/q?q=${'a'.repeat(40)}!`)
    assert.equal(q.status, 200, 'a catastrophic pattern is not run')
    assert.ok(Date.now() - t0 < 2000)

    // A YAML alias bomb is refused at upload, quickly.
    let bomb = 'openapi: 3.0.0\na: &a [x,x,x,x,x,x,x,x,x,x]\n'
    for (let i = 1, prev = 'a'; i < 9; prev = `l${i}`, i++) bomb += `l${i}: &l${i} [${Array(10).fill(`*${prev}`).join(',')}]\n`
    const t1 = Date.now()
    const up = await call('POST', '/api/documents', { name: 'B', source: bomb, author: 'GJ' })
    assert.equal(up.status, 422)
    assert.ok(Date.now() - t1 < 2000)

    // Malformed input is a 400 or a miss, never a 500.
    assert.equal((await call('POST', `/api/documents/${a.id}/poll`, { since: 'nope' })).status, 400)
    assert.notEqual((await call('GET', `/api/mock/${a.id}/v1/page/%E0`)).status, 500)
    assert.equal(
      (
        await call('POST', `/api/documents/${a.id}/threads`, {
          versionId: a.version.id,
          pointer: 'x'.repeat(3000),
          author: 'GJ',
          body: 'b',
        })
      ).status,
      400,
    )
    const odd = (
      await call('POST', `/api/documents/${a.id}/threads`, {
        versionId: a.version.id,
        pointer: '/info',
        author: 'GJ',
        color: 'url(https://x/t)',
        body: 'b',
      })
    ).body
    assert.notEqual(odd.comments[0].color, 'url(https://x/t)', 'a colour is hex or nothing')
  }))

test('AI review: owner only, findings become threads by Claude on the cited node, failures are reported', async () => {
  let seen = null
  let fail = false
  const aiReviewer = async (input) => {
    seen = input
    if (fail) throw new Error('model unavailable')
    return [
      { line: 6, severity: 'major', title: 'Name it entryStatus', body: 'Match the field name.' },
      { line: 3, severity: 'question', title: 'Version?', body: 'Is 1 the real version?' },
    ]
  }
  await withServer(
    async (call) => {
      const SRC = [
        'openapi: 3.0.0',
        'info:',
        "  version: '1'",
        '  title: T',
        'paths:',
        '  /accounts:',
        '    get:',
        "      responses: {'200': {description: ok}}",
      ].join('\n')
      const a = (await call('POST', '/api/documents', { name: 'A', source: SRC, author: 'GJ' })).body
      const vid = a.version.id
      assert.equal((await call('GET', '/api/session')).body.aiReview, true)

      const link = (await call('POST', `/api/documents/${a.id}/links`, { role: 'comment' })).body
      assert.equal((await call.guest(link.token)('POST', `/api/versions/${vid}/ai-review`)).status, 403, 'guests cannot start a review')

      const start = await call('POST', `/api/versions/${vid}/ai-review`)
      assert.equal(start.status, 202)
      let run
      for (let i = 0; i < 50 && run?.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 20))
        run = (await call('GET', `/api/versions/${vid}/ai-review`)).body
      }
      assert.equal(run.status, 'done')
      assert.equal(run.findings, 2)
      assert.match(seen.source, /openapi: 3.0.0/)

      const threads = (await call('GET', `/api/documents/${a.id}/threads`)).body
      const byClaude = threads.filter((t) => t.comments[0].author_id === 'ai:claude')
      assert.deepEqual(byClaude.map((t) => t.pointer).sort(), ['/info/version', '/paths/~1accounts'])
      assert.match(byClaude.find((t) => t.pointer === '/paths/~1accounts').comments[0].body, /^\[major\] Name it entryStatus/)

      // A second run sees the open threads, so it can skip what is already said.
      fail = true
      assert.equal((await call('POST', `/api/versions/${vid}/ai-review`)).status, 202)
      for (let i = 0; i < 50 && run?.status !== 'failed'; i++) {
        await new Promise((r) => setTimeout(r, 20))
        run = (await call('GET', `/api/versions/${vid}/ai-review`)).body
      }
      assert.equal(run.status, 'failed')
      assert.equal(run.error, 'model unavailable')
      assert.equal(seen.existing.length, 2)
    },
    { aiReviewer },
  )
  await withServer(async (call) => {
    const a = (await call('POST', '/api/documents', { name: 'B', source: 'openapi: 3.0.0\npaths: {}', author: 'GJ' })).body
    assert.equal((await call('POST', `/api/versions/${a.version.id}/ai-review`)).status, 503, 'off without a key')
  })
})

test('AI review: line numbers and output checks', async () => {
  const { numbered, reviewSpec } = await import('../server/ai-review.js')
  assert.equal(numbered('a\nb'), '1| a\n2| b')
  const fake = (text, stop = 'end_turn') => ({
    beta: { messages: { stream: () => ({ finalMessage: async () => ({ stop_reason: stop, content: [{ type: 'text', text }] }) }) } },
  })
  const out = await reviewSpec({
    source: 'a\nb',
    existing: [],
    client: fake(
      JSON.stringify({
        findings: [
          { line: 2, severity: 'odd', title: ' T ', body: 'B' },
          { line: 99, severity: 'major', title: 'x', body: 'y' },
        ],
      }),
    ),
  })
  assert.deepEqual(out, [{ line: 2, severity: 'minor', title: 'T', body: 'B' }], 'lines outside the document are dropped')
  await assert.rejects(reviewSpec({ source: 'a', existing: [], client: fake('', 'refusal') }), /declined/)
  await assert.rejects(reviewSpec({ source: 'a', existing: [], client: fake('not json') }), /unexpected format/)
})

test('AI review: findings sit on the named node that owns their line', async () => {
  const { anchorOf } = await import('../server/ai-review.js')
  const data = {
    paths: {
      '/a': {
        get: { security: [{ OAuth2: ['read'] }], responses: { 401: { content: { 'application/json': { schema: { $ref: '#/x' } } } } } },
      },
    },
    components: {
      schemas: { T: { required: ['id', 'type'], properties: { id: { type: 'string' }, type: { type: 'string', enum: ['a', 'b'] } } } },
      examples: { E: { value: { items: [{ id: 1 }] } } },
      parameters: { P: { schema: { type: 'string' }, description: 'd' } },
    },
  }
  const cases = {
    '/components/schemas/T/required/1': '/components/schemas/T/properties/type',
    '/components/schemas/T/properties/type/enum/1': '/components/schemas/T/properties/type',
    '/components/schemas/T/properties/type': '/components/schemas/T/properties/type',
    '/paths/~1a/get/security/0/OAuth2/0': '/paths/~1a/get/security',
    '/paths/~1a/get/responses/401': '/paths/~1a/get/responses/401',
    '/paths/~1a/get/responses/401/content/application~1json/schema/$ref': '/paths/~1a/get/responses/401',
    '/components/examples/E/value/items/0/id': '/components/examples/E',
    '/components/parameters/P/schema/type': '/components/parameters/P',
    '/components/parameters/P/description': '/components/parameters/P',
  }
  for (const [from, to] of Object.entries(cases)) assert.equal(anchorOf(data, from), to, from)
})

test('upload from a URL: public only, redirects re-checked, size capped', async () => {
  const { fetchSpec, isPublicAddress, rawUrlOf } = await import('../server/fetch-url.js')
  // Addresses
  for (const ip of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::ffff:127.0.0.1',
    'fd00::1',
    'fe80::1',
  ])
    assert.equal(isPublicAddress(ip), false, ip)
  for (const ip of ['8.8.8.8', '151.101.1.1', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip)
  assert.equal(rawUrlOf('https://github.com/o/r/blob/main/a/spec.yaml'), 'https://raw.githubusercontent.com/o/r/main/a/spec.yaml')

  // A local server stands in for the internet. "public.test" resolves to it and is allowed;
  // everything else keeps the real rule.
  const big = 'x'.repeat(21 * 1024 * 1024)
  const server = http.createServer((req, res) => {
    if (req.url === '/spec.yaml') return res.end('openapi: 3.0.0\npaths: {}\n')
    if (req.url === '/to-local') return res.writeHead(302, { location: 'http://intranet.test/secret' }).end()
    if (req.url === '/to-spec') return res.writeHead(301, { location: '/spec.yaml' }).end()
    if (req.url === '/big') return res.end(big)
    res.writeHead(404).end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const deps = {
    lookup: async (h) => (h === 'public.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]),
    allowed: (ip) => ip === '127.0.0.1' || isPublicAddress(ip),
  }
  const strict = { lookup: deps.lookup }
  try {
    const ok = await fetchSpec(`http://public.test:${port}/spec.yaml`, deps)
    assert.equal(ok.filename, 'spec.yaml')
    assert.match(ok.source, /openapi: 3.0.0/)
    assert.equal((await fetchSpec(`http://public.test:${port}/to-spec`, deps)).filename, 'spec.yaml', 'follows a redirect')
    await assert.rejects(fetchSpec(`http://public.test:${port}/spec.yaml`, strict), /private or local/, 'a name that resolves locally')
    await assert.rejects(fetchSpec(`http://127.0.0.1:${port}/spec.yaml`), /private or local/, 'a local IP')
    await assert.rejects(fetchSpec(`http://[::1]:${port}/x`), /private or local/, 'IPv6 loopback')
    await assert.rejects(fetchSpec(`http://intranet.test/x`, deps), /private or local/, 'a private address')
    await assert.rejects(
      fetchSpec(`http://public.test:${port}/to-local`, deps),
      /intranet.test points to a private or local address/,
      'a redirect to a private address is checked again',
    )
    await assert.rejects(fetchSpec('file:///etc/passwd', deps), /Only http and https/)
    await assert.rejects(fetchSpec(`http://user:pw@public.test:${port}/spec.yaml`, deps), /user name or password/)
    await assert.rejects(fetchSpec(`http://public.test:${port}/missing`, deps), /answered 404/)
    await assert.rejects(fetchSpec(`http://public.test:${port}/big`, deps), /over 20 MB/)
    await assert.rejects(fetchSpec('not a url', deps), /not a valid URL/)
  } finally {
    server.close()
  }

  // The route: owner only, errors as 400.
  await withServer(
    async (call) => {
      assert.equal((await call('POST', '/api/fetch-spec', { url: 'https://example.com/a.yaml' })).body.filename, 'a.yaml')
      assert.equal((await call('POST', '/api/fetch-spec', { url: 'http://127.0.0.1/x' })).status, 400)
      assert.equal((await call.guest(null)('POST', '/api/fetch-spec', { url: 'https://example.com/a.yaml' })).status, 401)
    },
    {
      fetchUrl: async (url) => {
        if (url.includes('127.0.0.1')) throw new (await import('../server/fetch-url.js')).FetchError('private or local')
        return { source: 'openapi: 3.0.0', filename: 'a.yaml', url }
      },
    },
  )
})

test('history: every change is recorded with who did it and the old value', () =>
  withServer(async (call) => {
    const { body: doc } = await call('POST', '/api/documents', { name: 'H', source: SPEC, author: 'GJ' })
    const link = (await call('POST', `/api/documents/${doc.id}/links`, { role: 'comment', label: 'Alex' })).body
    const alex = call.guest(link.token, 'alex')
    const t = (
      await alex('POST', `/api/documents/${doc.id}/threads`, {
        versionId: doc.version.id,
        pointer: '/info/title',
        author: 'Alex',
        body: 'v1 text',
      })
    ).body
    const c = t.comments[0].id
    await alex('PATCH', `/api/comments/${c}`, { body: 'v2 text' })
    await alex('POST', `/api/threads/${t.id}/replies`, { author: 'Alex', body: 'reply' })
    await call('PATCH', `/api/threads/${t.id}`, { status: 'resolved', by: 'GJ' })
    await call('PATCH', `/api/threads/${t.id}`, { status: 'open', by: 'GJ' })
    await call('PATCH', `/api/threads/${t.id}`, { severity: 'major' })
    await call('DELETE', `/api/comments/${c}`)
    await call('PATCH', `/api/documents/${doc.id}`, { name: 'H2' })

    const all = (await call('GET', `/api/documents/${doc.id}/history`)).body
    assert.deepEqual(
      all.map((e) => e.action),
      [
        'document.create',
        'version.upload',
        'link.create',
        'thread.create',
        'comment.edit',
        'comment.add',
        'thread.resolve',
        'thread.reopen',
        'thread.severity',
        'comment.delete',
        'document.rename',
      ],
    )
    const edit = all.find((e) => e.action === 'comment.edit')
    assert.deepEqual(edit.data, { before: 'v1 text', after: 'v2 text' }, 'an edit keeps the old text')
    assert.equal(edit.actor_via, 'link:Alex', 'the server records which link was used')
    assert.equal(edit.actor_id, await call.idOf('alex'))
    assert.equal(all.find((e) => e.action === 'comment.delete').data.before, 'v2 text', 'a delete keeps the text')
    assert.equal(all.find((e) => e.action === 'thread.resolve').actor_via, 'owner')

    // One thread's history.
    const one = (await call('GET', `/api/documents/${doc.id}/history?thread=${t.id}`)).body
    assert.ok(one.every((e) => e.thread_id === t.id) && one.length === 7)

    // Guests see the history without link events and without old comment text.
    const guest = (await alex('GET', `/api/documents/${doc.id}/history`)).body
    assert.ok(!guest.some((e) => e.action.startsWith('link.')))
    assert.equal(guest.find((e) => e.action === 'comment.edit').data.before, undefined)
    assert.equal(guest.find((e) => e.action === 'comment.edit').actor_via, 'link', 'a guest does not see link labels')

    // A thread id from another review is not found.
    const other = (await call('POST', '/api/documents', { name: 'O', source: SPEC, author: 'GJ' })).body
    assert.equal((await call('GET', `/api/documents/${other.id}/history?thread=${t.id}`)).status, 404)
    // A link to one review cannot read another review's history.
    assert.equal((await alex('GET', `/api/documents/${other.id}/history`)).status, 404)
  }))

/** Mail the server sends, kept for the test to read the codes. */
const mailbox = () => {
  const sent = []
  const send = async (m) => {
    if (send.fail) throw new Error('mail service down')
    sent.push(m)
  }
  send.sent = sent
  send.codeFor = (to) => sent.findLast((m) => m.to === to)?.text.match(/\b(\d{6})\b/)?.[1]
  return send
}

/** A guest on an approver link who has confirmed the link's email, as their browser would. */
async function verifiedGuest(call, mail, docId, token, person, email) {
  const g = call.guest(token, person)
  assert.equal((await g('POST', `/api/documents/${docId}/approval/code`)).status, 200)
  const v = await g('POST', `/api/documents/${docId}/approval/verify`, { code: mail.codeFor(email) })
  assert.equal(v.status, 200, JSON.stringify(v.body))
  return call.guest(token, person, { 'x-redline-verified': v.body.pass })
}

test('approvals: who may approve, how many, major threads block, a new version resets', () => {
  const mail = mailbox()
  return withServer(
    async (call) => {
      const { body: doc } = await call('POST', '/api/documents', { name: 'A', source: SPEC, author: 'GJ' })
      const mk = async (body) => (await call('POST', `/api/documents/${doc.id}/links`, body)).body
      const samLink = await mk({ role: 'comment', label: 'Sam', approver: true, email: 'sam@example.com' })
      const joLink = await mk({ role: 'comment', label: 'Jordan', approver: true, email: 'jo@example.com' })
      const sam = await verifiedGuest(call, mail, doc.id, samLink.token, 'sam', 'sam@example.com')
      const jo = await verifiedGuest(call, mail, doc.id, joLink.token, 'jo', 'jo@example.com')
      const commenter = call.guest((await mk({ role: 'comment', label: 'Pat' })).token, 'pat')
      const viewer = call.guest((await mk({ role: 'view', label: 'Viewer' })).token, 'viewer')
      assert.equal(
        (await call('POST', `/api/documents/${doc.id}/links`, { role: 'view', approver: true })).status,
        400,
        'a view link cannot approve',
      )

      let s = (await call('GET', `/api/documents/${doc.id}/approval`)).body
      assert.equal(s.required, 1)
      assert.equal(s.state, 'pending')
      assert.deepEqual(s.pending, ['Sam', 'Jordan'])

      // Only the owner and approver links may approve.
      const v1 = doc.version.id
      assert.equal((await commenter('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).status, 403)
      assert.equal((await viewer('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).status, 403)
      assert.equal((await commenter('GET', `/api/documents/${doc.id}/approval`)).body.canApprove, false)

      // The owner requires two approvals.
      assert.equal((await sam('PUT', `/api/documents/${doc.id}/approval/settings`, { required: 2 })).status, 403)
      assert.equal((await call('PUT', `/api/documents/${doc.id}/approval/settings`, { required: 0 })).status, 400)
      await call('PUT', `/api/documents/${doc.id}/approval/settings`, { required: 2 })

      // An open major thread blocks approval; resolving it unblocks.
      const t = (
        await commenter('POST', `/api/documents/${doc.id}/threads`, { versionId: v1, pointer: '/info', author: 'Pat', body: 'Broken' })
      ).body
      await commenter('PATCH', `/api/threads/${t.id}`, { severity: 'major' })
      assert.equal((await sam('GET', `/api/documents/${doc.id}/approval`)).body.state, 'blocked')
      const blocked = await sam('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })
      assert.equal(blocked.status, 409)
      assert.match(blocked.body.error, /1 open major thread/)
      await call('PATCH', `/api/threads/${t.id}`, { status: 'resolved', by: 'GJ' })

      // Sam approves (under the link's label, whatever name the browser sends); one more is needed.
      s = (await sam('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).body
      assert.equal(s.state, 'pending')
      assert.deepEqual(
        s.approvals.map((a) => [a.name, a.mine]),
        [['Sam', true]],
      )
      assert.equal(s.approvedByMe, true)
      assert.deepEqual(s.pending, ['Jordan'])
      // Approving twice does not count twice.
      s = (await sam('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).body
      assert.equal(s.approvals.length, 1)
      s = (await jo('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).body
      assert.equal(s.state, 'approved')

      // Withdrawing drops back to pending.
      s = (await jo('DELETE', `/api/documents/${doc.id}/approval`)).body
      assert.equal(s.state, 'pending')
      await jo('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })

      // A new version starts again at zero, and the old version cannot be approved any more.
      const v2 = (await call('POST', `/api/documents/${doc.id}/versions`, { source: SPEC.replace('title: T', 'title: T2'), author: 'GJ' }))
        .body
      s = (await call('GET', `/api/documents/${doc.id}/approval`)).body
      assert.equal(s.versionId, v2.id)
      assert.equal(s.approvals.length, 0)
      assert.equal(s.state, 'pending')
      assert.equal((await sam('POST', `/api/documents/${doc.id}/approval`, { versionId: v1 })).status, 409)

      // The owner can approve too.
      s = (await call('POST', `/api/documents/${doc.id}/approval`, { versionId: v2.id })).body
      assert.equal(s.approvals[0].byOwner, true)

      // A revoked approver link can no longer approve.
      const links = (await call('GET', `/api/documents/${doc.id}/links`)).body
      await call('DELETE', `/api/links/${links.find((l) => l.label === 'Jordan').token}`)
      assert.equal((await jo('POST', `/api/documents/${doc.id}/approval`, { versionId: v2.id })).status, 401)

      // All of it is in the history.
      const actions = (await call('GET', `/api/documents/${doc.id}/history`)).body.map((e) => e.action)
      for (const a of ['approval.required', 'approval.approve', 'approval.withdraw', 'thread.severity', 'link.revoke'])
        assert.ok(actions.includes(a), a)
    },
    { sendMail: mail },
  )
})

test('approver links: the email must be confirmed, and a forwarded link cannot approve', () => {
  const mail = mailbox()
  return withServer(
    async (call) => {
      const { body: doc } = await call('POST', '/api/documents', { name: 'Spec', source: SPEC, author: 'GJ' })
      const url = `/api/documents/${doc.id}`
      const links = (b) => call('POST', `${url}/links`, b)
      // An approver link needs a name and a valid email; other links take no email.
      assert.equal((await links({ role: 'comment', label: 'Dana', approver: true })).status, 400)
      assert.equal((await links({ role: 'comment', approver: true, email: 'dana@example.com' })).status, 400)
      assert.equal((await links({ role: 'comment', label: 'Dana', approver: true, email: 'not an email' })).status, 400)
      assert.equal((await links({ role: 'comment', label: 'Pat', email: 'pat@example.com' })).status, 400)
      const link = (await links({ role: 'comment', label: 'Dana', approver: true, email: ' Dana@Example.com ' })).body
      assert.equal(link.email, 'dana@example.com')

      const dana = call.guest(link.token, 'dana')
      const v1 = doc.version.id
      // Without a confirmed email the link cannot approve.
      let s = (await dana('GET', `${url}/approval`)).body
      assert.equal(s.verification, 'needed')
      assert.equal(s.verifyEmail, 'd•••@example.com')
      const denied = await dana('POST', `${url}/approval`, { versionId: v1 })
      assert.equal(denied.status, 403)
      assert.match(denied.body.error, /Confirm your email/)

      // The code goes to the link's address, never to an address the caller names.
      const sent = await dana('POST', `${url}/approval/code`, { email: 'attacker@evil.test' })
      assert.equal(sent.body.sentTo, 'd•••@example.com')
      assert.deepEqual(
        mail.sent.map((m) => m.to),
        ['dana@example.com'],
      )
      const code = mail.codeFor('dana@example.com')
      assert.match(mail.sent[0].subject, new RegExp(code))

      // Wrong codes count down, then lock the code.
      const wrong = code === '000000' ? '111111' : '000000'
      let r = await dana('POST', `${url}/approval/verify`, { code: wrong })
      assert.equal(r.status, 400)
      assert.match(r.body.error, /4 tries left/)
      for (let i = 0; i < 4; i++) await dana('POST', `${url}/approval/verify`, { code: wrong })
      r = await dana('POST', `${url}/approval/verify`, { code })
      assert.equal(r.status, 429, 'locked after 5 wrong tries, even with the right code')

      // A fresh code works once.
      await dana('POST', `${url}/approval/code`)
      const code2 = mail.codeFor('dana@example.com')
      r = await dana('POST', `${url}/approval/verify`, { code: code2 })
      assert.equal(r.status, 200)
      assert.equal((await dana('POST', `${url}/approval/verify`, { code: code2 })).status, 400, 'a used code does not work again')
      const pass = r.body.pass

      // A forwarded link with the pass copied, but another browser: no approval.
      const forwarded = call.guest(link.token, 'someone-else', { 'x-redline-verified': pass })
      assert.equal((await forwarded('GET', `${url}/approval`)).body.verification, 'needed')
      assert.equal((await forwarded('POST', `${url}/approval`, { versionId: v1 })).status, 403)
      // A tampered pass: no approval.
      const tampered = call.guest(link.token, 'dana', { 'x-redline-verified': pass.replace(/^\d/, '9') })
      assert.equal((await tampered('POST', `${url}/approval`, { versionId: v1 })).status, 403)

      // Dana's own browser with the pass approves; the approval is marked verified.
      const danaOk = call.guest(link.token, 'dana', { 'x-redline-verified': pass })
      s = (await danaOk('POST', `${url}/approval`, { versionId: v1 })).body
      assert.equal(s.state, 'approved')
      assert.deepEqual(
        s.approvals.map((a) => [a.name, a.verified]),
        [['Dana', true]],
      )
      const withdraw = await forwarded('DELETE', `${url}/approval`)
      assert.equal(withdraw.status, 403, 'a forwarded link cannot withdraw the approval')
      assert.equal((await call('GET', `${url}/approval`)).body.state, 'approved')

      // The owner sees the full address in the history; a guest sees it masked.
      const own = (await call('GET', `${url}/history`)).body.find((e) => e.action === 'approval.approve')
      assert.equal(own.data.verifiedEmail, 'dana@example.com')
      const guest = (await danaOk('GET', `${url}/history`)).body.find((e) => e.action === 'approval.approve')
      assert.equal(guest.data.verifiedEmail, 'd•••@example.com')

      // Rate limit: at most 5 codes an hour per link (2 sent so far).
      for (let i = 0; i < 3; i++) assert.equal((await dana('POST', `${url}/approval/code`)).status, 200)
      assert.equal((await dana('POST', `${url}/approval/code`)).status, 429)

      // A mail failure is reported, not swallowed.
      const lee = call.guest((await links({ role: 'comment', label: 'Lee', approver: true, email: 'lee@example.com' })).body.token, 'lee')
      mail.fail = true
      const failed = await lee('POST', `${url}/approval/code`)
      assert.equal(failed.status, 502)
      assert.match(failed.body.error, /could not be sent/)
      // A plain comment link and the owner cannot ask for codes.
      const pat = call.guest((await links({ role: 'comment', label: 'Pat' })).body.token, 'pat')
      assert.equal((await pat('POST', `${url}/approval/code`)).status, 400)
      assert.equal((await call('POST', `${url}/approval/code`)).status, 400)
    },
    { sendMail: mail },
  )
})

test('AI findings marked major block approval', () =>
  withServer(
    async (call) => {
      const { body: doc } = await call('POST', '/api/documents', { name: 'AI', source: SPEC, author: 'GJ' })
      await call('POST', `/api/versions/${doc.version.id}/ai-review`)
      for (let i = 0; i < 50 && !(await call('GET', `/api/versions/${doc.version.id}/ai-review`)).body?.finished_at; i++)
        await new Promise((r) => setTimeout(r, 20))
      const threads = (await call('GET', `/api/documents/${doc.id}/threads`)).body
      assert.deepEqual(threads.map((t) => t.severity).sort(), ['major', null])
      assert.equal((await call('GET', `/api/documents/${doc.id}/approval`)).body.state, 'blocked')
      const ev = (await call('GET', `/api/documents/${doc.id}/history`)).body.filter((e) => e.action === 'thread.create')
      assert.ok(ev.every((e) => e.actor_via === 'ai' && e.actor_name === 'Claude'))
    },
    {
      aiReviewer: async () => [
        { line: 3, severity: 'major', title: 'A', body: 'a' },
        { line: 6, severity: 'question', title: 'B', body: 'b' },
      ],
    },
  ))

test('owner curl: the mock link token reaches the mock from outside the browser', () =>
  withServer(async (call) => {
    const { body: doc } = await call('POST', '/api/documents', { name: 'Mock', source: SPEC, author: 'GJ' })
    const first = (await call('POST', `/api/documents/${doc.id}/mock-link`)).body.token
    assert.ok(first)
    assert.equal((await call('POST', `/api/documents/${doc.id}/mock-link`)).body.token, first, 'one link, reused')
    // A terminal: no owner cookie. Without the token 401, with it the mock answers.
    const outside = { 'x-forwarded-for': '203.0.113.9' }
    assert.equal((await call.raw('GET', `/api/mock/${doc.id}/v1/a`, null, outside)).status, 401)
    assert.notEqual((await call.raw('GET', `/api/mock/${doc.id}/v1/a?share=${first}`, null, outside)).status, 401)
    // It is a view link, listed in Share; a guest cannot mint one.
    const link = (await call('GET', `/api/documents/${doc.id}/links`)).body.find((l) => l.token === first)
    assert.equal(link.role, 'view')
    const guest = call.guest(first, 'viewer')
    assert.equal((await guest('POST', `/api/documents/${doc.id}/mock-link`)).status, 403)
  }))

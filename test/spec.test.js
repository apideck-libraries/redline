import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  indexSpec,
  pointerForLine,
  extractInlineComments,
  exportAnnotatedYaml,
  exportMarkdown,
  diffSpecs,
  labelFor,
  nodeHash,
  getAt,
  joinPointer,
  splitPointer,
} from '../shared/spec.js'

const SPEC = `openapi: 3.0.0
info:
  title: Demo
  version: '1'
paths:
  /accounts/{id}:
    get:
      operationId: getAccount
      # apideck: use searchFor as the verb
      # per the style guide.
      parameters:
        - name: id
          in: path
          required: true
          schema: {type: string}
        # gj: limit should be capped
        - name: limit
          in: query
          description: |
            Max items.
            # not a comment: inside a block scalar
      responses:
        '200':
          description: OK
components:
  schemas:
    Balance:
      # Plain comment, no handle: ignored by default
      type: object
      properties:
        amount: {type: number}
`

test('pointers round-trip, including ~ and / in keys', () => {
  const p = joinPointer(['paths', '/a~b/{id}', 'get'])
  assert.equal(p, '/paths/~1a~0b~1{id}/get')
  assert.deepEqual(splitPointer(p), ['paths', '/a~b/{id}', 'get'])
})

test('index maps lines to the node that starts there', () => {
  const ix = indexSpec(SPEC)
  assert.equal(ix.errors.length, 0)
  assert.equal(ix.nodes.get('/paths/~1accounts~1{id}/get').line, 7)
  assert.equal(pointerForLine(ix, 12), '/paths/~1accounts~1{id}/get/parameters/0')
  assert.equal(pointerForLine(ix, 31), '/components/schemas/Balance/properties/amount')
  assert.equal(labelFor(ix.data, '/paths/~1accounts~1{id}/get/parameters/1'), 'GET /accounts/{id} › parameters › limit')
})

test('imports named comment blocks onto the next node', () => {
  const ix = indexSpec(SPEC)
  const cs = extractInlineComments(ix)
  assert.deepEqual(
    cs.map((c) => [c.author, c.pointer]),
    [
      ['apideck', '/paths/~1accounts~1{id}/get/parameters'],
      ['gj', '/paths/~1accounts~1{id}/get/parameters/1'],
    ],
  )
  assert.equal(cs[0].body, 'use searchFor as the verb\nper the style guide.')
  assert.equal(extractInlineComments(ix, { includeAnonymous: true }).length, 3)
})

test('a word ending in a colon inside a comment does not start a new comment', () => {
  const src = `a:\n  # apideck: the body\n  # includes:\n  #     x: 1\n  b: 1\n`
  const cs = extractInlineComments(indexSpec(src))
  assert.equal(cs.length, 1)
  assert.equal(cs[0].author, 'apideck')
})

test('export re-inserts comments and stays valid, with the same data', () => {
  const ix = indexSpec(SPEC)
  const cs = extractInlineComments(ix)
  const remove = new Set()
  for (const c of cs) for (let l = c.startLine; l <= c.endLine; l++) remove.add(l)
  const threads = cs.map((c) => ({ pointer: c.pointer, status: 'open', comments: [{ author: c.author, body: c.body }] }))
  threads.push({ pointer: '/components/schemas/Gone', status: 'open', comments: [{ author: 'x', body: 'detached' }] })
  const out = exportAnnotatedYaml(SPEC, threads, { removeLines: remove })
  const ix2 = indexSpec(out)
  assert.equal(ix2.errors.length, 0)
  assert.deepEqual(ix2.data, ix.data)
  assert.deepEqual(
    extractInlineComments(ix2)
      .map((c) => c.pointer)
      .filter((p) => p !== ''),
    cs.map((c) => c.pointer),
  )
  assert.match(out, /^# Comments whose node no longer exists/)
  assert.match(out, /\n {8}# gj: limit should be capped\n {8}- name: limit/)
})

test('JSON sources export as YAML with comments', () => {
  const json = JSON.stringify({ openapi: '3.0.0', paths: { '/x': { get: { responses: {} } } } }, null, 2)
  const out = exportAnnotatedYaml(json, [
    {
      pointer: '/paths/~1x/get',
      status: 'resolved',
      comments: [
        { author: 'a', body: 'hi' },
        { author: 'b', body: 'ok' },
      ],
    },
  ])
  assert.match(out, /# \[resolved\] a: hi\n\s+# re b: ok\n\s+get:/)
  assert.equal(indexSpec(out).errors.length, 0)
})

test('diff reports operations and properties', () => {
  const a = indexSpec(SPEC).data
  const b = structuredClone(a)
  b.components.schemas.Balance.properties.currency = { type: 'string' }
  delete b.paths['/accounts/{id}'].get.operationId
  b.paths['/new'] = { post: {} }
  const d = diffSpecs(a, b)
  assert.deepEqual(d.added.sort(), ['/components/schemas/Balance/properties/currency', '/paths/~1new/post'])
  assert.deepEqual(d.changed, ['/paths/~1accounts~1{id}/get'])
  assert.deepEqual(d.removed, [])
})

test('nodeHash changes only when the node changes', () => {
  const a = indexSpec(SPEC).data
  const b = structuredClone(a)
  b.info.title = 'Other'
  assert.equal(nodeHash(a, '/components/schemas/Balance'), nodeHash(b, '/components/schemas/Balance'))
  assert.notEqual(nodeHash(a, '/info'), nodeHash(b, '/info'))
  assert.equal(getAt(a, '/nope/x'), undefined)
})

test('markdown report lists threads in source order', () => {
  const md = exportMarkdown('Demo', SPEC, [
    { pointer: '/components/schemas/Balance', status: 'open', comments: [{ author: 'b', body: 'second' }] },
    { pointer: '/info', status: 'resolved', comments: [{ author: 'a', body: 'first' }] },
  ])
  assert.ok(md.indexOf('first') < md.indexOf('second'))
})

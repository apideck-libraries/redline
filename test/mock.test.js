import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchOperation, mockRequest, sample, sampleRequest } from '../shared/mock.js'

const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Bank', version: '1' },
  servers: [{ url: 'https://api.example.com/accounting/v1' }],
  paths: {
    '/accounts': {
      get: {
        operationId: 'listAccounts',
        parameters: [
          { $ref: '#/components/parameters/Limit' },
          { name: 'Authorization', in: 'header', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/AccountList' } } } },
          401: { description: 'no', content: { 'application/json': { example: { code: 401, message: 'Unauthorized' } } } },
        },
      },
      post: {
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/Account' } } } },
        responses: {
          201: {
            description: 'created',
            headers: { Location: { schema: { type: 'string', example: '/accounts/a-1' } } },
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Account' } } },
          },
          422: { description: 'bad' },
        },
      },
    },
    '/accounts/search': {
      get: { responses: { 200: { description: 'search', content: { 'application/json': { example: { hit: 'search' } } } } } },
    },
    '/accounts/{accountId}': {
      parameters: [{ name: 'accountId', in: 'path', required: true, schema: { type: 'string', pattern: '^a-\\d+$' } }],
      get: {
        responses: {
          200: {
            description: 'one',
            content: {
              'application/json': {
                examples: {
                  checking: { value: { accountId: 'a-1', type: 'CHECKING' } },
                  savings: { value: { accountId: 'a-2', type: 'SAVINGS' } },
                },
              },
            },
          },
          404: { description: 'missing' },
        },
      },
      delete: { responses: { 204: { description: 'gone' } } },
    },
  },
  components: {
    parameters: { Limit: { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 750 } } },
    schemas: {
      Account: {
        type: 'object',
        required: ['type', 'currency'],
        properties: {
          accountId: { type: 'string', readOnly: true },
          type: { type: 'string', enum: ['CHECKING', 'SAVINGS'] },
          currency: { type: 'string', pattern: '^[A-Z]{3}$' },
          openedOn: { type: 'string', format: 'date' },
          balance: { allOf: [{ $ref: '#/components/schemas/Money' }] },
        },
      },
      Money: { type: 'object', required: ['amount'], properties: { amount: { type: 'number' }, currency: { type: 'string' } } },
      AccountList: {
        type: 'object',
        properties: {
          accounts: { type: 'array', items: { $ref: '#/components/schemas/Account' } },
          next: { type: 'string', nullable: true },
        },
      },
    },
  },
}

const req = (method, path, { query = '', headers = {}, body } = {}) =>
  mockRequest(SPEC, { method, path, query: new URLSearchParams(query), headers, body })
const AUTH = { authorization: 'Bearer x' }

test('matching: literal segments win over {param}, the server prefix is optional', () => {
  assert.equal(matchOperation(SPEC, 'GET', '/accounts/search').path, '/accounts/search')
  assert.equal(matchOperation(SPEC, 'GET', '/accounts/a-9').path, '/accounts/{accountId}')
  assert.deepEqual(matchOperation(SPEC, 'GET', '/accounting/v1/accounts/a-9').params, { accountId: 'a-9' })
  assert.equal(matchOperation(SPEC, 'GET', '/nope'), null)
})

test('unknown path is 404, known path with a wrong method is 405 with Allow', () => {
  assert.equal(req('GET', '/nope').status, 404)
  const r = req('PUT', '/accounts/a-1')
  assert.equal(r.status, 405)
  assert.equal(r.headers.allow, 'GET, DELETE')
})

test('a request that breaks the spec gets a 400 that lists every problem', () => {
  const r = req('GET', '/accounts', { query: 'limit=0' })
  assert.equal(r.status, 400)
  assert.deepEqual(r.body.details.map((d) => d.at).sort(), ['header.Authorization', 'query.limit'])
  assert.equal(req('GET', '/accounts', { query: 'limit=abc', headers: AUTH }).body.details[0].message, 'must be integer, got string')
  assert.equal(req('GET', '/accounts/zzz').body.details[0].message, 'must match ^a-\\d+$')
  const post = req('POST', '/accounts', { body: { accountId: 'x', type: 'LOAN', currency: 'usd', openedOn: '15/01/2026', balance: {} } })
  assert.equal(post.status, 422, 'uses the 422 the operation declares')
  assert.deepEqual(post.body.details.map((d) => `${d.at} ${d.message}`).sort(), [
    'body.accountId is read-only',
    'body.balance.amount is required',
    'body.currency must match ^[A-Z]{3}$',
    'body.openedOn must be a valid date',
    'body.type must be one of "CHECKING", "SAVINGS"',
  ])
  assert.equal(req('POST', '/accounts').body.details[0].at, 'body', 'a required body that is missing')
})

test('a valid request gets the first 2xx, from examples first, generated otherwise', () => {
  const one = req('GET', '/accounts/a-1')
  assert.deepEqual([one.status, one.body], [200, { accountId: 'a-1', type: 'CHECKING' }])
  const list = req('GET', '/accounts', { query: 'limit=5', headers: AUTH })
  assert.equal(list.status, 200)
  assert.deepEqual(list.body.accounts[0], {
    accountId: 'account-0001',
    type: 'CHECKING',
    currency: 'USD',
    openedOn: '2026-01-15',
    balance: { amount: 1.5, currency: 'USD' },
  })
  const created = req('POST', '/accounts', { body: { type: 'SAVINGS', currency: 'EUR' } })
  assert.deepEqual([created.status, created.headers.location], [201, '/accounts/a-1'])
  const del = req('DELETE', '/accounts/a-1')
  assert.deepEqual([del.status, del.body], [204, undefined])
})

test('Prefer picks the status code and the named example', () => {
  assert.equal(req('GET', '/accounts/a-1', { headers: { prefer: 'code=404' } }).status, 404)
  assert.deepEqual(
    req('GET', '/accounts', { headers: { prefer: 'code=401' } }).body,
    { code: 401, message: 'Unauthorized' },
    'a forced error skips validation',
  )
  assert.equal(req('GET', '/accounts/a-1', { headers: { prefer: 'example=savings' } }).body.type, 'SAVINGS')
  assert.equal(req('GET', '/accounts/a-1', { query: '__code=404' }).status, 404)
  assert.match(req('GET', '/accounts/a-1', { headers: { prefer: 'code=503' } }).headers['x-redline-mock-notes'], /no 503 response/)
})

test('request samples leave out read-only fields', () => {
  assert.deepEqual(sampleRequest(SPEC, SPEC.paths['/accounts'].post), {
    type: 'CHECKING',
    currency: 'USD',
    openedOn: '2026-01-15',
    balance: { amount: 1.5, currency: 'USD' },
  })
  assert.equal(sample(SPEC, { $ref: './other.yaml#/X' }), null, 'external refs are not followed')
})

test('an example that breaks its own schema is flagged in the notes', () => {
  const spec = {
    openapi: '3.0.0',
    info: {},
    paths: {
      '/x': {
        get: {
          responses: {
            200: {
              description: 'ok',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
                  example: { id: 'abc' },
                },
              },
            },
          },
        },
      },
    },
  }
  const r = mockRequest(spec, { method: 'GET', path: '/x', query: new URLSearchParams(), headers: {}, body: undefined })
  assert.deepEqual(r.body, { id: 'abc' }, 'the example is still returned as written')
  assert.match(r.headers['x-redline-mock-notes'], /example breaks its own schema: example.id must be integer, got string/)
})

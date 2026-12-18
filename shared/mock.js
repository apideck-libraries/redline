// Mock server for an OpenAPI 3 document: match a request to an operation, check it against the
// spec, answer from the spec's examples or with data generated from the schema. Stateless: a POST
// does not change what the next GET returns. Shared by the server and the browser ("Try it").

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']
const MAX_DEPTH = 8

// ---------------------------------------------------------------- $ref

/** Follows local $refs ("#/components/..."). External refs (other files) resolve to null. */
/** decodeURIComponent that keeps malformed input ("%E0") as it is instead of throwing. */
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function resolveRef(spec, node, seen = new Set()) {
  let n = node
  while (n && typeof n === 'object' && typeof n.$ref === 'string') {
    if (seen.has(n.$ref)) return null
    seen.add(n.$ref)
    if (!n.$ref.startsWith('#/')) return null
    n = n.$ref
      .slice(2)
      .split('/')
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), spec)
  }
  return n ?? null
}

const isExternal = (node) => node && typeof node === 'object' && typeof node.$ref === 'string' && !node.$ref.startsWith('#/')

/** Merges allOf parts into one schema (properties and required are combined). */
function flatten(spec, schema, depth = 0) {
  const s = resolveRef(spec, schema)
  if (!s || typeof s !== 'object' || !Array.isArray(s.allOf) || depth > MAX_DEPTH) return s
  const out = { ...s }
  delete out.allOf
  for (const part of s.allOf) {
    const p = flatten(spec, part, depth + 1)
    if (!p || typeof p !== 'object') continue
    for (const [k, v] of Object.entries(p)) {
      if (k === 'properties') out.properties = { ...out.properties, ...v }
      else if (k === 'required') out.required = [...new Set([...(out.required ?? []), ...v])]
      else if (!(k in out)) out[k] = v
    }
  }
  return out
}

// ---------------------------------------------------------------- matching

/** The path prefixes the spec's servers put in front of every path, e.g. "/accounting/v1". */
function serverPrefixes(spec) {
  const out = new Set([''])
  for (const s of Array.isArray(spec.servers) ? spec.servers : []) {
    if (typeof s?.url !== 'string') continue
    let url = s.url.replace(/\{([^}]+)\}/g, (_, v) => String(s.variables?.[v]?.default ?? ''))
    try {
      url = new URL(url, 'http://x').pathname
    } catch {
      continue
    }
    url = url.replace(/\/+$/, '')
    if (url) out.add(url)
  }
  return [...out].sort((a, b) => b.length - a.length)
}

/**
 * Finds the operation for a method and path. Literal segments beat {param} segments, so
 * /accounts/search wins over /accounts/{id}. Returns null, or { path, method, op, pathItem, params }.
 * `allowed` lists the methods the path has when only the method is wrong.
 */
export function matchOperation(spec, method, rawPath) {
  const m = method.toLowerCase()
  const paths = spec && typeof spec.paths === 'object' ? spec.paths : {}
  let best = null
  let allowed = null
  for (const prefix of serverPrefixes(spec)) {
    if (prefix && !rawPath.startsWith(prefix + '/') && rawPath !== prefix) continue
    const path = rawPath.slice(prefix.length) || '/'
    const segs = path.split('/').filter(Boolean)
    for (const [tpl, item] of Object.entries(paths)) {
      const tsegs = tpl.split('/').filter(Boolean)
      if (tsegs.length !== segs.length) continue
      const params = {}
      let score = 0
      let ok = true
      for (let i = 0; i < tsegs.length && ok; i++) {
        const t = tsegs[i]
        const whole = t.match(/^\{([^}]+)\}$/)
        if (whole) params[whole[1]] = safeDecode(segs[i])
        else if (t.includes('{')) {
          // A segment with a parameter inside, e.g. "{id}.json".
          const names = []
          const re = new RegExp(
            '^' + t.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{([^}]+)\\?\}/g, (_, n) => (names.push(n), '([^/]+)')) + '$',
          )
          const mm = safeDecode(segs[i]).match(re)
          if (!mm) ok = false
          else names.forEach((n, j) => (params[n] = mm[j + 1]))
        } else if (t === segs[i]) score += 2 ** (tsegs.length - i)
        else ok = false
      }
      if (!ok) continue
      const pathItem = resolveRef(spec, item) ?? {}
      if (!pathItem[m] || typeof pathItem[m] !== 'object') {
        allowed ??= METHODS.filter((x) => pathItem[x])
        continue
      }
      if (!best || score > best.score) best = { score, path: tpl, method: m, op: pathItem[m], pathItem, params }
    }
    if (best) break
  }
  return best ?? (allowed ? { allowed } : null)
}

// ---------------------------------------------------------------- validation

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)

/** Checks a value against a schema. Returns a list of { at, message }; empty means valid. */
export function validate(spec, schema, value, at = '', depth = 0, out = []) {
  if (depth > MAX_DEPTH || out.length > 50) return out
  if (isExternal(schema)) return out // cannot check what we cannot see
  const s = flatten(spec, schema, depth)
  if (!s || typeof s !== 'object') return out
  const where = at || 'body'
  if (value === null) {
    if (s.nullable || (Array.isArray(s.type) && s.type.includes('null'))) return out
    if (s.type) out.push({ at: where, message: 'must not be null' })
    return out
  }
  for (const key of ['oneOf', 'anyOf']) {
    if (Array.isArray(s[key]) && s[key].length) {
      const fits = s[key].filter((alt) => validate(spec, alt, value, at, depth + 1).length === 0).length
      if (fits === 0 || (key === 'oneOf' && fits > 1))
        out.push({
          at: where,
          message: fits === 0 ? `matches none of the ${key} alternatives` : `matches ${fits} oneOf alternatives, expected exactly 1`,
        })
      return out
    }
  }
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : []
  const actual = typeOf(value)
  if (types.length && !types.some((t) => t === actual || (t === 'number' && actual === 'integer'))) {
    out.push({ at: where, message: `must be ${types.join(' or ')}, got ${actual}` })
    return out
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    out.push({ at: where, message: `must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}` })
  }
  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength)
      out.push({ at: where, message: `must be at least ${s.minLength} characters` })
    if (s.maxLength !== undefined && value.length > s.maxLength)
      out.push({ at: where, message: `must be at most ${s.maxLength} characters` })
    if (typeof s.pattern === 'string' && patternIsSafe(s.pattern, value)) {
      try {
        if (!new RegExp(s.pattern, 'u').test(value)) out.push({ at: where, message: `must match ${s.pattern}` })
      } catch {
        /* a pattern JS cannot compile is not the caller's fault */
      }
    }
    const fmt = FORMATS[s.format]
    if (fmt && !fmt.test(value)) out.push({ at: where, message: `must be a valid ${s.format}` })
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && (s.exclusiveMinimum === true ? value <= s.minimum : value < s.minimum))
      out.push({ at: where, message: `must be ${s.exclusiveMinimum === true ? '>' : '≥'} ${s.minimum}` })
    if (s.maximum !== undefined && (s.exclusiveMaximum === true ? value >= s.maximum : value > s.maximum))
      out.push({ at: where, message: `must be ${s.exclusiveMaximum === true ? '<' : '≤'} ${s.maximum}` })
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) out.push({ at: where, message: `must have at least ${s.minItems} items` })
    if (s.maxItems !== undefined && value.length > s.maxItems) out.push({ at: where, message: `must have at most ${s.maxItems} items` })
    if (s.items) value.slice(0, 100).forEach((v, i) => validate(spec, s.items, v, `${where}[${i}]`, depth + 1, out))
  }
  if (actual === 'object') {
    const props = s.properties ?? {}
    for (const r of Array.isArray(s.required) ? s.required : []) {
      const p = resolveRef(spec, props[r])
      if (value[r] === undefined && !p?.readOnly) out.push({ at: `${where}.${r}`, message: 'is required' })
    }
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const p = resolveRef(spec, props[k])
        if (p?.readOnly) out.push({ at: `${where}.${k}`, message: 'is read-only' })
        else validate(spec, props[k], v, `${where}.${k}`, depth + 1, out)
      } else if (s.additionalProperties === false) out.push({ at: `${where}.${k}`, message: 'is not a known property' })
      else if (s.additionalProperties && typeof s.additionalProperties === 'object')
        validate(spec, s.additionalProperties, v, `${where}.${k}`, depth + 1, out)
    }
  }
  return out
}

const FORMATS = {
  'date-time': /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
}

/** Turns a query, path or header string into the type its schema asks for, so "5" can be an integer. */
function coerce(spec, schema, raw) {
  const s = flatten(spec, schema) ?? {}
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type
  if (t === 'integer' || t === 'number') return raw.trim() !== '' && !Number.isNaN(Number(raw)) ? Number(raw) : raw
  if (t === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : raw
  if (t === 'array') {
    const items = raw.split(',')
    return s.items ? items.map((x) => coerce(spec, s.items, x)) : items
  }
  return raw
}

// ---------------------------------------------------------------- example data

/** Example data for a schema: its own example, else default, else the first enum value, else generated. */
export function sample(spec, schema, { depth = 0, write = false, name = '' } = {}) {
  if (depth > MAX_DEPTH) return null
  if (isExternal(schema)) return null
  const s = flatten(spec, schema, depth)
  if (!s || typeof s !== 'object') return null
  if (s.example !== undefined) return s.example
  if (Array.isArray(s.examples) && s.examples.length) return s.examples[0]
  if (s.default !== undefined) return s.default
  if (Array.isArray(s.enum) && s.enum.length) return s.enum[0]
  for (const key of ['oneOf', 'anyOf'])
    if (Array.isArray(s[key]) && s[key].length) return sample(spec, s[key][0], { depth: depth + 1, write, name })
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : (s.type ?? (s.properties ? 'object' : s.items ? 'array' : undefined))
  switch (t) {
    case 'object': {
      const out = {}
      for (const [k, v] of Object.entries(s.properties ?? {})) {
        const p = resolveRef(spec, v)
        // Requests leave out read-only fields; responses leave out write-only ones.
        if ((write && p?.readOnly) || (!write && p?.writeOnly)) continue
        out[k] = sample(spec, v, { depth: depth + 1, write, name: k })
      }
      return out
    }
    case 'array': {
      const n = Math.max(1, s.minItems ?? 1)
      return Array.from({ length: n }, () => sample(spec, s.items ?? {}, { depth: depth + 1, write, name }))
    }
    case 'integer':
      return s.minimum !== undefined ? Math.ceil(s.minimum) : s.maximum !== undefined ? Math.min(1, Math.floor(s.maximum)) : 1
    case 'number':
      return s.minimum !== undefined ? s.minimum : s.maximum !== undefined ? Math.min(1.5, s.maximum) : 1.5
    case 'boolean':
      return true
    case 'string':
      return sampleString(s, name)
    default:
      return null
  }
}

function sampleString(s, name) {
  const byFormat = {
    'date-time': '2026-01-15T09:30:00Z',
    date: '2026-01-15',
    time: '09:30:00',
    uuid: '3f2b8c1e-5d4a-4c7b-9e2f-1a6d8b0c4e5f',
    email: 'jane.doe@example.com',
    uri: 'https://example.com/resource',
    url: 'https://example.com/resource',
    hostname: 'example.com',
    ipv4: '192.0.2.10',
    byte: 'U3dhZ2dlciByb2Nrcw==',
  }
  if (byFormat[s.format]) return byFormat[s.format]
  let v = name ? `${name}-example` : 'string'
  if (/currency/i.test(name)) v = 'USD'
  else if (/id$/i.test(name)) v = `${name.replace(/id$/i, '') || 'id'}-0001`
  if (s.maxLength !== undefined && v.length > s.maxLength) v = v.slice(0, s.maxLength)
  if (s.minLength !== undefined && v.length < s.minLength) v = v.padEnd(s.minLength, 'x')
  return v
}

/** The request body example for an operation: the spec's own example if any, else generated. */
export function sampleRequest(spec, op) {
  const rb = resolveRef(spec, op?.requestBody)
  const media = pickMedia(rb?.content)
  if (!media) return undefined
  return exampleOf(spec, media.media, true)
}

function pickMedia(content) {
  if (!content || typeof content !== 'object') return null
  const types = Object.keys(content)
  const type = types.find((t) => /json/i.test(t)) ?? types[0]
  return type ? { type, media: content[type] ?? {} } : null
}

function exampleOf(spec, media, write, exampleName) {
  if (media.examples && typeof media.examples === 'object') {
    const entries = Object.entries(media.examples)
    const chosen = (exampleName && entries.find(([k]) => k === exampleName)) || entries[0]
    if (chosen) {
      const ex = resolveRef(spec, chosen[1])
      if (ex && ex.value !== undefined) return ex.value
    }
  }
  if (media.example !== undefined) return media.example
  return sample(spec, media.schema, { write })
}

// ---------------------------------------------------------------- the mock itself

/**
 * Answers one request against a spec.
 * spec: the parsed OpenAPI document.
 * req: method, path, query (URLSearchParams), headers (lower-case names), body (parsed JSON, or undefined).
 * Returns status, headers and a JSON-serializable body (undefined for no body).
 */
/**
 * The value to send for a parameter when trying the mock. A credential header gets a neutral token,
 * never the spec's example: examples are often malformed JWTs ("eyJ...") that edge firewalls block,
 * and the mock checks only that the header is there.
 */
/**
 * Whether testing this spec pattern against this value is safe to run. JavaScript regexes have no
 * time limit, and a spec pattern with a repeated group that itself repeats, such as ^(a+)+$, can take
 * minutes on a 30-character string, blocking the whole server. Such patterns are not checked, and
 * no pattern is tested against a value longer than 512 characters.
 */
export function patternIsSafe(pattern, value) {
  if (pattern.length > 1000 || value.length > 512) return false
  const groups = [{ repeats: false }]
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '[') {
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1
      continue
    }
    if (c === '(') groups.push({ repeats: false })
    else if (c === ')') {
      const inner = groups.length > 1 ? groups.pop() : { repeats: false }
      const next = pattern[i + 1]
      const quantified = next === '*' || next === '+' || (next === '{' && /^\{\d*,\d*\}/.test(pattern.slice(i + 1)))
      if (inner.repeats && quantified) return false
      if (inner.repeats || quantified) groups[groups.length - 1].repeats = true
    } else if (c === '*' || c === '+' || (c === '{' && /^\{\d+,\}/.test(pattern.slice(i)))) groups[groups.length - 1].repeats = true
  }
  return true
}

export function tryValue(spec, p) {
  if (p.in === 'header' && p.name.toLowerCase() === 'authorization') return 'Bearer redline-mock-token'
  return (
    p.example ??
    (p.examples ? resolveRef(spec, Object.values(p.examples)[0])?.value : undefined) ??
    sample(spec, p.schema, { name: p.name })
  )
}

export function mockRequest(spec, req) {
  const notes = []
  if (!spec || typeof spec !== 'object' || !spec.paths) return problem(422, 'This version has no paths to mock')
  if (spec.swagger) return problem(422, 'The mock supports OpenAPI 3 documents; this is Swagger 2')
  const match = matchOperation(spec, req.method, req.path)
  if (!match)
    return problem(404, `No operation matches ${req.method.toUpperCase()} ${req.path}`, { paths: Object.keys(spec.paths).slice(0, 50) })
  if (!match.op)
    return {
      ...problem(405, `${req.method.toUpperCase()} is not defined for ${req.path}`),
      headers: { allow: match.allowed.map((m) => m.toUpperCase()).join(', ') },
    }
  const { op, pathItem } = match

  // Parameters: operation-level overrides path-level with the same name and location.
  const params = new Map()
  for (const p of [...(pathItem.parameters ?? []), ...(op.parameters ?? [])]) {
    const r = resolveRef(spec, p)
    if (r?.name && r?.in) params.set(`${r.in}:${r.name.toLowerCase()}`, r)
  }
  const errors = []
  for (const p of params.values()) {
    let raw
    if (p.in === 'path') raw = match.params[p.name]
    else if (p.in === 'query')
      raw = req.query.has(p.name)
        ? req.query.getAll(p.name).length > 1
          ? req.query.getAll(p.name).join(',')
          : req.query.get(p.name)
        : undefined
    else if (p.in === 'header') raw = req.headers[p.name.toLowerCase()]
    else if (p.in === 'cookie') raw = cookieOf(req.headers.cookie, p.name)
    if (raw === undefined || raw === '') {
      if (p.required || p.in === 'path') errors.push({ at: `${p.in}.${p.name}`, message: 'is required' })
      continue
    }
    if (p.schema) for (const e of validate(spec, p.schema, coerce(spec, p.schema, raw), `${p.in}.${p.name}`)) errors.push(e)
  }

  // Body
  const rb = resolveRef(spec, op.requestBody)
  if (rb) {
    const media = pickMedia(rb.content)
    if (req.body === undefined) {
      if (rb.required) errors.push({ at: 'body', message: 'is required' })
    } else if (media?.media?.schema) {
      if (!/json/i.test(media.type)) notes.push(`request body checked as JSON; the spec declares ${media.type}`)
      for (const e of validate(spec, media.media.schema, req.body, 'body')) errors.push(e)
    }
  } else if (req.body !== undefined && ['get', 'delete', 'head'].includes(match.method)) {
    notes.push('this operation declares no request body; it was ignored')
  }

  // Which response: Prefer: code=404 (or ?__code=404), else the first 2xx, else default.
  const prefer = parsePrefer(req.headers.prefer)
  const wanted = prefer.code ?? req.query.get('__code') ?? null
  const responses = op.responses && typeof op.responses === 'object' ? op.responses : {}
  const codes = Object.keys(responses)

  if (errors.length && !wanted) {
    const code = codes.find((c) => c === '400') ?? codes.find((c) => c === '422') ?? '400'
    return {
      status: Number(code),
      headers: mockHeaders(match, notes),
      body: { error: 'Request does not match the spec', operation: `${match.method.toUpperCase()} ${match.path}`, details: errors },
    }
  }

  let code = wanted && responses[wanted] ? wanted : null
  if (wanted && !code) notes.push(`no ${wanted} response in the spec; used the default`)
  code ??=
    codes.filter((c) => /^2\d\d$/.test(c)).sort()[0] ?? codes.find((c) => /^2XX$/i.test(c)) ?? (responses.default ? 'default' : codes[0])
  if (!code) return { status: 204, headers: mockHeaders(match, [...notes, 'the operation declares no responses']), body: undefined }

  const resp = resolveRef(spec, responses[code]) ?? {}
  const status = /^\d{3}$/.test(code) ? Number(code) : code === 'default' ? 200 : Number(code[0] + '00')
  const media = pickMedia(resp.content)
  const headers = mockHeaders(match, notes)
  for (const [name, h] of Object.entries(resp.headers ?? {})) {
    const hr = resolveRef(spec, h)
    const v = hr?.example ?? (hr?.schema ? sample(spec, hr.schema, { name }) : undefined)
    if (v !== undefined && v !== null && typeof v !== 'object') headers[name.toLowerCase()] = String(v)
  }
  if (!media || status === 204) return { status, headers, body: undefined }
  if (isExternal(media.media.schema)) notes.push('the response schema is in another file; it cannot be generated')
  headers['content-type'] = /json/i.test(media.type) ? 'application/json' : media.type
  const body = exampleOf(spec, media.media, false, prefer.example)
  // A design review wants to know when the spec contradicts itself: check the example against its schema.
  if (media.media.schema && (media.media.example !== undefined || media.media.examples)) {
    const wrong = validate(spec, media.media.schema, body, 'example')
    if (wrong.length)
      notes.push(
        `the spec's example breaks its own schema: ${wrong
          .slice(0, 3)
          .map((e) => `${e.at} ${e.message}`)
          .join(', ')}${wrong.length > 3 ? ` (+${wrong.length - 3} more)` : ''}`,
      )
  }
  headers['x-redline-mock-notes'] = notes.join('; ') || undefined
  return { status, headers, body }
}

function mockHeaders(match, notes) {
  return {
    'x-redline-mock-operation': `${match.method.toUpperCase()} ${match.path}`,
    ...(match.op.operationId ? { 'x-redline-mock-operation-id': match.op.operationId } : {}),
    ...(notes.length ? { 'x-redline-mock-notes': notes.join('; ') } : {}),
  }
}

function problem(status, message, extra = {}) {
  return { status, headers: {}, body: { error: message, ...extra } }
}

function parsePrefer(h) {
  const out = {}
  for (const part of String(h ?? '').split(/[,;]/)) {
    const [k, v] = part.trim().split('=')
    if (k && v) out[k.trim().toLowerCase()] = v.trim().replace(/^"|"$/g, '')
  }
  return out
}

function cookieOf(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return v.join('=')
  }
  return undefined
}

// Spec indexing shared by the server and the browser.
//
// Every comment thread is anchored to a JSON Pointer (RFC 6901) into the parsed
// spec, not to a line number, so a thread follows its node across versions.
// This module maps pointers <-> source lines, imports inline review comments
// ("# apideck: ..."), writes threads back out as inline comments, and diffs versions.

import { parseDocument, LineCounter, isMap, isSeq, isPair, isScalar, stringify } from 'yaml'

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

// ---------------------------------------------------------------- pointers

export const escapeSegment = (s) => String(s).replace(/~/g, '~0').replace(/\//g, '~1')
export const unescapeSegment = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~')

export const splitPointer = (ptr) => (ptr === '' ? [] : ptr.slice(1).split('/').map(unescapeSegment))
export const joinPointer = (segments) => segments.map((s) => '/' + escapeSegment(s)).join('')
export const childPointer = (ptr, key) => ptr + '/' + escapeSegment(key)

export function getAt(data, ptr) {
  let cur = data
  for (const seg of splitPointer(ptr)) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = Array.isArray(cur) ? cur[Number(seg)] : cur[seg]
    if (cur === undefined) return undefined
  }
  return cur
}

export const hasPointer = (data, ptr) => ptr === '' || getAt(data, ptr) !== undefined

/** A pointer for a local $ref ("#/components/schemas/X"), or null for remote refs. */
/** decodeURIComponent that keeps malformed input ("%E0") as it is instead of throwing. */
export const safeDecode = (s) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}
export const refToPointer = (ref) => (typeof ref === 'string' && ref.startsWith('#') ? safeDecode(ref.slice(1)) : null)

// ---------------------------------------------------------------- hashing

export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  return (
    '{' +
    Object.keys(v)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(v[k]))
      .join(',') +
    '}'
  )
}

/** Short FNV-1a hash of a node's content, to tell "changed since the comment". */
export function nodeHash(data, ptr) {
  const s = stableStringify(getAt(data, ptr))
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

// ---------------------------------------------------------------- index

/**
 * Parse a YAML or JSON spec and index every node.
 * @returns {{ data: any, errors: string[], format: 'yaml'|'json', lines: string[],
 *   nodes: Map<string, {line:number, endLine:number}>,
 *   lineToPointer: string[], lineStartPointer: (string|undefined)[] }}
 *   Line arrays are 1-based (index 0 unused).
 */
export function indexSpec(source) {
  const lineCounter = new LineCounter()
  const doc = parseDocument(source, { lineCounter, uniqueKeys: false, prettyErrors: false })
  const errors = doc.errors.map((e) => e.message)
  const lines = source.split('\n')
  const lineCount = lines.length
  const nodes = new Map()
  const lineToPointer = Array.from({ length: lineCount + 1 }, () => '')
  const lineStartPointer = Array.from({ length: lineCount + 1 })
  const lineOf = (offset) => lineCounter.linePos(Math.min(offset, source.length)).line

  const record = (ptr, start, end) => {
    const line = lineOf(start)
    // valueEnd points one past the last char; a trailing newline belongs to the next line.
    let endLine = lineOf(Math.max(start, end - 1))
    if (endLine < line) endLine = line
    nodes.set(ptr, { line, endLine })
    // Pre-order walk: children overwrite their parent, so each line ends on its deepest node.
    for (let l = line; l <= endLine; l++) lineToPointer[l] = ptr
    if (lineStartPointer[line] === undefined) lineStartPointer[line] = ptr
  }

  const walk = (node, ptr) => {
    if (isMap(node)) {
      for (const pair of node.items) {
        if (!isPair(pair) || !pair.key) continue
        const key = isScalar(pair.key) ? pair.key.value : String(pair.key)
        const child = childPointer(ptr, key)
        const start = pair.key.range?.[0]
        if (start === undefined) continue
        const end = pair.value?.range?.[1] ?? pair.key.range[1]
        record(child, start, end)
        walk(pair.value, child)
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, i) => {
        if (!item?.range) return
        const child = childPointer(ptr, i)
        record(child, item.range[0], item.range[1])
        walk(item, child)
      })
    }
  }

  nodes.set('', { line: 1, endLine: lineCount })
  if (doc.contents) walk(doc.contents, '')
  let data = null
  if (!errors.length || doc.contents) {
    try {
      // A bounded alias count: a few hundred bytes of nested aliases can otherwise expand to billions of nodes.
      data = doc.toJS({ maxAliasCount: 1000 })
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
    }
  }
  const format = /^\s*[{[]/.test(source) ? 'json' : 'yaml'
  return { data, errors, format, lines, nodes, lineToPointer, lineStartPointer }
}

/** The node a click on a source line means: the outermost node starting there, else the deepest one around it. */
export function pointerForLine(index, line) {
  return index.lineStartPointer[line] ?? index.lineToPointer[line] ?? ''
}

// ---------------------------------------------------------------- labels

const lastSegment = (ptr) => splitPointer(ptr).pop() ?? ''

/** Human label for a pointer, e.g. "GET /accounts › parameters › limit". */
export function labelFor(data, ptr) {
  const segs = splitPointer(ptr)
  if (segs.length === 0) return 'Document'
  const parts = []
  let cur = data
  let i = 0
  if (segs[0] === 'paths' && segs.length >= 2) {
    const method = segs[2]
    if (method && HTTP_METHODS.includes(method)) {
      parts.push(`${method.toUpperCase()} ${segs[1]}`)
      i = 3
    } else {
      parts.push(segs[1])
      i = 2
    }
    cur = getAt(data, joinPointer(segs.slice(0, i)))
  } else if (segs[0] === 'components' && segs.length >= 3) {
    parts.push(segs[2])
    i = 3
    cur = getAt(data, joinPointer(segs.slice(0, 3)))
  }
  for (; i < segs.length; i++) {
    const seg = segs[i]
    const next = cur?.[Array.isArray(cur) ? Number(seg) : seg]
    if (Array.isArray(cur)) {
      const named = next?.name ?? (next?.$ref ? lastSegment(refToPointer(next.$ref) ?? next.$ref) : undefined)
      parts.push(named ? String(named) : `[${seg}]`)
    } else if (seg !== 'properties') {
      parts.push(seg)
    }
    cur = next
  }
  return parts.join(' › ')
}

// ---------------------------------------------------------------- import inline comments

// "# apideck: text" — a short handle, a colon, then the comment.
const HANDLE_RE = /^(\s*)# ?([A-Za-z][\w.-]{0,30}):\s?(.*)$/
const COMMENT_RE = /^(\s*)#\s?(.*)$/

/**
 * Turn inline review comments into threads. A block of consecutive comment lines whose
 * first line is "# handle: ..." becomes one comment by "handle", anchored to the node on
 * the next non-comment line. With includeAnonymous, blocks without a handle are imported
 * too, by "source".
 * @returns {{author:string, body:string, pointer:string, line:number, startLine:number, endLine:number}[]}
 */
export function extractInlineComments(index, { includeAnonymous = false } = {}) {
  const { lines } = index
  const out = []
  // Handles that open a comment block. Inside a block, only these start a new comment, so
  // prose such as "# the request body includes:" stays part of the comment it is in.
  const known = new Set()
  lines.forEach((l, n) => {
    const m = l.match(HANDLE_RE)
    if (m && (n === 0 || !COMMENT_RE.test(lines[n - 1]))) known.add(m[2])
  })
  const startsComment = (l) => {
    const m = l.match(HANDLE_RE)
    return Boolean(m && known.has(m[2]))
  }
  // "#" inside a multi-line string is text. Named comments there are still imported, since
  // reviewers do write "# apideck:" notes inside descriptions; anonymous ones are not.
  const inBlockScalar = (line) => {
    const ptr = index.lineToPointer[line]
    const node = index.nodes.get(ptr)
    return Boolean(node && node.line < line && typeof getAt(index.data, ptr) === 'string')
  }
  let i = 1
  while (i <= lines.length) {
    const text = lines[i - 1]
    const handle = startsComment(text) ? text.match(HANDLE_RE) : null
    const anon = !handle && includeAnonymous && !inBlockScalar(i) ? text.match(COMMENT_RE) : null
    if (!handle && !anon) {
      i++
      continue
    }
    const startLine = i
    const author = handle ? handle[2] : 'source'
    const body = [handle ? handle[3] : anon[2]]
    i++
    // A block ends at a non-comment line, or where the next "handle:" comment starts.
    while (i <= lines.length && COMMENT_RE.test(lines[i - 1]) && !startsComment(lines[i - 1])) {
      body.push(lines[i - 1].match(COMMENT_RE)[2])
      i++
    }
    const endLine = i - 1
    let target = i
    while (target <= lines.length && (/^\s*$/.test(lines[target - 1]) || COMMENT_RE.test(lines[target - 1]))) target++
    const anchorLine = target <= lines.length ? target : endLine
    const text2 = body.join('\n').trim()
    if (text2) out.push({ author, body: text2, pointer: pointerForLine(index, anchorLine), line: anchorLine, startLine, endLine })
  }
  return out
}

// ---------------------------------------------------------------- export

const toCommentLines = (indent, author, body, prefix = '') => {
  const bodyLines = body.split('\n')
  return bodyLines.map((l, n) => {
    const lead = n === 0 ? `${prefix}${author}: ` : ' '.repeat(prefix.length + author.length + 2)
    return `${indent}# ${lead}${l}`.trimEnd()
  })
}

/**
 * Write threads back into the spec as inline comments, in the "# handle: text" form that
 * importInline reads. JSON sources are converted to YAML first, since JSON has no comments.
 * @param {string} source
 * @param {{pointer:string, status:string, comments:{author:string, body:string}[]}[]} threads
 * @param {{ removeLines?: Set<number> }} opts  source lines to drop (comments imported from this source)
 */
export function exportAnnotatedYaml(source, threads, { removeLines = new Set() } = {}) {
  let index = indexSpec(source)
  let src = source
  if (index.format === 'json') {
    src = stringify(index.data, { lineWidth: 0 })
    index = indexSpec(src)
    removeLines = new Set()
  }
  const inserts = new Map()
  const detached = []
  for (const t of threads) {
    const node = index.nodes.get(t.pointer)
    if (!node || t.pointer === '') {
      detached.push(t)
      continue
    }
    const at = node.line
    const indent = index.lines[at - 1].match(/^(\s*)/)?.[1] ?? ''
    const block = []
    t.comments.forEach((c, n) => block.push(...toCommentLines(indent, c.author, c.body, n === 0 ? '' : 're ')))
    if (t.status === 'resolved') block[0] = block[0].replace('# ', '# [resolved] ')
    inserts.set(at, [...(inserts.get(at) ?? []), ...block])
  }
  const out = []
  if (detached.length) {
    out.push('# Comments whose node no longer exists in this version:')
    for (const t of detached)
      t.comments.forEach((c, n) => out.push(...toCommentLines('', c.author, c.body, n === 0 ? `(${t.pointer}) ` : 're ')))
    out.push('')
  }
  index.lines.forEach((l, i) => {
    const line = i + 1
    if (inserts.has(line)) out.push(...inserts.get(line))
    if (!removeLines.has(line)) out.push(l)
  })
  return out.join('\n')
}

/** A Markdown review report, threads in source order. */
export function exportMarkdown(title, source, threads) {
  const index = indexSpec(source)
  const lineFor = (t) => index.nodes.get(t.pointer)?.line ?? Number.MAX_SAFE_INTEGER
  const sorted = [...threads].sort((a, b) => lineFor(a) - lineFor(b))
  const out = [`# Review: ${title}`, '', `${threads.length} threads, ${threads.filter((t) => t.status === 'open').length} open.`, '']
  for (const t of sorted) {
    const line = index.nodes.get(t.pointer)?.line
    const where = line ? `line ${line}` : 'detached'
    out.push(`## ${labelFor(index.data, t.pointer)}`, '', `\`${t.pointer || '/'}\` · ${where} · ${t.status}`, '')
    for (const c of t.comments) out.push(`**${c.author}:** ${c.body.replace(/\n/g, '  \n')}`, '')
  }
  return out.join('\n')
}

// ---------------------------------------------------------------- diff

/** The units a reviewer thinks in: operations, components and schema properties. */
function diffUnits(data) {
  const units = new Map()
  if (!data || typeof data !== 'object') return units
  for (const key of Object.keys(data)) if (key !== 'paths' && key !== 'components') units.set(childPointer('', key), data[key])
  for (const [path, item] of Object.entries(data.paths ?? {})) {
    if (!item || typeof item !== 'object') continue
    for (const [method, op] of Object.entries(item)) {
      const ptr = joinPointer(['paths', path, method])
      units.set(ptr, op)
    }
  }
  for (const [kind, group] of Object.entries(data.components ?? {})) {
    for (const [name, value] of Object.entries(group ?? {})) {
      const ptr = joinPointer(['components', kind, name])
      if (kind === 'schemas' && value && typeof value === 'object' && value.properties) {
        const { properties, ...rest } = value
        units.set(ptr, rest)
        for (const [prop, schema] of Object.entries(properties)) units.set(childPointer(childPointer(ptr, 'properties'), prop), schema)
      } else units.set(ptr, value)
    }
  }
  return units
}

/** @returns {{added:string[], removed:string[], changed:string[]}} */
export function diffSpecs(before, after) {
  const a = diffUnits(before)
  const b = diffUnits(after)
  const added = [],
    removed = [],
    changed = []
  for (const [ptr, v] of b) {
    if (!a.has(ptr)) added.push(ptr)
    else if (stableStringify(a.get(ptr)) !== stableStringify(v)) changed.push(ptr)
  }
  for (const ptr of a.keys()) if (!b.has(ptr)) removed.push(ptr)
  return { added, removed, changed }
}

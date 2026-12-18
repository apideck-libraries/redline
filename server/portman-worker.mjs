// Runs Portman once, in its own process: Portman writes to ./tmp, prints a lot and can call
// process.exit, none of which belongs inside the API server. The parent sets cwd to a temp dir.
//   node portman-worker.mjs <spec.json> <out.json> <baseUrl> <collectionName> [shareToken]
import fs from 'node:fs'
import path from 'node:path'
import portmanModule from '@apideck/portman/dist/Portman.js'
import { resolveRef, tryValue } from '../shared/mock.js'

const { Portman } = portmanModule
const [specFile, outFile, baseUrl, name, share = ''] = process.argv.slice(2)
const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'))

// Contract tests for every operation: status, content type, JSON body, schema, declared headers.
const config = {
  version: 1.0,
  tests: {
    contractTests: [
      { openApiOperation: '*::/*', statusSuccess: { enabled: true } },
      { openApiOperation: '*::/*', contentType: { enabled: true } },
      { openApiOperation: '*::/*', jsonBody: { enabled: true } },
      { openApiOperation: '*::/*', schemaValidation: { enabled: true } },
      { openApiOperation: '*::/*', headersPresent: { enabled: true } },
    ],
  },
  // The link token is a collection variable, sent as a header only when set, so the same collection
  // runs against a real implementation by changing baseUrl and clearing redlineShare.
  globals: {
    collectionPreRequestScripts: [
      "const t = pm.variables.get('redlineShare'); if (t) { pm.request.headers.upsert({ key: 'x-redline-share', value: t }) }",
    ],
  },
}
const configFile = path.resolve('portman-config.json')
fs.writeFileSync(configFile, JSON.stringify(config))

await new Portman({
  local: path.resolve(specFile),
  oaLocal: path.resolve(specFile),
  output: path.resolve(outFile),
  baseUrl,
  includeTests: true,
  bundleContractTests: true,
  portmanConfigFile: configFile,
  portmanConfigPath: configFile,
  collectionName: name,
  runNewman: false,
  syncPostman: false,
  ignoreCircularRefs: true,
  warn: false,
}).run()
if (!fs.existsSync(outFile)) {
  console.error('Portman produced no collection')
  process.exit(3)
}

// Post-process: keep only the contract-test folder, and make every request valid against the spec
// out of the box. openapi-to-postman drops an `Authorization` header parameter (it treats it as auth)
// and leaves required values empty, so a run against the mock would only test the 400 path.
const c = JSON.parse(fs.readFileSync(outFile, 'utf8'))
c.item = c.item.filter((i) => i.name === 'Contract Tests').flatMap((i) => i.item)
const vars = new Map([
  ['baseUrl', baseUrl],
  ['redlineShare', share],
])
const text = (v) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
const leaves = (items) => items.flatMap((i) => (i.request ? [i] : leaves(i.item ?? [])))
for (const item of leaves(c.item)) {
  const r = item.request
  const tpl = '/' + (r.url.path ?? []).map((s) => (s.startsWith(':') ? `{${s.slice(1)}}` : s)).join('/')
  const pathItem = spec.paths?.[tpl]
  const op = pathItem?.[r.method.toLowerCase()]
  if (!op) continue
  const params = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])].map((p) => resolveRef(spec, p)).filter(Boolean)
  for (const p of params) {
    const value = text(tryValue(spec, p))
    if (p.in === 'header' && p.required && !(r.header ?? []).some((h) => h.key.toLowerCase() === p.name.toLowerCase())) {
      const v = p.name.replace(/[^\w]/g, '')
      ;(r.header ??= []).push({ key: p.name, value: `{{${v}}}` })
      if (!vars.has(v)) vars.set(v, value)
    }
    // openapi-to-postman writes type placeholders such as <date> or <string>: replace them with a real value.
    const placeholder = (v) => !v || /^<[^>]+>$/.test(v)
    if (p.in === 'path') for (const uv of r.url.variable ?? []) if (uv.key === p.name && placeholder(uv.value)) uv.value = value
    if (p.in === 'query') {
      for (const q of r.url.query ?? []) {
        if (q.key !== p.name) continue
        if (!p.required) q.disabled = true
        else if (placeholder(q.value)) q.value = value
      }
    }
  }
}
c.variable = [...vars].map(([key, value]) => ({ key, value, type: 'string' }))
fs.writeFileSync(outFile, JSON.stringify(c, null, 2))

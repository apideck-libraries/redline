// "Try it": call the live mock for one operation from its card. Parameters and the body are
// pre-filled from the spec's examples (or generated from the schema); the response shows what a
// client of this design would get, including the 400 a request that breaks the spec gets.

import { useMemo, useState } from 'react'
import { resolveRef, sampleRequest, tryValue } from '../../shared/mock.js'
import { api, shareToken } from '../api'
import { useReview } from '../review'

interface Param {
  name: string
  in: 'path' | 'query' | 'header' | 'cookie'
  required: boolean
  schema: any
  example: string
}

interface Result {
  status: number
  ms: number
  type: string
  notes: string | null
  operation: string | null
  body: string
}

/** The base URL of the mock for one version of a review, e.g. https://host/api/mock/<doc>/v2 */
export function mockBase(documentId: string, versionNumber: number) {
  return `${location.origin}/api/mock/${documentId}/v${versionNumber}`
}

const toText = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))

export function TryIt({ path, method, op, pathItem }: { path: string; method: string; op: any; pathItem: any }) {
  const { data, documentId, versionNumber } = useReview()
  const [open, setOpen] = useState(false)

  const params = useMemo<Param[]>(() => {
    const byKey = new Map<string, any>()
    for (const p of [...(pathItem?.parameters ?? []), ...(op?.parameters ?? [])]) {
      const r = resolveRef(data, p)
      if (r?.name && r?.in) byKey.set(`${r.in}:${r.name}`, r)
    }
    return [...byKey.values()]
      .filter((p) => p.in !== 'cookie')
      .map((p) => ({
        name: p.name,
        in: p.in,
        required: Boolean(p.required) || p.in === 'path',
        schema: p.schema,
        // Only required ones start filled in; optional ones start empty so the call is minimal.
        example: p.required || p.in === 'path' ? toText(tryValue(data, p)) : '',
      }))
  }, [data, op, pathItem])

  const hasBody = Boolean(op?.requestBody)
  const [values, setValues] = useState<Record<string, string>>({})
  const [body, setBody] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)

  const valueOf = (p: Param) => values[`${p.in}:${p.name}`] ?? p.example
  const bodyText = body ?? (hasBody ? JSON.stringify(sampleRequest(data, op) ?? {}, null, 2) : '')
  const codes = Object.keys(op?.responses ?? {})

  const build = () => {
    let url = path.replace(/\{([^}]+)\}/g, (_, n) =>
      encodeURIComponent(valueOf(params.find((p) => p.in === 'path' && p.name === n)!) ?? ''),
    )
    const qs = new URLSearchParams()
    for (const p of params) if (p.in === 'query' && valueOf(p) !== '') qs.set(p.name, valueOf(p))
    url = mockBase(documentId, versionNumber) + url + (qs.toString() ? `?${qs}` : '')
    const headers: Record<string, string> = {}
    for (const p of params) if (p.in === 'header' && valueOf(p) !== '') headers[p.name] = valueOf(p)
    if (code) headers['Prefer'] = `code=${code}`
    if (hasBody && bodyText.trim()) headers['Content-Type'] = 'application/json'
    return { url, headers }
  }

  const send = async () => {
    setBusy(true)
    setError(undefined)
    const { url, headers } = build()
    const share = shareToken()
    const t0 = performance.now()
    try {
      const res = await fetch(url, {
        method: method.toUpperCase(),
        headers: { ...headers, ...(share ? { 'x-redline-share': share } : {}) },
        body: hasBody && bodyText.trim() ? bodyText : undefined,
      })
      const text = await res.text()
      let pretty = text
      try {
        pretty = text ? JSON.stringify(JSON.parse(text), null, 2) : ''
      } catch {
        /* not JSON: show as is */
      }
      setResult({
        status: res.status,
        ms: Math.round(performance.now() - t0),
        type: res.headers.get('content-type') ?? '',
        notes: res.headers.get('x-redline-mock-notes'),
        operation: res.headers.get('x-redline-mock-operation'),
        body: pretty,
      })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const curl = async () => {
    const { url, headers } = build()
    // A curl runs outside this browser, so it needs a link token: a guest's own, or for the owner
    // the review's mock view link (listed in Share as "Postman collection (mock access)").
    const share = shareToken() ?? (await api.mockLink(documentId)).token
    const parts = [`curl -i -X ${method.toUpperCase()} '${share ? url + (url.includes('?') ? '&' : '?') + 'share=' + share : url}'`]
    for (const [k, v] of Object.entries(headers)) parts.push(`  -H '${k}: ${v.replace(/'/g, "'\\''")}'`)
    if (hasBody && bodyText.trim()) parts.push(`  --data '${bodyText.replace(/'/g, "'\\''")}'`)
    return parts.join(' \\\n')
  }

  if (!open) {
    return (
      <div className="try-closed">
        <button className="btn sm try-open" onClick={() => setOpen(true)}>
          ▶ Try it on the mock
        </button>
      </div>
    )
  }

  const invalidJson =
    hasBody &&
    bodyText.trim() !== '' &&
    (() => {
      try {
        JSON.parse(bodyText)
        return false
      } catch {
        return true
      }
    })()

  return (
    <section className="try" role="presentation" onClick={(e) => e.stopPropagation()}>
      <div className="try-head">
        <strong>Try it</strong>
        <span className="muted small">Live mock of v{versionNumber}. Nothing is stored; every call answers from the spec.</span>
        <button className="link small" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>

      {params.length > 0 && (
        <div className="try-params">
          {params.map((p) => (
            <div key={`${p.in}:${p.name}`} className="try-param">
              <label htmlFor={`try-${p.in}-${p.name}`}>
                <code>{p.name}</code>{' '}
                <span className="muted small">
                  {p.in}
                  {p.required ? ' · required' : ''}
                </span>
              </label>
              <input
                id={`try-${p.in}-${p.name}`}
                value={valueOf(p)}
                placeholder={p.required ? '' : 'optional'}
                onChange={(e) => setValues((v) => ({ ...v, [`${p.in}:${p.name}`]: e.target.value }))}
              />
            </div>
          ))}
        </div>
      )}

      {hasBody && (
        <label className="try-body">
          <span>
            Request body <span className="muted small">JSON, pre-filled from the spec; read-only fields left out</span>
          </span>
          <textarea
            spellCheck={false}
            value={bodyText}
            onChange={(e) => setBody(e.target.value)}
            rows={Math.min(14, bodyText.split('\n').length + 1)}
            className={invalidJson ? 'invalid' : ''}
          />
        </label>
      )}

      <div className="try-actions">
        <select value={code} onChange={(e) => setCode(e.target.value)} title="Which response the mock returns (Prefer: code=…)">
          <option value="">Respond as the spec says</option>
          {codes.map((c) => (
            <option key={c} value={c}>
              Force {c}
            </option>
          ))}
        </select>
        <button
          className="btn sm"
          onClick={async () => {
            await navigator.clipboard.writeText(await curl())
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          }}
          title={
            shareToken() ? 'curl with your link token' : "curl with the review's mock link token (listed in Share, where you can revoke it)"
          }
        >
          {copied ? 'Copied' : 'Copy as curl'}
        </button>
        <button className="btn sm primary" disabled={busy || invalidJson} onClick={send}>
          {busy ? 'Sending…' : `Send ${method.toUpperCase()}`}
        </button>
      </div>

      {error && <div className="error">{error}</div>}
      {result && (
        <div className="try-result">
          <div className="try-status">
            <span className={`status s${String(result.status)[0]}`}>{result.status}</span>
            <span className="muted small">
              {result.ms} ms{result.operation ? ` · ${result.operation}` : ''}
            </span>
          </div>
          {result.notes && <div className="callout small">{result.notes}</div>}
          {result.body ? <pre className="try-response">{result.body}</pre> : <div className="muted small">No body</div>}
        </div>
      )}
    </section>
  )
}

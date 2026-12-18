import { useMemo, useRef, useState } from 'react'
import { api, type User } from '../api'
import { indexSpec, extractInlineComments } from '../../shared/spec.js'

interface Props {
  user: User
  /** Set to add a version to an existing document; unset to create a new one. */
  documentId?: string
  nextNumber?: number
  onClose: () => void
  onDone: (result: { documentId: string; versionId: string }) => void
}

export function UploadDialog({ user, documentId, nextNumber, onClose, onDone }: Props) {
  const [source, setSource] = useState('')
  const [filename, setFilename] = useState<string>()
  const [name, setName] = useState('')
  const [label, setLabel] = useState('')
  const [importComments, setImportComments] = useState(true)
  const [includeAnonymous, setIncludeAnonymous] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [dragging, setDragging] = useState(false)
  const [url, setUrl] = useState('')
  const [fetching, setFetching] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  // Parse locally so the reviewer sees what will be imported before submitting.
  const preview = useMemo(() => {
    if (!source.trim()) return null
    const index = indexSpec(source)
    if (index.errors.length || !index.data || typeof index.data !== 'object')
      return { error: index.errors[0] ?? 'Not a YAML or JSON document' }
    const data = index.data as Record<string, any>
    const named = extractInlineComments(index)
    const all = extractInlineComments(index, { includeAnonymous: true })
    const authors = [...new Set(named.map((c) => c.author))]
    return {
      title: data.info?.title as string | undefined,
      version: data.info?.version as string | undefined,
      openapi: (data.openapi ?? data.swagger) as string | undefined,
      paths: Object.keys(data.paths ?? {}).length,
      schemas: Object.keys(data.components?.schemas ?? data.definitions ?? {}).length,
      named: named.length,
      anonymous: all.length - named.length,
      authors,
    }
  }, [source])

  const readFile = async (file: File) => {
    setError(undefined)
    if (file.size > 20 * 1024 * 1024) return setError('That file is over 20 MB.')
    const text = await file.text()
    setSource(text)
    setFilename(file.name)
  }

  const fetchUrl = async () => {
    if (!url.trim()) return
    setFetching(true)
    setError(undefined)
    try {
      const r = await api.fetchSpec(url.trim())
      setSource(r.source)
      setFilename(r.filename)
      setUrl('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setFetching(false)
    }
  }

  const submit = async () => {
    if (!preview || 'error' in preview) return
    setBusy(true)
    setError(undefined)
    try {
      const input = { source, filename, label: label || undefined, author: user.name, importComments, includeAnonymous }
      if (documentId) {
        const v = await api.addVersion(documentId, input)
        onDone({ documentId, versionId: v.id })
      } else {
        const d = await api.createDocument({ ...input, name: name.trim() || preview.title || filename || 'Untitled spec' })
        onDone({ documentId: d.id, versionId: d.version.id })
      }
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  const ok = preview && !('error' in preview)

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="modal" role="dialog" aria-modal aria-label="Upload a version">
        <header>
          <h2>{documentId ? `Upload version ${nextNumber}` : 'New review'}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <div
          className={`dropzone ${dragging ? 'dragging' : ''} ${source ? 'filled' : ''}`}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            const f = e.dataTransfer.files[0]
            if (f) readFile(f)
          }}
        >
          {source ? (
            <div className="dz-file">
              <strong>{filename ?? 'Pasted spec'}</strong>
              <span>{source.split('\n').length.toLocaleString()} lines</span>
              <button
                className="link"
                onClick={() => {
                  setSource('')
                  setFilename(undefined)
                }}
              >
                Replace
              </button>
            </div>
          ) : (
            <>
              <p>Drop an OpenAPI file here (YAML or JSON)</p>
              <button className="btn" onClick={() => fileInput.current?.click()}>
                Choose file
              </button>
              <form
                className="dz-url"
                onSubmit={(e) => {
                  e.preventDefault()
                  fetchUrl()
                }}
              >
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="or a link: https://…/openapi.yaml (GitHub file links work)"
                  aria-label="Spec URL"
                />
                <button className="btn" disabled={!url.trim() || fetching}>
                  {fetching ? 'Fetching…' : 'Fetch'}
                </button>
              </form>
              <details>
                <summary>or paste the spec</summary>
                <textarea rows={8} placeholder="openapi: 3.0.0 ..." onChange={(e) => setSource(e.target.value)} />
              </details>
            </>
          )}
          <input
            ref={fileInput}
            type="file"
            accept=".yaml,.yml,.json,application/json,text/yaml"
            hidden
            onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])}
          />
        </div>

        {preview && 'error' in preview && <p className="error">Cannot parse this file: {preview.error}</p>}

        {ok && (
          <div className="preview">
            <div className="preview-stats">
              <span>
                {preview.title ?? 'Untitled'}
                {preview.version ? ` · ${preview.version}` : ''}
              </span>
              <span>{preview.openapi ? `OpenAPI ${preview.openapi}` : 'Not an OpenAPI file, shown as a tree'}</span>
              <span>
                {preview.paths} paths · {preview.schemas} schemas
              </span>
            </div>

            {!documentId && (
              <label>
                Name
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder={preview.title ?? filename} maxLength={200} />
              </label>
            )}
            <label>
              Version label <span className="muted">(optional)</span>
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={preview.version ? `e.g. ${preview.version}` : 'e.g. draft after workshop'}
                maxLength={100}
              />
            </label>

            {preview.named + preview.anonymous > 0 && (
              <div className="import-box">
                <label className="check">
                  <input type="checkbox" checked={importComments} onChange={(e) => setImportComments(e.target.checked)} />
                  Import {preview.named} inline review comment{preview.named === 1 ? '' : 's'} as threads
                  {preview.authors.length > 0 && (
                    <span className="muted">
                      {' '}
                      by {preview.authors.slice(0, 6).join(', ')}
                      {preview.authors.length > 6 ? '…' : ''}
                    </span>
                  )}
                </label>
                {preview.anonymous > 0 && importComments && (
                  <label className="check sub">
                    <input type="checkbox" checked={includeAnonymous} onChange={(e) => setIncludeAnonymous(e.target.checked)} />
                    Also import {preview.anonymous} comment block{preview.anonymous === 1 ? '' : 's'} without a name, as "source"
                  </label>
                )}
                <p className="muted small">
                  Comments of the form <code># name: text</code> become threads on the node below them.
                </p>
              </div>
            )}
          </div>
        )}

        {error && <p className="error">{error}</p>}

        <footer>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!ok || busy} onClick={submit}>
            {busy ? 'Uploading…' : documentId ? 'Upload version' : 'Create review'}
          </button>
        </footer>
      </div>
    </div>
  )
}

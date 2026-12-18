import { useEffect, useState } from 'react'
import { api, type DocumentSummary, type User } from '../api'
import { timeAgo, writeRoute } from '../lib'
import { Logo } from '../App'
import { UploadDialog } from './Upload'
import { UserMenu } from './UserMenu'

/** Read an image file as a data URL, shrinking bitmaps to at most 256 px so the icon stays small. */
async function iconFromFile(file: File): Promise<string> {
  const raw = await new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
  if (file.type === 'image/svg+xml') return raw
  const img = new Image()
  await new Promise((resolve, reject) => {
    img.onload = resolve
    img.onerror = () => reject(new Error('Not an image'))
    img.src = raw
  })
  const scale = Math.min(1, 256 / Math.max(img.width, img.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(img.width * scale)
  canvas.height = Math.round(img.height * scale)
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png')
}

function IconPicker({ hasIcon, onPick }: { hasIcon: boolean; onPick: (icon: string | null) => void }) {
  const stop = (e: React.SyntheticEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }
  return (
    <span className="icon-picker" role="presentation" onClick={stop}>
      <label className="btn sm">
        {hasIcon ? 'Change icon' : 'Set icon'}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) onPick(await iconFromFile(f))
          }}
        />
      </label>
      {hasIcon && (
        <button
          className="btn sm"
          onClick={(e) => {
            stop(e)
            onPick(null)
          }}
        >
          Remove
        </button>
      )}
    </span>
  )
}

export function Home({ user, onRename }: { user: User; onRename: (name: string) => void }) {
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null)
  const [error, setError] = useState<string>()
  const [uploading, setUploading] = useState(false)

  const load = () => api.listDocuments().then(setDocs, (e) => setError(e.message))
  useEffect(() => {
    load()
  }, [])

  return (
    <div className="home">
      <header className="topbar">
        <div className="brand">
          <Logo /> Redline
        </div>
        <div className="spacer" />
        <UserMenu user={user} onRename={onRename} />
      </header>
      <main className="home-main">
        <div className="home-head">
          <div>
            <h1>API reviews</h1>
            <p className="muted">Each review is one OpenAPI document with its versions and comment threads.</p>
          </div>
          <button className="btn primary" onClick={() => setUploading(true)}>
            New review
          </button>
        </div>

        {error && <p className="error">{error}</p>}
        {docs === null && !error && <p className="muted">Loading…</p>}
        {docs?.length === 0 && (
          <button className="empty" onClick={() => setUploading(true)}>
            <strong>No reviews yet</strong>
            <span>
              Upload an OpenAPI file to start. Inline comments such as <code># apideck: …</code> are imported as threads.
            </span>
          </button>
        )}
        {docs && docs.length > 0 && (
          <div className="doc-grid">
            {docs.map((d) => (
              <a key={d.id} className="doc-card" href={`#/d/${d.id}`}>
                <div className="doc-thumb">
                  {d.icon ? <img src={d.icon} alt="" /> : <span>{'{ }'}</span>}
                  <IconPicker
                    hasIcon={Boolean(d.icon)}
                    onPick={async (icon) => {
                      await api.setIcon(d.id, icon)
                      load()
                    }}
                  />
                </div>
                <div className="doc-meta">
                  <strong>{d.name}</strong>
                  <span className="muted small">
                    {d.version_count} version{d.version_count === 1 ? '' : 's'} · {d.open_threads} open thread
                    {d.open_threads === 1 ? '' : 's'} · {timeAgo(d.updated_at)}
                  </span>
                </div>
              </a>
            ))}
          </div>
        )}
      </main>
      {uploading && (
        <UploadDialog
          user={user}
          onClose={() => setUploading(false)}
          onDone={({ documentId, versionId }) => writeRoute({ doc: documentId, v: versionId })}
        />
      )}
    </div>
  )
}

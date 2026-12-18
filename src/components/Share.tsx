import { useEffect, useState } from 'react'
import { api, type ShareLink } from '../api'
import { timeAgo } from '../lib'
import { confirmAction } from './Dialog'

const EXPIRY: { label: string; days: number | null }[] = [
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: 'Never', days: null },
]

export function ShareDialog({ documentId, documentName, onClose }: { documentId: string; documentName: string; onClose: () => void }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null)
  const [publicUrl, setPublicUrl] = useState<string | null>(null)
  // 'approve' is a comment link that may also approve: personal, so it needs the person's name.
  const [role, setRole] = useState<'comment' | 'view' | 'approve'>('comment')
  const [label, setLabel] = useState('')
  const [email, setEmail] = useState('')
  const [days, setDays] = useState<number | null>(30)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState<string | null>(null)

  // Escape closes the dialog wherever the focus is (after Create, the focus can leave the dialog).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const load = () => api.listLinks(documentId).then(setLinks, (e) => setError(e.message))
  useEffect(() => {
    load()
    api.session().then((s) => setPublicUrl(s.publicUrl ?? null))
  }, [documentId])

  // Links point at the tunnel when one runs (npm run share); otherwise at this address.
  const origin = publicUrl ?? location.origin
  const localOnly = !publicUrl && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(location.origin)
  const urlOf = (l: ShareLink) => `${origin}/#/s/${l.token}`

  const copy = async (l: ShareLink) => {
    await navigator.clipboard.writeText(urlOf(l))
    setCopied(l.token)
    setTimeout(() => setCopied((c) => (c === l.token ? null : c)), 1600)
  }

  const create = async () => {
    setBusy(true)
    setError(undefined)
    try {
      if (role === 'approve' && !label.trim()) throw new Error('An approver link is personal: enter the name of the person who approves')
      if (role === 'approve' && !email.trim())
        throw new Error("Enter the approver's email: they confirm it with a code before they approve")
      const l = await api.createLink(documentId, {
        role: role === 'view' ? 'view' : 'comment',
        approver: role === 'approve',
        email: role === 'approve' ? email.trim() : undefined,
        label: label.trim() || undefined,
        expiresInDays: days,
      })
      setLabel('')
      setEmail('')
      await load()
      await copy(l).catch(() => undefined)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (l: ShareLink) => {
    const sure = await confirmAction({
      title: `Revoke ${l.label ? `"${l.label}"` : 'this link'}?`,
      body: 'Anyone using it loses access at once.',
      confirm: 'Revoke',
      danger: true,
    })
    if (!sure) return
    try {
      await api.revokeLink(l.token)
      await load()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="modal share" role="dialog" aria-modal aria-label="Share this review">
        <header>
          <h2>Share “{documentName}”</h2>
          <button className="link" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <p className="muted small">
          Anyone with a secret link can open this review, and only this review. They pick a display name; there is no sign-in. Revoke a link
          to cut access at once.
        </p>

        <div className="share-new">
          <div className="seg">
            <button className={role === 'comment' ? 'on' : ''} onClick={() => setRole('comment')}>
              Can comment
            </button>
            <button className={role === 'view' ? 'on' : ''} onClick={() => setRole('view')}>
              Can view
            </button>
            <button className={role === 'approve' ? 'on' : ''} onClick={() => setRole('approve')} title="Comment and approve versions">
              Can approve
            </button>
          </div>
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={role === 'approve' ? 'Name of the approver, e.g. Alex' : 'Who is it for? e.g. Apideck team'}
            maxLength={100}
          />
          {role === 'approve' && (
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Approver's email (they confirm it with a code)"
              maxLength={200}
            />
          )}
          <select value={days ?? ''} onChange={(e) => setDays(e.target.value ? Number(e.target.value) : null)} title="Expires after">
            {EXPIRY.map((x) => (
              <option key={x.label} value={x.days ?? ''}>
                {x.days ? `Expires in ${x.label}` : 'Never expires'}
              </option>
            ))}
          </select>
          <button className="btn primary" disabled={busy} onClick={create}>
            Create link
          </button>
        </div>

        {localOnly && (
          <div className="callout">
            This server only listens on this computer, so a link works for nobody else yet. Run <code>npm run share</code> to open a
            temporary public tunnel; links then use its address.
          </div>
        )}
        {error && <div className="error">{error}</div>}

        <div className="share-list">
          {links === null ? (
            <div className="muted small">Loading…</div>
          ) : links.length === 0 ? (
            <div className="muted small">No active links.</div>
          ) : (
            links.map((l) => (
              <div className="share-row" key={l.token}>
                <div className="share-meta">
                  <strong>{l.label ?? 'Untitled link'}</strong>
                  <span className={`badge ${l.approver ? 'green' : l.role === 'comment' ? 'blue' : ''}`}>
                    {l.approver ? 'can approve' : l.role === 'comment' ? 'can comment' : 'can view'}
                  </span>
                  {l.email && <span className="muted small">{l.email} ·</span>}
                  <span className="muted small">
                    created {timeAgo(l.created_at)} ·{' '}
                    {l.expires_at ? `expires ${new Date(l.expires_at).toLocaleDateString()}` : 'no expiry'}
                  </span>
                </div>
                <div className="share-actions">
                  <code className="share-url" title={urlOf(l)}>
                    {urlOf(l)}
                  </code>
                  <button className="btn sm" onClick={() => copy(l)}>
                    {copied === l.token ? 'Copied' : 'Copy'}
                  </button>
                  <button className="btn sm danger" onClick={() => revoke(l)}>
                    Revoke
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

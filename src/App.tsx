import { useEffect, useState, type ReactNode } from 'react'
import { api, setIdentity, type Session, type User } from './api'
import { loadUser, readRoute, saveUser, setLinkRoute, useRoute } from './lib'
import { Home } from './components/Home'
import { Workspace } from './components/Workspace'
import { Intro } from './components/Intro'

// `for` is the share token the answer belongs to: an answer for another token counts as still loading.
type Boot = { for?: string | null } & ({ state: 'loading' } | { state: 'ready'; session: Session } | { state: 'error'; message: string })

export function App() {
  const [user, setUser] = useState<User | null>(loadUser)
  const [answer, setBoot] = useState<Boot>({ state: 'loading' })
  const [lost, setLost] = useState(false)
  const route = useRoute()
  const share = route.share ?? null

  // Who are we: the owner (browser on this machine), a link guest, or neither.
  useEffect(() => {
    setIdentity({ share })
    let current = true
    api.session().then(
      (session) => {
        if (!current) return
        // The session may have issued this browser its user key: pick up the id it carries.
        setUser((u) => (u ? (loadUser() ?? u) : u))
        setLinkRoute(share && session.link ? share : null, session.link?.documentId ?? null)
        setBoot({ for: share, state: 'ready', session })
      },
      (e) => current && setBoot({ for: share, state: 'error', message: e.message }),
    )
    return () => {
      current = false
    }
  }, [share])
  const boot: Boot = answer.for === share ? answer : { state: 'loading' }

  if (boot.state === 'loading') return <div className="loading">Loading…</div>
  if (boot.state === 'error') return <Notice title="Cannot reach the server" body={boot.message} />

  const { session } = boot
  if (share && (!session.link || lost)) {
    return (
      <Notice
        title="This link no longer works"
        body="It was revoked, has expired, or was copied incompletely. Ask the person who shared it for a new link."
      />
    )
  }
  if (!share && !session.owner) {
    return (
      <Intro
        signIn={
          session.ownerSignIn && (
            <OwnerSignIn onDone={() => setBoot({ for: share, state: 'ready', session: { ...session, owner: true } })} />
          )
        }
      />
    )
  }

  const invite = session.link ? { name: session.link.documentName, role: session.link.role } : null
  if (!user) return <Welcome invite={invite} onDone={(name) => setUser(saveUser(name))} />

  const documentId = session.link?.documentId ?? route.doc
  if (documentId) {
    return (
      <Workspace
        key={documentId}
        documentId={documentId}
        route={{ ...route, doc: documentId }}
        user={user}
        role={session.owner && !share ? 'owner' : (session.link?.role ?? 'view')}
        share={share}
        onRename={(name) => setUser(saveUser(name))}
        onAccessLost={() => setLost(true)}
      />
    )
  }
  return <Home user={user} onRename={(name) => setUser(saveUser(name))} />
}

function OwnerSignIn({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [key, setKey] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  if (!open) {
    return (
      <button className="link small owner-link" onClick={() => setOpen(true)}>
        Owner? Sign in
      </button>
    )
  }
  return (
    <form
      className="owner-form"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        setError(undefined)
        try {
          await api.signIn(key.trim())
          onDone()
        } catch (err) {
          setError((err as Error).message)
        } finally {
          setBusy(false)
        }
      }}
    >
      <label>
        Owner key
        <input type="password" autoFocus value={key} onChange={(e) => setKey(e.target.value)} autoComplete="current-password" />
      </label>
      {error && <div className="error">{error}</div>}
      <button className="btn primary" disabled={!key.trim() || busy}>
        Sign in
      </button>
    </form>
  )
}

function Notice({ title, body, children }: { title: string; body: string; children?: ReactNode }) {
  return (
    <div className="welcome">
      <div className="welcome-card">
        <div className="logo-lg">
          <Logo /> Redline
        </div>
        <h2 className="notice-title">{title}</h2>
        <p>{body}</p>
        {children}
      </div>
    </div>
  )
}

function Welcome({ onDone, invite }: { onDone: (name: string) => void; invite: { name: string; role: string } | null }) {
  const [name, setName] = useState('')
  return (
    <div className="welcome">
      <form
        className="welcome-card"
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) onDone(name.trim())
        }}
      >
        <div className="logo-lg">
          <Logo /> Redline
        </div>
        {invite ? (
          <p>
            You were invited to {invite.role === 'comment' ? 'review' : 'view'} <strong>{invite.name}</strong>.
            {invite.role === 'comment' ? ' Pin comments on any operation, schema or line.' : ' You can read the spec and its comments.'}
          </p>
        ) : (
          <p>Review API designs together. Pin comments on any operation, schema or line of an OpenAPI spec.</p>
        )}
        <label>
          Your name, as reviewers will see it
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alex" maxLength={80} />
        </label>
        <button className="btn primary" disabled={!name.trim()}>
          Continue
        </button>
      </form>
    </div>
  )
}

export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <path d="M4 16a12 12 0 1 1 6 10.4L4 28z" fill="#e5484d" />
      <path d="M11 13h10M11 18h6" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  )
}

// Read once at load, so a link opened in a fresh tab is known before the first render.
setIdentity({ share: readRoute().share ?? null })

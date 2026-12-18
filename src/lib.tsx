import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { api, myUserId } from './api'
import type { PresenceUser, Thread, User } from './api'

// ---------------------------------------------------------------- identity

const COLORS = ['#e5484d', '#f76b15', '#30a46c', '#12a594', '#0090ff', '#6e56cf', '#d6409f', '#a18072']
const USER_KEY = 'redline.user'

/** crypto.randomUUID exists only in secure contexts (HTTPS, localhost); getRandomValues works everywhere. */
function newId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

export function loadUser(): User | null {
  try {
    const u = JSON.parse(localStorage.getItem(USER_KEY) ?? 'null')
    // The id is the public part of the server-issued key; an older locally made id is replaced.
    return u?.name ? { ...u, id: myUserId() ?? u.id } : null
  } catch {
    return null
  }
}

export function saveUser(name: string): User {
  const prev = loadUser()
  const user = { id: myUserId() ?? prev?.id ?? newId(), name, color: prev?.color ?? COLORS[Math.floor(Math.random() * COLORS.length)] }
  localStorage.setItem(USER_KEY, JSON.stringify(user))
  return user
}

// ---------------------------------------------------------------- live updates

export type LiveMessage =
  | { type: 'thread'; thread: Thread }
  | { type: 'thread-deleted'; id: string }
  | { type: 'threads'; threads: Thread[] }
  | { type: 'document'; document: unknown }
  | { type: 'presence'; users: PresenceUser[] }

/**
 * Live updates by polling: every 2 s (10 s in a background tab) the client says where it is and
 * gets what changed since its last poll. It works on serverless hosts, where sockets do not.
 * A 401/403/404 means the link was revoked or expired: polling stops and onDenied runs.
 */
export function useLive(
  documentId: string,
  user: User,
  share: string | null,
  onMessage: (m: LiveMessage) => void,
  onReconnect: () => void,
  onDenied: () => void,
) {
  const [connected, setConnected] = useState(false)
  const handlers = useRef({ onMessage, onReconnect, onDenied })
  // The latest callbacks, for the long-lived polling loop. Updated after render, not during it.
  useLayoutEffect(() => {
    handlers.current = { onMessage, onReconnect, onDenied }
  })
  const pointer = useRef<string | null>(null)
  const kick = useRef<() => void>(() => undefined)

  useEffect(() => {
    let stopped = false
    let since: string | null = null
    let docStamp: string | null = null
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false

    const schedule = (ms: number) => {
      clearTimeout(timer)
      if (!stopped) timer = setTimeout(tick, ms)
    }
    const tick = async () => {
      if (stopped || inFlight) return
      inFlight = true
      try {
        const r = await api.poll(documentId, { since, user, pointer: pointer.current })
        if (stopped) return
        if (failures > 0) handlers.current.onReconnect()
        failures = 0
        setConnected(true)
        handlers.current.onMessage({ type: 'presence', users: r.presence })
        for (const t of r.threads ?? []) handlers.current.onMessage({ type: 'thread', thread: t })
        for (const id of r.deleted) handlers.current.onMessage({ type: 'thread-deleted', id })
        if (docStamp !== null && r.documentUpdatedAt !== docStamp) handlers.current.onMessage({ type: 'document', document: null })
        docStamp = r.documentUpdatedAt
        since = r.at
        schedule(document.hidden ? 10000 : 2000)
      } catch (e) {
        if (stopped) return
        const status = (e as { status?: number }).status
        if (status === 401 || status === 403 || status === 404) {
          stopped = true
          setConnected(false)
          return handlers.current.onDenied()
        }
        failures++
        setConnected(false)
        schedule(Math.min(15000, 1000 * 2 ** failures))
      } finally {
        inFlight = false
      }
    }
    kick.current = () => schedule(150)
    const onVisible = () => !document.hidden && schedule(0)
    document.addEventListener('visibilitychange', onVisible)
    tick()
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [documentId, user, share])

  /** Tell the others which node you look at; sent with the next poll, which comes sooner. */
  const focus = (p: string | null) => {
    if (pointer.current === p) return
    pointer.current = p
    kick.current()
  }
  return { connected, focus }
}

// ---------------------------------------------------------------- display helpers

export function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export function initials(name: string) {
  const parts = name.trim().split(/\s+/)
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : (parts[0]?.[1] ?? ''))).toUpperCase()
}

export function Avatar({ name, color, size = 24, title }: { name: string; color?: string | null; size?: number; title?: string }) {
  return (
    <span
      className="avatar"
      title={title ?? name}
      style={{ width: size, height: size, fontSize: size * 0.42, background: color ?? '#888' }}
    >
      {initials(name)}
    </span>
  )
}

/** Plain text with `code`, **bold**, links and line breaks. Never injects HTML. */
export function RichText({ text }: { text: string }) {
  const out: ReactNode[] = []
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s)]+)/g
  text.split('\n').forEach((line, li) => {
    if (li > 0) out.push(<br key={`br${li}`} />)
    let last = 0
    for (const m of line.matchAll(re)) {
      if (m.index! > last) out.push(line.slice(last, m.index))
      const tok = m[0]
      const key = `${li}-${m.index}`
      if (tok.startsWith('`')) out.push(<code key={key}>{tok.slice(1, -1)}</code>)
      else if (tok.startsWith('**')) out.push(<strong key={key}>{tok.slice(2, -2)}</strong>)
      else
        out.push(
          <a key={key} href={tok} target="_blank" rel="noreferrer">
            {tok}
          </a>,
        )
      last = m.index! + tok.length
    }
    if (last < line.length) out.push(line.slice(last))
  })
  return <>{out}</>
}

export function download(url: string) {
  const a = document.createElement('a')
  a.href = url
  a.click()
}

// ---------------------------------------------------------------- routing (hash)

export interface Route {
  /** Secret-link token, when the app was opened through a link (#/s/<token>). */
  share?: string
  doc?: string
  v?: string
  n?: string
  t?: string
}

export function readRoute(): Route {
  const h = location.hash.replace(/^#\/?/, '')
  const [pathPart, query = ''] = h.split('?')
  const p = new URLSearchParams(query)
  const m = pathPart.match(/^d\/([\w-]+)/)
  const s = pathPart.match(/^s\/([\w-]+)/)
  return {
    share: s?.[1],
    doc: m?.[1] ?? (s ? (linkDocument ?? undefined) : undefined),
    v: p.get('v') ?? undefined,
    n: p.get('n') ?? undefined,
    t: p.get('t') ?? undefined,
  }
}

// While the app runs on a link, every route stays under #/s/<token> so the link keeps working.
let linkToken: string | null = null
let linkDocument: string | null = null
export function setLinkRoute(token: string | null, documentId: string | null) {
  linkToken = token
  linkDocument = documentId
}

export function writeRoute(r: Route, replace = false) {
  const p = new URLSearchParams()
  if (r.v) p.set('v', r.v)
  if (r.n !== undefined) p.set('n', r.n)
  if (r.t) p.set('t', r.t)
  const q = p.toString()
  const hash = linkToken ? `#/s/${linkToken}${q ? '?' + q : ''}` : r.doc ? `#/d/${r.doc}${q ? '?' + q : ''}` : '#/'
  if (hash === location.hash) return
  if (replace) history.replaceState(null, '', hash)
  else history.pushState(null, '', hash)
  window.dispatchEvent(new Event('redline:route'))
}

export function useRoute(): Route {
  const [route, setRoute] = useState(readRoute)
  useEffect(() => {
    const update = () => setRoute(readRoute())
    window.addEventListener('popstate', update)
    window.addEventListener('hashchange', update)
    window.addEventListener('redline:route', update)
    return () => {
      window.removeEventListener('popstate', update)
      window.removeEventListener('hashchange', update)
      window.removeEventListener('redline:route', update)
    }
  }, [])
  return route
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, type AiReviewRun, type DocumentFull, type PresenceUser, type Role, type Thread, type User, type Version } from '../api'
import { diffSpecs, indexSpec, labelFor } from '../../shared/spec.js'
import { Avatar, download, useLive, writeRoute, type LiveMessage, type Route } from '../lib'
import { Review, threadState, useReview, viewRootOf, type Diff, type ReviewCtx } from '../review'
import { Logo } from '../App'
import { Frame } from './Canvas'
import { CommentsPanel } from './Comments'
import { Outline } from './Outline'
import { SourceView } from './SourceView'
import { UploadDialog } from './Upload'
import { ShareDialog } from './Share'
import { ask, confirmAction } from './Dialog'
import { UserMenu } from './UserMenu'
import { ApprovalButton } from './Approval'
import { HistoryDialog } from './History'

type Mode = 'design' | 'split' | 'source'

interface Props {
  documentId: string
  route: Route
  user: User
  /** owner: everything. comment: read, comment, reply, resolve. view: read only. */
  role: Role
  share: string | null
  onRename: (name: string) => void
  onAccessLost: () => void
}

interface Composer {
  pointer: string
  x: number
  y: number
  where: 'canvas' | 'source'
}

export function Workspace({ documentId, route, user, role, share, onRename, onAccessLost }: Props) {
  const isOwner = role === 'owner'
  const canComment = role !== 'view'
  const [sharing, setSharing] = useState(false)
  const [doc, setDoc] = useState<DocumentFull | null>(null)
  const [version, setVersion] = useState<Version | null>(null)
  const [base, setBase] = useState<Version | null>(null)
  const [threads, setThreads] = useState<Thread[]>([])
  const [presence, setPresence] = useState<PresenceUser[]>([])
  const [error, setError] = useState<string>()
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem('redline.mode') as Mode) ?? 'design')
  const [commentMode, setCommentMode] = useState(false)
  const [composer, setComposer] = useState<Composer | null>(null)
  const [compare, setCompare] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [showResolvedPins, setShowResolvedPins] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  // ------------------------------------------------------------ loading

  const loadDoc = useCallback(() => api.getDocument(documentId).then(setDoc, (e) => setError(e.message)), [documentId])
  const loadThreads = useCallback(() => api.listThreads(documentId).then(setThreads, (e) => setError(e.message)), [documentId])
  useEffect(() => {
    loadDoc()
    loadThreads()
  }, [loadDoc, loadThreads])

  const latest = doc?.versions[doc.versions.length - 1]
  const versionId = route.v && doc?.versions.some((v) => v.id === route.v) ? route.v : latest?.id
  useEffect(() => {
    if (!versionId || version?.id === versionId) return
    // A late answer for a version the user already left must not replace the current one.
    let current = true
    api.getVersion(versionId).then(
      (v) => current && setVersion(v),
      (e) => current && setError(e.message),
    )
    return () => {
      current = false
    }
  }, [versionId, version?.id])

  const index = useMemo(() => (version ? indexSpec(version.source) : null), [version])
  const data = index?.data

  // Previous version, for "show changes".
  const prevMeta = doc && version ? doc.versions.filter((v) => v.number < version.number).pop() : undefined
  useEffect(() => {
    if (!compare || !prevMeta || base?.id === prevMeta.id) return
    let current = true
    api.getVersion(prevMeta.id).then(
      (v) => current && setBase(v),
      (e) => current && setError(e.message),
    )
    return () => {
      current = false
    }
  }, [compare, prevMeta?.id, base?.id])
  const diff: Diff | null = useMemo(() => {
    // Only diff against the version before this one: `base` can still hold an older choice.
    if (!compare || !base || !index || base.id !== prevMeta?.id) return null
    const d = diffSpecs(indexSpec(base.source).data, index.data)
    return { base: base.number, added: new Set(d.added), changed: new Set(d.changed), removed: d.removed }
  }, [compare, base, index, prevMeta?.id])

  // ------------------------------------------------------------ live

  const onMessage = useCallback(
    (m: LiveMessage) => {
      if (m.type === 'thread')
        setThreads((ts) =>
          ts.some((t) => t.id === m.thread.id) ? ts.map((t) => (t.id === m.thread.id ? m.thread : t)) : [...ts, m.thread],
        )
      else if (m.type === 'thread-deleted') setThreads((ts) => ts.filter((t) => t.id !== m.id))
      else if (m.type === 'threads') setThreads(m.threads)
      else if (m.type === 'document') loadDoc()
      else if (m.type === 'presence') setPresence(m.users)
    },
    [loadDoc],
  )
  const live = useLive(
    documentId,
    user,
    share,
    onMessage,
    () => {
      loadDoc()
      loadThreads()
    },
    onAccessLost,
  )

  const applyChange = (r: Thread | { deleted: string }) => {
    if ('deleted' in r) setThreads((ts) => ts.filter((t) => t.id !== r.deleted))
    else onMessage({ type: 'thread', thread: r })
  }

  // ------------------------------------------------------------ selection

  const selected = route.n
  const viewRoot = viewRootOf(selected ?? '')
  const select = useCallback((ptr: string) => writeRoute({ doc: documentId, v: route.v, n: ptr }), [documentId, route.v])
  // Bumped on every thread click, so clicking the same thread again still shows where it points.
  const [reveal, setReveal] = useState(0)
  const selectThread = (t: Thread) => {
    writeRoute({ doc: documentId, v: route.v, n: t.pointer, t: t.id })
    setReveal((n) => n + 1)
  }
  useEffect(() => {
    live.focus(selected ?? '')
  }, [selected, live.connected])

  useEffect(() => localStorage.setItem('redline.mode', mode), [mode])

  // ------------------------------------------------------------ keyboard

  const orderedOpen = useMemo(() => {
    if (!index) return []
    return threads
      .filter((t) => t.status === 'open')
      .sort((a, b) => (index.nodes.get(a.pointer)?.line ?? 1e9) - (index.nodes.get(b.pointer)?.line ?? 1e9))
  }, [threads, index])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.closest('input, textarea, select, [contenteditable]') || e.metaKey || e.ctrlKey || e.altKey) return
      if ((e.key === 'c' || e.key === 'C') && canComment) {
        setCommentMode((m) => !m)
        setComposer(null)
      } else if (e.key === 'Escape') {
        if (composer) setComposer(null)
        else setCommentMode(false)
      } else if (e.key === 'j' || e.key === 'k') {
        if (!orderedOpen.length) return
        const i = orderedOpen.findIndex((x) => x.id === route.t)
        const next =
          e.key === 'j' ? orderedOpen[(i + 1) % orderedOpen.length] : orderedOpen[(i - 1 + orderedOpen.length) % orderedOpen.length]
        selectThread(next)
      } else if (e.key === '1') setMode('design')
      else if (e.key === '2') setMode('split')
      else if (e.key === '3') setMode('source')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // ------------------------------------------------------------ render

  if (error && !doc)
    return (
      <div className="fatal">
        {error} <a href="#/">Back to reviews</a>
      </div>
    )
  if (!doc || !version || !index || !versionId) return <div className="loading">Loading…</div>

  if (!data || typeof data !== 'object') {
    return <div className="fatal">This version could not be parsed: {index.errors[0]}</div>
  }

  const historyCtx = {
    labelOf: (p: string) => labelFor(data, p),
    versionOf: (id: string | null) => doc.versions.find((v) => v.id === id)?.number,
  }
  // Approval depends on the review (new versions, approvals: both touch updated_at) and on threads.
  const approvalKey = `${doc.updated_at ?? ''}|${threads.map((t) => `${t.id}${t.status}${t.severity ?? ''}`).join(',')}`

  const ctx: ReviewCtx = { documentId, data, index, user, versionId, versionNumber: version.number, selected, commentMode, diff, select }
  const others = presence.filter((p) => p.id !== user.id)
  const hasNewer = latest && version.id !== latest.id

  const openComposerAt = (pointer: string, el: HTMLElement, where: Composer['where'], container: HTMLElement) => {
    const r = el.getBoundingClientRect()
    const c = container.getBoundingClientRect()
    setComposer({ pointer, where, x: Math.min(r.right - c.left + 12, c.width - 340), y: r.top - c.top + container.scrollTop })
  }

  return (
    <Review.Provider value={ctx}>
      <div className={`workspace mode-${mode} ${commentMode ? 'comment-mode' : ''}`}>
        <header className="topbar">
          {isOwner ? (
            <a className="brand" href="#/" title="All reviews">
              <Logo />
            </a>
          ) : (
            <span className="brand">
              <Logo />
            </span>
          )}
          {doc.icon && <img className="doc-icon" src={doc.icon} alt="" />}
          <button
            className="doc-name"
            title={isOwner ? 'Rename' : doc.name}
            disabled={!isOwner}
            onClick={async () => {
              const name = await ask({ title: 'Rename review', label: 'Name', value: doc.name, confirm: 'Rename' })
              if (name && name !== doc.name) setDoc(await api.renameDocument(doc.id, name))
            }}
          >
            {doc.name}
          </button>
          <select
            className="version-select"
            value={version.id}
            onChange={(e) => writeRoute({ doc: documentId, v: e.target.value, n: selected })}
          >
            {[...doc.versions].reverse().map((v) => (
              <option key={v.id} value={v.id}>
                v{v.number}
                {v.label ? ` · ${v.label}` : ''}
                {v.id === latest?.id ? ' (latest)' : ''}
              </option>
            ))}
          </select>
          {hasNewer && (
            <button className="pill" onClick={() => writeRoute({ doc: documentId, v: latest!.id, n: selected })}>
              v{latest!.number} is available
            </button>
          )}
          {isOwner && (
            <button className="btn sm" onClick={() => setUploading(true)}>
              Upload version
            </button>
          )}
          {prevMeta && (
            <label className="check small toolbar-check" title={`Mark what changed since v${prevMeta.number}`}>
              <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
              Changes since v{prevMeta.number}
            </label>
          )}
          <div className="spacer" />
          <ApprovalButton
            documentId={doc.id}
            isOwner={isOwner}
            refresh={approvalKey}
            viewingVersionId={version.id}
            onShowMajor={() => {
              const t =
                orderedOpen.find((x) => x.severity === 'major') ?? threads.find((x) => x.status === 'open' && x.severity === 'major')
              if (t) selectThread(t)
            }}
          />
          <div className="seg" role="tablist" aria-label="View">
            {(['design', 'split', 'source'] as Mode[]).map((m, i) => (
              <button
                key={m}
                className={mode === m ? 'on' : ''}
                onClick={() => setMode(m)}
                title={`${m[0].toUpperCase() + m.slice(1)} (${i + 1})`}
              >
                {m[0].toUpperCase() + m.slice(1)}
              </button>
            ))}
          </div>
          {canComment ? (
            <button
              className={`btn sm comment-toggle ${commentMode ? 'on' : ''}`}
              onClick={() => {
                setCommentMode(!commentMode)
                setComposer(null)
              }}
              title="Comment mode (C)"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
                <path d="M2 8a6 6 0 1 1 3 5.2L2 14z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
              </svg>
              Comment <kbd>C</kbd>
            </button>
          ) : (
            <span className="pill quiet" title="This link lets you read the spec and its comments">
              View only
            </span>
          )}
          {isOwner && <AiReviewButton versionId={version.id} versionNumber={version.number} />}
          <ExportMenu versionId={version.id} />
          <button className="btn sm" onClick={() => setShowHistory(true)} title="Every change: who, what and when">
            History
          </button>
          {isOwner && (
            <button className="btn sm primary share-btn" onClick={() => setSharing(true)}>
              Share
            </button>
          )}
          <div className="presence">
            {others.slice(0, 5).map((p) => (
              <button
                key={p.id}
                className="presence-user"
                onClick={() => p.pointer !== null && select(p.pointer)}
                title={`${p.name}${p.pointer !== null ? ` · ${labelFor(data, p.pointer)}` : ''}`}
              >
                <Avatar name={p.name} color={p.color} size={26} />
              </button>
            ))}
            {others.length > 5 && <span className="muted small">+{others.length - 5}</span>}
            <UserMenu user={user} onRename={onRename}>
              <span className={`conn ${live.connected ? 'on' : ''}`} title={live.connected ? 'Live' : 'Offline, reconnecting'} />
            </UserMenu>
          </div>
        </header>

        <div className="panes">
          <Outline data={data} threads={threads} active={viewRoot} diff={diff} presence={presence} meId={user.id} onSelect={select} />

          {mode !== 'source' && (
            <CanvasViewport
              viewRoot={viewRoot}
              threads={threads}
              showResolved={showResolvedPins}
              onToggleResolved={() => setShowResolvedPins((v) => !v)}
              selectedThread={route.t}
              reveal={reveal}
              composer={composer?.where === 'canvas' ? composer : null}
              onPick={(ptr, el, container) => {
                if (commentMode) openComposerAt(ptr, el, 'canvas', container)
                else select(ptr)
              }}
              onAdd={canComment ? (ptr, el, container) => openComposerAt(ptr, el, 'canvas', container) : undefined}
              onThread={selectThread}
              onCloseComposer={() => setComposer(null)}
              onCreated={(t) => {
                applyChange(t)
                setComposer(null)
                setCommentMode(false)
                selectThread(t)
              }}
            />
          )}

          {mode !== 'design' && (
            <div className="source-pane">
              <SourceView
                index={index}
                threads={threads.filter((t) => t.status === 'open' || t.id === route.t || showResolvedPins)}
                selected={selected}
                selectedThread={route.t}
                commentMode={commentMode}
                onLine={(ptr, el) => {
                  if (commentMode) openComposerAt(ptr, el, 'source', el.closest('.source') as HTMLElement)
                  else select(ptr)
                }}
                onThread={selectThread}
              />
              {composer?.where === 'source' && (
                <ComposerBox
                  composer={composer}
                  onClose={() => setComposer(null)}
                  onCreated={(t) => {
                    applyChange(t)
                    setComposer(null)
                    setCommentMode(false)
                    selectThread(t)
                  }}
                />
              )}
            </div>
          )}

          <CommentsPanel
            threads={threads}
            index={index}
            versionId={version.id}
            versions={doc.versions}
            viewRoot={viewRoot}
            user={user}
            role={role}
            selectedThread={route.t}
            onSelectThread={selectThread}
            onChange={applyChange}
            historyCtx={historyCtx}
          />
        </div>

        {commentMode && (
          <div className="mode-hint">
            Click any operation, field or line to comment · <kbd>Esc</kbd> to stop
          </div>
        )}

        {showHistory && <HistoryDialog documentId={doc.id} ctx={historyCtx} onClose={() => setShowHistory(false)} />}

        {sharing && <ShareDialog documentId={doc.id} documentName={doc.name} onClose={() => setSharing(false)} />}

        {uploading && (
          <UploadDialog
            user={user}
            documentId={doc.id}
            nextNumber={(latest?.number ?? 0) + 1}
            onClose={() => setUploading(false)}
            onDone={({ versionId: v }) => {
              setUploading(false)
              loadDoc().then(() => writeRoute({ doc: documentId, v, n: selected }))
              loadThreads()
              setCompare(true)
            }}
          />
        )}
      </div>
    </Review.Provider>
  )
}

// ---------------------------------------------------------------- canvas + pins

interface ViewportProps {
  viewRoot: string
  threads: Thread[]
  showResolved: boolean
  onToggleResolved: () => void
  selectedThread: string | undefined
  /** Changes on each thread click: flash the node again. */
  reveal: number
  composer: Composer | null
  onPick: (ptr: string, el: HTMLElement, container: HTMLElement) => void
  /** Absent for view-only guests: no "+" button. */
  onAdd?: (ptr: string, el: HTMLElement, container: HTMLElement) => void
  onThread: (t: Thread) => void
  onCloseComposer: () => void
  onCreated: (t: Thread) => void
}

interface PinGroup {
  ptr: string
  top: number
  left: number
  threads: Thread[]
}

function CanvasViewport({
  viewRoot,
  threads,
  showResolved,
  onToggleResolved,
  selectedThread,
  reveal,
  composer,
  onPick,
  onAdd,
  onThread,
  onCloseComposer,
  onCreated,
}: ViewportProps) {
  const { index, versionId, commentMode, selected } = useReview()
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [pins, setPins] = useState<PinGroup[]>([])
  const [hover, setHover] = useState<{ ptr: string; top: number; left: number; height: number; width: number } | null>(null)

  const visible = useMemo(
    () =>
      threads.filter(
        (t) =>
          (t.status === 'open' || showResolved || t.id === selectedThread) &&
          viewRootOf(t.pointer) === viewRoot &&
          threadState(t, index, versionId) !== 'detached',
      ),
    [threads, showResolved, selectedThread, viewRoot, index, versionId],
  )

  // Place each pin at the right edge of the deepest rendered row that contains its node.
  const layout = useCallback(() => {
    const root = content.current
    if (!root) return
    const box = root.getBoundingClientRect()
    const rows = new Map<string, HTMLElement>()
    root.querySelectorAll<HTMLElement>('[data-ptr]').forEach((el) => {
      if (!rows.has(el.dataset.ptr!)) rows.set(el.dataset.ptr!, el)
    })
    const groups = new Map<string, PinGroup>()
    for (const t of visible) {
      let ptr: string | null = t.pointer
      while (ptr !== null && !rows.has(ptr)) ptr = ptr === '' ? null : ptr.slice(0, ptr.lastIndexOf('/'))
      if (ptr === null) continue
      const el = rows.get(ptr)!
      const card = el.closest('.card') as HTMLElement | null
      const r = el.getBoundingClientRect()
      const cr = (card ?? el).getBoundingClientRect()
      const g = groups.get(ptr) ?? { ptr, top: r.top - box.top, left: cr.right - box.left + 10, threads: [] }
      g.threads.push(t)
      groups.set(ptr, g)
    }
    setPins([...groups.values()])
  }, [visible])

  useLayoutEffect(() => {
    layout()
    const ro = new ResizeObserver(layout)
    if (content.current) ro.observe(content.current)
    return () => ro.disconnect()
  }, [layout, viewRoot, versionId])

  // Scroll the selected node into view when navigation changes it.
  useEffect(() => {
    if (!selected || !content.current || !scroller.current) return
    let el: HTMLElement | null = null
    let ptr: string | null = selected
    while (!el && ptr !== null) {
      el = content.current.querySelector<HTMLElement>(`[data-ptr="${CSS.escape(ptr)}"]`)
      ptr = ptr === '' ? null : ptr.slice(0, ptr.lastIndexOf('/'))
    }
    if (!el) return
    const s = scroller.current.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (r.top < s.top || r.bottom > s.bottom) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    // Flash the node (or the closest one shown, for a pointer such as a whole parameter list) so the
    // reader sees exactly what a comment is about.
    // A card's header stands for the whole card: flash the card, matching its selection ring.
    const target = el.classList.contains('card-head') ? (el.closest<HTMLElement>('.card') ?? el) : el
    target.classList.remove('flash')
    void target.offsetWidth
    target.classList.add('flash')
    const t = setTimeout(() => target.classList.remove('flash'), 1800)
    return () => clearTimeout(t)
  }, [selected, viewRoot, reveal])

  useEffect(() => {
    if (scroller.current && !selected?.includes('/', 1)) scroller.current.scrollTop = 0
  }, [viewRoot])

  const target = (e: React.MouseEvent) => (e.target as HTMLElement).closest<HTMLElement>('[data-ptr]')

  return (
    <div className="canvas-pane">
      <div className="canvas-tools">
        <span className="muted small">{visible.filter((t) => t.status === 'open').length} open here</span>
        <label className="check small">
          <input type="checkbox" checked={showResolved} onChange={onToggleResolved} /> Show resolved
        </label>
      </div>
      <div
        className={`canvas ${commentMode ? 'commenting' : ''}`}
        role="presentation"
        ref={scroller}
        onMouseMove={(e) => {
          const el = target(e)
          if (!el || !content.current) return setHover(null)
          if (hover?.ptr === el.dataset.ptr) return
          const box = content.current.getBoundingClientRect()
          const r = el.getBoundingClientRect()
          setHover({ ptr: el.dataset.ptr!, top: r.top - box.top, left: r.left - box.left, height: r.height, width: r.width })
        }}
        onMouseLeave={() => setHover(null)}
        onScroll={() => hover && setHover(null)}
        onClick={(e) => {
          if (
            (e.target as HTMLElement).closest('.pin, .composer, .add-comment, a, button.ref, button.op-link, input, textarea') &&
            !commentMode
          )
            return
          if ((e.target as HTMLElement).closest('.pin, .composer')) return
          const el = target(e)
          if (el && scroller.current) onPick(el.dataset.ptr!, el, content.current!)
        }}
      >
        <div className="canvas-content" ref={content}>
          <Frame root={viewRoot} />
          {hover && (
            <div
              className={`hover-box ${commentMode ? 'commenting' : ''}`}
              style={{ top: hover.top, left: hover.left, width: hover.width, height: hover.height }}
            />
          )}
          {hover && !commentMode && onAdd && (
            <button
              className="add-comment"
              style={{ top: hover.top + 2, left: hover.left + hover.width - 26 }}
              title="Comment here"
              onClick={(e) => {
                e.stopPropagation()
                const el = content.current?.querySelector<HTMLElement>(`[data-ptr="${CSS.escape(hover.ptr)}"]`)
                if (el && content.current) onAdd(hover.ptr, el, content.current)
              }}
            >
              +
            </button>
          )}
          {pins.map((g) => {
            const t = g.threads[0]
            const active = g.threads.some((x) => x.id === selectedThread)
            return (
              <button
                key={g.ptr}
                className={`pin ${active ? 'active' : ''} ${g.threads.every((x) => x.status === 'resolved') ? 'resolved' : ''}`}
                style={{ top: g.top, left: g.left }}
                onClick={(e) => {
                  e.stopPropagation()
                  const i = g.threads.findIndex((x) => x.id === selectedThread)
                  onThread(g.threads[(i + 1) % g.threads.length])
                }}
                title={g.threads.map((x) => `${x.comments[0]?.author}: ${x.comments[0]?.body.slice(0, 80)}`).join('\n')}
              >
                <Avatar name={t.comments[0]?.author ?? '?'} color={t.comments[0]?.color} size={22} />
                {g.threads.length > 1 && <span className="pin-count">{g.threads.length}</span>}
              </button>
            )
          })}
          {composer && <ComposerBox composer={composer} onClose={onCloseComposer} onCreated={onCreated} />}
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- composer

function ComposerBox({ composer, onClose, onCreated }: { composer: Composer; onClose: () => void; onCreated: (t: Thread) => void }) {
  const { documentId, data, user, versionId, index } = useReview()
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const line = index.nodes.get(composer.pointer)?.line

  const submit = async () => {
    if (!body.trim()) return
    setBusy(true)
    try {
      onCreated(await api.createThread(documentId, { versionId, pointer: composer.pointer, author: user.name, color: user.color, body }))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <div
      className="composer"
      role="presentation"
      style={{ top: composer.y, left: Math.max(8, composer.x) }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="composer-anchor">
        <Avatar name={user.name} color={user.color} size={20} />
        <span title={composer.pointer || '/'}>{labelFor(data, composer.pointer)}</span>
        {line && <span className="muted small">line {line}</span>}
      </div>
      <textarea
        autoFocus
        rows={3}
        placeholder="Add a comment…"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose()
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
        }}
      />
      {error && <p className="error small">{error}</p>}
      <div className="row-actions">
        <span className="muted small">⌘↵ to post</span>
        <button className="btn sm" onClick={onClose}>
          Cancel
        </button>
        <button className="btn sm primary" disabled={busy || !body.trim()} onClick={submit}>
          Post
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- export

function ExportMenu({ versionId }: { versionId: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  const item = (label: string, hint: string, url: string) => (
    <button
      onClick={() => {
        download(url)
        setOpen(false)
      }}
    >
      <strong>{label}</strong>
      <span className="muted small">{hint}</span>
    </button>
  )
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="btn sm" onClick={() => setOpen(!open)}>
        Export ▾
      </button>
      {open && (
        <div className="menu">
          {item('Spec with inline comments', 'YAML, open threads as # name: comments', api.exportUrl(versionId, 'yaml', false))}
          {item('… including resolved', 'YAML, resolved threads marked [resolved]', api.exportUrl(versionId, 'yaml', true))}
          {item('Review report', 'Markdown, threads in source order', api.exportUrl(versionId, 'md', true))}
          {item('Postman collection', 'Portman contract tests, pointed at the live mock', api.exportUrl(versionId, 'postman', false))}
        </div>
      )}
    </div>
  )
}

/** Owner only: ask Claude to review this version. Its findings arrive as threads through the normal live updates. */
function AiReviewButton({ versionId, versionNumber }: { versionId: string; versionNumber: number }) {
  const [available, setAvailable] = useState<boolean | null>(null)
  const [run, setRun] = useState<AiReviewRun | null>(null)
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    let current = true
    api.session().then((s) => current && setAvailable(Boolean(s.aiReview)))
    api.aiReview(versionId).then((r) => current && setRun(r))
    return () => {
      current = false
    }
  }, [versionId])

  // Follow a running review until it ends.
  const running = run?.status === 'running'
  useEffect(() => {
    if (!running) return
    const t = setInterval(async () => {
      const r = await api.aiReview(versionId).catch(() => null)
      if (!r || r.status === 'running') return
      setRun(r)
      setNote(
        r.status === 'done' ? `Claude added ${r.findings ?? 0} comment${r.findings === 1 ? '' : 's'}` : `AI review failed: ${r.error}`,
      )
    }, 3000)
    return () => clearInterval(t)
  }, [running, versionId])

  useEffect(() => {
    if (!note) return
    const t = setTimeout(() => setNote(null), 8000)
    return () => clearTimeout(t)
  }, [note])

  if (available === null) return null
  const start = async () => {
    if (!available) {
      await confirmAction({
        title: 'AI review is not set up',
        body: 'This server has no Anthropic API key. Set ANTHROPIC_API_KEY on the deployment to turn it on.',
        confirm: 'OK',
      })
      return
    }
    const sure = await confirmAction({
      title: `Ask Claude to review v${versionNumber}?`,
      body: 'Claude reads this version and posts its findings as comments, pinned to the lines they are about. It skips points that open threads already make. Everyone with a link sees them. It takes a few minutes.',
      confirm: 'Start review',
    })
    if (!sure) return
    try {
      setRun(await api.startAiReview(versionId))
      setNote(null)
    } catch (e) {
      setNote((e as Error).message)
    }
  }
  return (
    <span className="ai-review">
      <button
        className={`btn sm ai-btn ${running ? 'busy' : ''}`}
        onClick={start}
        disabled={running}
        title="Ask Claude to review this version"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
          <path d="M8 1.5l1.6 4.4 4.4 1.6-4.4 1.6L8 13.5l-1.6-4.4L2 7.5l4.4-1.6z" fill="currentColor" />
        </svg>
        {running ? 'Claude is reviewing…' : 'AI review'}
      </button>
      {note && (
        <span className="ai-note" role="status">
          {note}
        </span>
      )}
    </span>
  )
}

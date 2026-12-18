import { useEffect, useMemo, useRef, useState } from 'react'
import { AI_AUTHOR_ID, api, type Role, type Thread, type User, type VersionMeta } from '../api'
import { labelFor } from '../../shared/spec.js'
import { Avatar, RichText, timeAgo } from '../lib'
import { threadState, viewRootOf, within, type Index } from '../review'
import { confirmAction } from './Dialog'
import { HistoryList } from './History'

type HistoryCtx = { labelOf: (p: string) => string; versionOf: (id: string | null) => number | undefined }

type Filter = 'open' | 'resolved' | 'all'

interface Props {
  threads: Thread[]
  index: Index
  versionId: string
  versions: VersionMeta[]
  viewRoot: string
  user: User
  role: Role
  selectedThread: string | undefined
  onSelectThread: (t: Thread) => void
  onChange: (t: Thread | { deleted: string }) => void
  historyCtx: HistoryCtx
}

export function CommentsPanel({
  threads,
  index,
  versionId,
  versions,
  viewRoot,
  user,
  role,
  selectedThread,
  onSelectThread,
  onChange,
  historyCtx,
}: Props) {
  const [filter, setFilter] = useState<Filter>('open')
  const [scope, setScope] = useState<'view' | 'all'>('all')
  const [query, setQuery] = useState('')
  const listRef = useRef<HTMLDivElement>(null)

  const vnum = useMemo(() => new Map(versions.map((v) => [v.id, v.number])), [versions])
  const open = threads.filter((t) => t.status === 'open').length

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    const lineOf = (t: Thread) => index.nodes.get(t.pointer)?.line ?? Number.MAX_SAFE_INTEGER
    return threads
      .filter((t) => filter === 'all' || t.status === filter)
      .filter((t) => scope === 'all' || (within(t.pointer, viewRoot) && viewRootOf(t.pointer) === viewRoot))
      .filter(
        (t) =>
          !q ||
          t.comments.some((c) => c.body.toLowerCase().includes(q) || c.author.toLowerCase().includes(q)) ||
          t.pointer.toLowerCase().includes(q),
      )
      .sort((a, b) => lineOf(a) - lineOf(b) || a.created_at.localeCompare(b.created_at))
  }, [threads, filter, scope, query, viewRoot, index])

  useEffect(() => {
    if (!selectedThread) return
    listRef.current?.querySelector(`[data-thread="${selectedThread}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selectedThread])

  const authors = useMemo(() => [...new Set(threads.flatMap((t) => t.comments.map((c) => c.author)))], [threads])

  return (
    <aside className="comments">
      <div className="comments-head">
        <h2>
          Comments{' '}
          <span className="muted small">
            {open} open · {threads.length} total
          </span>
        </h2>
        <div className="seg">
          {(['open', 'resolved', 'all'] as Filter[]).map((f) => (
            <button key={f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
              {f[0].toUpperCase() + f.slice(1)}
            </button>
          ))}
        </div>
        <div className="comments-tools">
          <input
            placeholder={`Search comments${authors.length ? ` (${authors.slice(0, 3).join(', ')}…)` : ''}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className="check small">
            <input type="checkbox" checked={scope === 'view'} onChange={(e) => setScope(e.target.checked ? 'view' : 'all')} />
            This frame only
          </label>
        </div>
      </div>
      <div className="thread-list" ref={listRef}>
        {shown.length === 0 && (
          <div className="no-threads">
            {threads.length > 0 ? (
              'Nothing matches these filters.'
            ) : role === 'view' ? (
              'No comments yet.'
            ) : (
              <>
                No comments yet. Press <kbd>C</kbd> and click anything to comment.
              </>
            )}
          </div>
        )}
        {shown.map((t) => (
          <ThreadCard
            key={t.id}
            thread={t}
            label={labelFor(index.data, t.pointer)}
            state={threadState(t, index, versionId)}
            createdIn={vnum.get(t.version_id)}
            currentVersion={vnum.get(versionId)}
            user={user}
            role={role}
            active={t.id === selectedThread}
            onSelect={() => onSelectThread(t)}
            onChange={onChange}
            historyCtx={historyCtx}
          />
        ))}
      </div>
    </aside>
  )
}

interface CardProps {
  thread: Thread
  label: string
  state: ReturnType<typeof threadState>
  createdIn?: number
  currentVersion?: number
  user: User
  role: Role
  active: boolean
  onSelect: () => void
  onChange: (t: Thread | { deleted: string }) => void
  historyCtx: HistoryCtx
}

function ThreadCard({ thread, label, state, createdIn, currentVersion, user, role, active, onSelect, onChange, historyCtx }: CardProps) {
  const [showHistory, setShowHistory] = useState(false)
  // The server enforces the same rule: guests change only comments from this browser; the owner moderates.
  const mayEdit = (c: Thread['comments'][number]) => role === 'owner' || (role === 'comment' && c.author_id === user.id)
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [error, setError] = useState<string>()
  const [first, ...replies] = thread.comments

  const run = async (fn: () => Promise<Thread | { deleted: string }>) => {
    setBusy(true)
    setError(undefined)
    try {
      onChange(await fn())
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const sendReply = async () => {
    if (!reply.trim()) return
    if (await run(() => api.reply(thread.id, { author: user.name, color: user.color, body: reply }))) setReply('')
  }

  const comment = (c: Thread['comments'][number], isFirst: boolean) => (
    <div key={c.id} className={`comment ${isFirst ? 'first' : ''}`}>
      <div className="comment-head">
        <Avatar name={c.author} color={c.color} size={isFirst ? 24 : 20} />
        <strong>{c.author}</strong>
        {c.author_id === AI_AUTHOR_ID && (
          <span className="badge ai" title="Written by the AI reviewer">
            AI
          </span>
        )}
        <span className="muted small" title={new Date(c.created_at).toLocaleString()}>
          {timeAgo(c.created_at)}
          {c.edited_at ? ' · edited' : ''}
        </span>
        {mayEdit(c) && editing !== c.id && (
          <span className="comment-actions">
            <button
              className="link small"
              onClick={(e) => {
                e.stopPropagation()
                setEditing(c.id)
                setEditText(c.body)
              }}
            >
              Edit
            </button>
            <button
              className="link small danger"
              onClick={async (e) => {
                e.stopPropagation()
                const whole = isFirst && thread.comments.length === 1
                if (
                  await confirmAction({
                    title: whole ? 'Delete this thread?' : 'Delete this comment?',
                    body: 'This cannot be undone.',
                    confirm: 'Delete',
                    danger: true,
                  })
                )
                  run(() => api.deleteComment(c.id))
              }}
            >
              Delete
            </button>
          </span>
        )}
      </div>
      {editing === c.id ? (
        <div className="edit-box" role="presentation" onClick={(e) => e.stopPropagation()}>
          <textarea
            autoFocus
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(null)
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey))
                run(() => api.editComment(c.id, editText)).then((ok) => ok && setEditing(null))
            }}
          />
          <div className="row-actions">
            <button className="btn sm" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button
              className="btn sm primary"
              disabled={busy || !editText.trim()}
              onClick={() => run(() => api.editComment(c.id, editText)).then((ok) => ok && setEditing(null))}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <div className="comment-body">
          <RichText text={c.body} />
        </div>
      )}
    </div>
  )

  return (
    <div
      className={`thread ${active ? 'active' : ''} ${thread.status}`}
      data-thread={thread.id}
      role="button"
      tabIndex={0}
      aria-pressed={active}
      onClick={onSelect}
      onKeyDown={(e) => e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onSelect())}
    >
      <div className="thread-anchor">
        <span className="anchor-label" title={`Show in the spec: ${thread.pointer || '/'}`}>
          {label}
        </span>
        <span className="thread-badges">
          {thread.severity === 'major' && (
            <span className="badge red" title="Major: blocks approval until resolved">
              major
            </span>
          )}
          {state === 'detached' && (
            <span className="badge red" title="This node does not exist in the version you are viewing">
              detached
            </span>
          )}
          {state === 'changed' && (
            <span className="badge amber" title={`The node changed after this comment (v${createdIn})`}>
              changed since v{createdIn}
            </span>
          )}
          {state === 'ok' && createdIn !== undefined && createdIn !== currentVersion && <span className="badge">v{createdIn}</span>}
          {thread.origin === 'import' && (
            <span className="badge" title="Imported from an inline comment in the spec">
              inline
            </span>
          )}
        </span>
        <button
          className={`resolve-btn ${thread.status === 'resolved' ? 'on' : ''}`}
          title={thread.status === 'resolved' ? `Resolved by ${thread.resolved_by ?? 'someone'}. Click to reopen` : 'Resolve'}
          disabled={busy || role === 'view'}
          onClick={(e) => {
            e.stopPropagation()
            run(() => api.setStatus(thread.id, thread.status === 'open' ? 'resolved' : 'open', user.name))
          }}
        >
          ✓
        </button>
      </div>
      {first && comment(first, true)}
      {replies.map((c) => comment(c, false))}
      {thread.status === 'resolved' && (
        <div className="resolved-note muted small">
          Resolved by {thread.resolved_by ?? 'someone'} {thread.resolved_at ? timeAgo(thread.resolved_at) : ''}
        </div>
      )}
      {active && (
        <div className="thread-tools" role="presentation" onClick={(e) => e.stopPropagation()}>
          {role !== 'view' && (
            <button
              className="link small"
              disabled={busy}
              title={thread.severity === 'major' ? 'Stop blocking approval' : 'Block approval until this thread is resolved'}
              onClick={() => run(() => api.setSeverity(thread.id, thread.severity === 'major' ? null : 'major'))}
            >
              {thread.severity === 'major' ? 'Remove major' : 'Mark major'}
            </button>
          )}
          <button className="link small" onClick={() => setShowHistory(!showHistory)}>
            {showHistory ? 'Hide history' : 'History'}
          </button>
        </div>
      )}
      {active && showHistory && (
        <div className="thread-history" role="presentation" onClick={(e) => e.stopPropagation()}>
          <HistoryList documentId={thread.document_id} threadId={thread.id} ctx={historyCtx} refresh={thread} />
        </div>
      )}
      {active && role !== 'view' && (
        <div className="reply-box" role="presentation" onClick={(e) => e.stopPropagation()}>
          <textarea
            placeholder="Reply…"
            rows={reply ? 3 : 1}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendReply()
            }}
          />
          {reply.trim() && (
            <div className="row-actions">
              <span className="muted small">⌘↵ to send</span>
              <button className="btn sm primary" disabled={busy} onClick={sendReply}>
                Reply
              </button>
            </div>
          )}
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  )
}

// The history of a review or of one thread: every change, who made it, how they were let in, and when.

import { useEffect, useState } from 'react'
import { api, type HistoryEvent } from '../api'
import { timeAgo } from '../lib'

interface Ctx {
  /** A readable name for a JSON Pointer in the spec. */
  labelOf: (pointer: string) => string
  /** v-number of a version id. */
  versionOf: (versionId: string | null) => number | undefined
}

const quote = (v: unknown) => (typeof v === 'string' ? `"${v.length > 60 ? `${v.slice(0, 60)}…` : v}"` : '')

/** What happened, as a short phrase after the actor's name. */
export function describe(e: HistoryEvent, { labelOf, versionOf }: Ctx): string {
  const d = (e.data ?? {}) as Record<string, unknown>
  const v = versionOf(e.version_id)
  switch (e.action) {
    case 'document.create':
      return `created the review ${quote(d.name)}`
    case 'document.rename':
      return `renamed the review from ${quote(d.before)} to ${quote(d.after)}`
    case 'document.icon':
      return 'changed the icon'
    case 'document.icon_clear':
      return 'removed the icon'
    case 'version.upload':
      return `uploaded v${d.number}${d.label ? ` (${d.label})` : ''}${d.imported ? `, with ${d.imported} inline comments` : ''}`
    case 'thread.create':
      return `started a thread on ${typeof d.pointer === 'string' ? labelOf(d.pointer) : 'the spec'}${d.severity === 'major' ? ', marked major' : ''}`
    case 'comment.add':
      return 'replied'
    case 'comment.edit':
      return 'edited a comment'
    case 'comment.delete':
      return `deleted a comment${d.author ? ` by ${d.author}` : ''}`
    case 'thread.resolve':
      return 'resolved the thread'
    case 'thread.reopen':
      return 'reopened the thread'
    case 'thread.severity':
      return d.after === 'major' ? 'marked the thread major (blocks approval)' : 'removed the major mark'
    case 'thread.move':
      return `moved the thread from ${labelOf(String(d.before))} to ${labelOf(String(d.after))}`
    case 'link.create':
      return `created a ${d.approver ? 'approver' : d.role} link${d.label ? ` for ${quote(d.label)}` : ''}`
    case 'link.revoke':
      return `revoked the ${d.approver ? 'approver' : d.role} link${d.label ? ` for ${quote(d.label)}` : ''}`
    case 'ai_review.start':
      return `started an AI review${v ? ` of v${v}` : ''}`
    case 'ai_review.finish':
      return `finished the AI review: ${d.findings} finding${d.findings === 1 ? '' : 's'}`
    case 'ai_review.fail':
      return `could not finish the AI review: ${d.error}`
    case 'approval.required':
      return `set the approvals needed from ${d.before} to ${d.after}`
    case 'approval.approve':
      return `approved${v ? ` v${v}` : ''}`
    case 'approval.withdraw':
      return `withdrew their approval${v ? ` of v${v}` : ''}`
    default:
      return e.action
  }
}

function actorOf(e: HistoryEvent) {
  const via = e.actor_via ?? 'system'
  const name = e.actor_name ?? (via === 'owner' ? 'Owner' : via === 'ai' ? 'Claude' : via === 'system' ? 'Redline' : 'A guest')
  const how =
    via === 'owner'
      ? 'owner'
      : via === 'ai'
        ? 'AI'
        : via.startsWith('link:')
          ? `via link "${via.slice(5)}"`
          : via === 'link'
            ? 'via a link'
            : ''
  return { name, how }
}

export function HistoryList({
  documentId,
  threadId,
  ctx,
  refresh,
}: {
  documentId: string
  threadId?: string
  ctx: Ctx
  refresh?: unknown
}) {
  const [events, setEvents] = useState<HistoryEvent[] | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let current = true
    api.history(documentId, threadId).then(
      (r) => current && setEvents(r),
      (e) => current && setError((e as Error).message),
    )
    return () => {
      current = false
    }
  }, [documentId, threadId, refresh])

  if (error) return <p className="error small">{error}</p>
  if (!events) return <p className="muted small">Loading history…</p>
  if (!events.length) return <p className="muted small">No recorded changes yet. History starts with changes made after 18 Dec 2026.</p>
  return (
    <ol className="history">
      {[...events].reverse().map((e) => {
        const who = actorOf(e)
        const d = (e.data ?? {}) as Record<string, unknown>
        return (
          <li key={e.id}>
            <div>
              <strong>{who.name}</strong> {who.how && <span className="muted small">({who.how})</span>} {describe(e, ctx)}
            </div>
            {e.action === 'comment.edit' && typeof d.before === 'string' && (
              <div className="history-diff">
                <del>{d.before}</del>
                <ins>{String(d.after)}</ins>
              </div>
            )}
            {e.action === 'comment.delete' && typeof d.before === 'string' && (
              <div className="history-diff">
                <del>{d.before}</del>
              </div>
            )}
            <time className="muted small" dateTime={e.at} title={new Date(e.at).toLocaleString()}>
              {timeAgo(e.at)}
            </time>
          </li>
        )
      })}
    </ol>
  )
}

export function HistoryDialog({ documentId, ctx, onClose }: { documentId: string; ctx: Ctx; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal history-modal" role="dialog" aria-modal aria-label="History">
        <header>
          <h2>History</h2>
          <button className="link" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="history-scroll">
          <HistoryList documentId={documentId} ctx={ctx} />
        </div>
      </div>
    </div>
  )
}

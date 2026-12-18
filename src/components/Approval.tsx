// Approval of the latest version: a chip in the top bar that opens the details.
// Rules (enforced on the server): the owner and approver links may approve; the owner sets how many
// approvals are needed; open major threads block approval; a new version starts again at zero.

import { useEffect, useRef, useState } from 'react'
import { api, type ApprovalState } from '../api'
import { timeAgo } from '../lib'
import { confirmAction } from './Dialog'

interface Props {
  documentId: string
  isOwner: boolean
  /** Changes whenever the review or its threads change, so the state is fetched again. */
  refresh: unknown
  viewingVersionId: string
  onShowMajor: () => void
}

export function ApprovalButton({ documentId, isOwner, refresh, viewingVersionId, onShowMajor }: Props) {
  const [state, setState] = useState<ApprovalState | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [codeSentTo, setCodeSentTo] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let current = true
    const t = setTimeout(
      () =>
        api.approval(documentId).then(
          (s) => current && setState(s),
          () => undefined,
        ),
      250,
    )
    return () => {
      current = false
      clearTimeout(t)
    }
  }, [documentId, refresh])

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  if (!state) return null

  const act = async (fn: () => Promise<ApprovalState>) => {
    setBusy(true)
    setError(undefined)
    try {
      setState(await fn())
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const sendCode = () =>
    act(async () => {
      const r = await api.requestApprovalCode(documentId)
      setCodeSentTo(r.sentTo)
      setCode('')
      return state
    })
  const confirmCode = () =>
    act(async () => {
      await api.verifyApprovalCode(documentId, code)
      setCodeSentTo(null)
      return api.approval(documentId)
    })

  const approve = async () => {
    const sure = await confirmAction({
      title: `Approve v${state.versionNumber}?`,
      body: 'Your approval is recorded with your name and the time, and shown to everyone on this review. A new version needs a new approval.',
      confirm: 'Approve',
    })
    if (sure) act(() => api.approve(documentId, state.versionId))
  }

  const count = `${state.approvals.length} of ${state.required}`
  const chip =
    state.state === 'approved'
      ? { cls: 'ok', text: `✓ Approved v${state.versionNumber}` }
      : state.state === 'blocked'
        ? { cls: 'blocked', text: `Blocked · ${state.majorOpen} major` }
        : { cls: 'pending', text: `${count} approvals` }

  return (
    <div className="approval" ref={root}>
      <button className={`approval-chip ${chip.cls}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="dialog">
        {chip.text}
      </button>
      {open && (
        <div className="approval-pop" role="dialog" aria-label="Approval">
          <h3>Approval of v{state.versionNumber}</h3>
          {viewingVersionId !== state.versionId && (
            <p className="note small">You are looking at an older version. Approval applies to the latest version only.</p>
          )}
          <p className="muted small">
            Needs {state.required} approval{state.required === 1 ? '' : 's'} from the owner or an approver link. Open major threads block
            it. A new version starts again at zero.
          </p>

          {state.majorOpen > 0 && (
            <div className="approval-block">
              <span>
                {state.majorOpen} open major thread{state.majorOpen === 1 ? '' : 's'} must be resolved first.
              </span>
              <button
                className="link"
                onClick={() => {
                  setOpen(false)
                  onShowMajor()
                }}
              >
                Show
              </button>
            </div>
          )}

          <ul className="approval-list">
            {state.approvals.map((a) => (
              <li key={a.name + a.at}>
                <span className="ok-dot">✓</span> <strong>{a.name}</strong>
                {a.byOwner && <span className="muted small"> (owner)</span>}
                {a.verified && (
                  <span className="muted small" title="Confirmed by a code sent to their email">
                    {' '}
                    · email confirmed
                  </span>
                )}
                <span className="muted small"> · {timeAgo(a.at)}</span>
              </li>
            ))}
            {state.pending.map((name) => (
              <li key={`p-${name}`} className="muted">
                <span className="wait-dot">○</span> {name} <span className="small">· waiting</span>
              </li>
            ))}
            {!state.approvals.length && !state.pending.length && (
              <li className="muted small">No approvals yet.{isOwner ? ' Create an approver link in Share, or approve yourself.' : ''}</li>
            )}
          </ul>

          {isOwner && (
            <label className="approval-required small">
              Approvals needed
              <select
                value={state.required}
                disabled={busy}
                onChange={(e) => act(() => api.setRequiredApprovals(documentId, Number(e.target.value)))}
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          )}

          {error && <p className="error small">{error}</p>}
          {state.canApprove && state.verification === 'needed' && (
            <div className="approval-verify">
              {codeSentTo ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    confirmCode()
                  }}
                >
                  <p className="small">
                    We sent a 6-digit code to <strong>{codeSentTo}</strong>. It expires in 10 minutes.
                  </p>
                  <div className="approval-code">
                    <input
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="123456"
                      aria-label="Code from the email"
                      autoFocus
                    />
                    <button className="btn sm primary" disabled={busy || code.length !== 6}>
                      Confirm
                    </button>
                  </div>
                  <button type="button" className="link small" disabled={busy} onClick={sendCode}>
                    Send a new code
                  </button>
                </form>
              ) : (
                <>
                  <p className="small">
                    To {state.approvedByMe ? 'withdraw this approval' : 'approve'}, first confirm your email,{' '}
                    <strong>{state.verifyEmail}</strong>. We send you a code.
                  </p>
                  <div className="approval-actions">
                    <button className="btn sm primary" disabled={busy} onClick={sendCode}>
                      Email me a code
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {state.canApprove && state.verification !== 'needed' && (
            <div className="approval-actions">
              {state.approvedByMe ? (
                <button className="btn sm" disabled={busy} onClick={() => act(() => api.withdrawApproval(documentId))}>
                  Withdraw my approval
                </button>
              ) : (
                <button className="btn sm primary" disabled={busy || state.majorOpen > 0} onClick={approve}>
                  Approve v{state.versionNumber}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

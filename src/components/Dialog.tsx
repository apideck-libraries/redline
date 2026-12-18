// In-app replacements for window.prompt and window.confirm, in the app's own modal style.
// Call ask() or confirmAction() from anywhere; <DialogHost /> (mounted once in App) shows them.

import { useEffect, useRef, useState } from 'react'

interface AskOptions {
  title: string
  label?: string
  value?: string
  placeholder?: string
  confirm?: string
}
interface ConfirmOptions {
  title: string
  body?: string
  confirm?: string
  danger?: boolean
}
type Request = ({ kind: 'ask' } & AskOptions) | ({ kind: 'confirm' } & ConfirmOptions)
type Pending = Request & { resolve: (v: string | boolean | null) => void }

let show: ((p: Pending) => void) | null = null

/** A text field in a dialog. Resolves to the trimmed text, or null when cancelled or empty. */
export function ask(options: AskOptions): Promise<string | null> {
  return new Promise((resolve) => (show ? show({ kind: 'ask', ...options, resolve: (v) => resolve(v as string | null) }) : resolve(null)))
}

/** A yes/no question in a dialog. Resolves to true only when confirmed. */
export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => (show ? show({ kind: 'confirm', ...options, resolve: (v) => resolve(v === true) }) : resolve(false)))
}

export function DialogHost() {
  const [pending, setPending] = useState<Pending | null>(null)
  useEffect(() => {
    show = (p) => setPending(p)
    return () => {
      show = null
    }
  }, [])
  if (!pending) return null
  const close = (v: string | boolean | null) => {
    pending.resolve(v)
    setPending(null)
  }
  return <DialogView key={pending.title} request={pending} onClose={close} />
}

function DialogView({ request, onClose }: { request: Request; onClose: (v: string | boolean | null) => void }) {
  const [text, setText] = useState(request.kind === 'ask' ? (request.value ?? '') : '')
  const input = useRef<HTMLInputElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (request.kind === 'ask') input.current?.select()
    else confirmButton.current?.focus()
  }, [request.kind])

  const submit = () => (request.kind === 'ask' ? onClose(text.trim() || null) : onClose(true))
  const danger = request.kind === 'confirm' && request.danger

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={(e) => e.target === e.currentTarget && onClose(null)}
      onKeyDown={(e) => e.key === 'Escape' && onClose(null)}
    >
      <form
        className="modal dialog"
        role="dialog"
        aria-modal
        aria-label={request.title}
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <h2>{request.title}</h2>
        {request.kind === 'confirm' && request.body && <p className="dialog-body">{request.body}</p>}
        {request.kind === 'ask' && (
          <label>
            {request.label && <span className="dialog-label">{request.label}</span>}
            <input ref={input} value={text} placeholder={request.placeholder} onChange={(e) => setText(e.target.value)} maxLength={200} />
          </label>
        )}
        <footer>
          <button type="button" className="btn" onClick={() => onClose(null)}>
            Cancel
          </button>
          <button
            ref={confirmButton}
            type="submit"
            className={`btn ${danger ? 'danger' : 'primary'}`}
            disabled={request.kind === 'ask' && !text.trim()}
          >
            {request.confirm ?? (request.kind === 'ask' ? 'Save' : 'OK')}
          </button>
        </footer>
      </form>
    </div>
  )
}

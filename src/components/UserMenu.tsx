// The avatar at the top right: your name, change it, and (on a deployed server, as owner) sign out.

import { useEffect, useRef, useState } from 'react'
import { api, type User } from '../api'
import { Avatar } from '../lib'
import { ask, confirmAction } from './Dialog'

export function UserMenu({ user, onRename, children }: { user: User; onRename: (name: string) => void; children?: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const [canSignOut, setCanSignOut] = useState(false)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    let current = true
    // Only an owner who signed in with the key can sign out; on localhost this machine is always the owner.
    api.session().then((s) => current && setCanSignOut(s.owner && Boolean(s.ownerSignIn)))
    const close = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', close)
    return () => {
      current = false
      document.removeEventListener('mousedown', close)
    }
  }, [open])

  const rename = async () => {
    setOpen(false)
    const name = await ask({ title: 'Your name', label: 'Shown on your comments and to others viewing a review', value: user.name })
    if (name) onRename(name)
  }
  const signOut = async () => {
    setOpen(false)
    const sure = await confirmAction({
      title: 'Sign out as owner?',
      body: 'This browser stops being the owner. To sign in again you need the owner key.',
      confirm: 'Sign out',
    })
    if (!sure) return
    await api.signOut()
    window.location.hash = ''
    window.location.reload()
  }

  return (
    <div className="user-menu" ref={root}>
      <button
        className="user-menu-btn"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Signed in as ${user.name}`}
      >
        <Avatar name={user.name} color={user.color} size={26} />
        {children}
      </button>
      {open && (
        <div className="user-menu-pop" role="menu">
          <div className="user-menu-who">
            <strong>{user.name}</strong>
            <span className="muted small">{canSignOut ? 'Owner' : 'This browser'}</span>
          </div>
          <button role="menuitem" onClick={rename}>
            Change name
          </button>
          {canSignOut && (
            <button role="menuitem" className="danger" onClick={signOut}>
              Sign out
            </button>
          )}
        </div>
      )}
    </div>
  )
}

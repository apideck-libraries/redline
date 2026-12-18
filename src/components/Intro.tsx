// The front page for a visitor who is neither the owner nor on a secret link: what Redline is,
// a small picture of it at work, and the owner's way in.

import type { ReactNode } from 'react'
import { Logo } from '../App'

const FEATURES: { title: string; body: string; icon: ReactNode }[] = [
  {
    title: 'Comments pinned to the spec',
    body: 'Click any operation, schema, field or line. Threads stay on their node through every new version.',
    icon: <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H11l-4 4v-4h0a2 2 0 0 1-2-2z" />,
  },
  {
    title: 'Secret links',
    body: 'Invite reviewers to view or comment, without accounts. Set an expiry, revoke in one click.',
    icon: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />,
  },
  {
    title: 'A live mock of the design',
    body: 'Every version answers real HTTP calls, checks requests against the spec and flags examples that break it.',
    icon: <path d="M7 8l-4 4 4 4M17 8l4 4-4 4M14 5l-4 14" />,
  },
  {
    title: 'Versions and changes',
    body: 'Upload the next draft and see what changed since the last one, with every open thread carried over.',
    icon: <path d="M6 4v10a4 4 0 0 0 4 4h8M18 18l-3-3m3 3l-3 3M6 4l-3 3m3-3l3 3" />,
  },
  {
    title: 'Contract tests',
    body: 'Export a Postman collection with Portman tests that run against the mock or a real implementation.',
    icon: <path d="M9 12l2 2 4-4M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />,
  },
  {
    title: 'Works with your YAML',
    body: 'Inline # name: comments import as threads and export back into the file, for teams that review in Git.',
    icon: <path d="M8 4H6a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-2" />,
  },
]

export function Intro({ signIn }: { signIn?: ReactNode }) {
  return (
    <div className="intro">
      <header className="intro-nav">
        <div className="brand">
          <Logo size={22} /> Redline
        </div>
        <div className="spacer" />
        {signIn}
      </header>

      <main className="intro-main">
        <section className="intro-hero">
          <p className="intro-eyebrow">API design reviews</p>
          <h1>
            Figma, but for <span className="intro-mark">API reviews</span>.
          </h1>
          <p className="intro-lede">
            Pin comments on any operation, schema or line of an OpenAPI spec. Share a secret link, try every call on a live mock, and see
            what changed between drafts.
          </p>
          <p className="intro-note">Were you sent a link? Open it to join the review. No account needed.</p>
        </section>

        <IntroCanvas />

        <section className="intro-features">
          {FEATURES.map((f) => (
            <article key={f.title} className="intro-feature">
              <svg viewBox="0 0 24 24" aria-hidden>
                {f.icon}
              </svg>
              <h3>{f.title}</h3>
              <p>{f.body}</p>
            </article>
          ))}
        </section>
      </main>

      <footer className="intro-foot">Redline · built at Apideck</footer>
    </div>
  )
}

/** A still picture of a review: an operation card, two pinned threads and a live cursor. */
function IntroCanvas() {
  return (
    <div className="intro-canvas" aria-hidden>
      <div className="ic-card">
        <div className="ic-head">
          <span className="ic-method">GET</span>
          <code>/accounting/invoices</code>
        </div>
        <div className="ic-body">
          <div className="ic-title">List invoices</div>
          <div className="ic-row">
            <code>x-apideck-consumer-id</code>
            <span className="ic-type">header · string</span>
            <span className="ic-req">required</span>
          </div>
          <div className="ic-row ic-hot">
            <code>filter[updated_since]</code>
            <span className="ic-type">string · date-time</span>
          </div>
          <div className="ic-row">
            <code>limit</code>
            <span className="ic-type">integer · ≤ 200</span>
          </div>
          <div className="ic-row">
            <code>cursor</code>
            <span className="ic-type">string</span>
          </div>
          <div className="ic-resp">
            <span className="ic-code">200</span> GetInvoicesResponse <span className="ic-code ic-4">400</span>{' '}
            <span className="ic-code ic-4">422</span>
          </div>
        </div>
        <span className="ic-pin" style={{ top: 104, right: -14 }}>
          AM
        </span>
        <span className="ic-pin ic-pin-b" style={{ top: 12, right: -14 }}>
          SK
        </span>
      </div>

      <div className="ic-thread">
        <div className="ic-anchor">filter[updated_since]</div>
        <div className="ic-comment">
          <span className="ic-avatar">AM</span>
          <div>
            <strong>Alex</strong> <span className="ic-time">2h ago</span>
            <p>Should this match updated_at exactly, or include it? Say which in the description.</p>
          </div>
        </div>
        <div className="ic-comment">
          <span className="ic-avatar ic-avatar-b">SK</span>
          <div>
            <strong>Sam</strong> <span className="ic-time">just now</span>
            <p>Inclusive, like the other filters. I will add an example.</p>
          </div>
        </div>
      </div>

      <div className="ic-cursor">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M2 1l11 6-5 1.5L6 14z" fill="#12a594" stroke="#fff" strokeWidth="1" />
        </svg>
        <span>Jordan</span>
      </div>
    </div>
  )
}

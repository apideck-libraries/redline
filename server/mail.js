// Sends Redline's few emails (approval codes) through Resend's HTTP API.
// Without RESEND_API_KEY the message goes to the server log instead, for local use and tests.

import { appendFileSync } from 'node:fs'

const FROM = () => process.env.RESEND_FROM || 'Redline <redline@apideck.com>'

/** @param {{ to: string, subject: string, text: string }} m */
export async function sendMail(m) {
  const key = process.env.RESEND_API_KEY
  if (!key) {
    // End-to-end tests read the codes from this file.
    if (process.env.REDLINE_MAIL_FILE) appendFileSync(process.env.REDLINE_MAIL_FILE, `${JSON.stringify(m)}\n`)
    process.stderr.write(`[redline] mail (not sent, no RESEND_API_KEY) to ${m.to}: ${m.subject}\n${m.text}\n`)
    return { logged: true }
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: FROM(), to: [m.to], subject: m.subject, text: m.text }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Resend answered ${res.status}: ${body.slice(0, 200)}`)
  }
  return res.json()
}

/** d•••@example.com: enough to recognise your own address, not enough to learn someone else's. */
export function maskEmail(email) {
  const [user, domain] = String(email).split('@')
  return `${user.slice(0, 1)}•••@${domain ?? ''}`
}

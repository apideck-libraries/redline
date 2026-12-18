// Shared steps for the end-to-end tests. The owner is a browser on this machine (the local server
// grants it the owner cookie); a guest is a browser behind a forwarding proxy, as through a tunnel.

import { expect, type Browser, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

export const SPEC = `openapi: 3.0.0
info:
  title: Invoices
  version: '1'
paths:
  /invoices:
    get:
      summary: List invoices
      responses:
        '200':
          description: OK
  /invoices/{id}:
    get:
      summary: Get an invoice
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: string }
      responses:
        '200':
          description: OK
`

/** Ends with a unique suffix so parallel tests never read each other's review. */
export const uniqueName = (base: string) => `${base} ${Math.random().toString(36).slice(2, 8)}`

/** A new page as the owner, with a name set so no prompt interrupts the test. */
export async function ownerPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext()
  await ctx.addInitScript(() => {
    if (!localStorage.getItem('redline.user'))
      localStorage.setItem('redline.user', JSON.stringify({ id: 'gj', name: 'GJ', color: '#0090ff' }))
  })
  const page = await ctx.newPage()
  failOnPageErrors(page)
  return page
}

/** A new page as a guest: not on this machine, so no owner cookie. */
export async function guestPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' } })
  const page = await ctx.newPage()
  failOnPageErrors(page)
  return page
}

function failOnPageErrors(page: Page) {
  page.on('pageerror', (e) => {
    throw new Error(`Uncaught error in the page: ${e.message}`)
  })
}

/** Creates a review through the API (fast) and opens it. Returns its id. */
export async function createReview(page: Page, name: string, source = SPEC): Promise<string> {
  await page.goto('/')
  const id = await page.evaluate(
    async ({ name, source }) => {
      await fetch('/api/session')
      const r = await fetch('/api/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, source, author: 'GJ' }),
      })
      if (!r.ok) throw new Error(`create failed: ${r.status} ${await r.text()}`)
      return (await r.json()).id as string
    },
    { name, source },
  )
  await page.goto(`/#/d/${id}`)
  await expect(page.locator('.card').first()).toBeVisible()
  return id
}

/** Comment on the first operation card, as the canvas does it: comment mode, click, type, send. */
export async function openOperation(page: Page, nth = 0) {
  await page
    .locator('.outline-item')
    .filter({ has: page.locator('.method') })
    .nth(nth)
    .click()
  await expect(page.locator('.op-head')).toBeVisible()
}

/** Opens the nth operation from the sidebar and comments on it: comment mode, click, type, send. */
export async function commentOnOperation(page: Page, text: string, nth = 0) {
  await openOperation(page, nth)
  await page.keyboard.press('c')
  await page.locator('.op-head').click()
  await page.locator('.composer textarea').fill(text)
  await page.locator('.composer textarea').press('ControlOrMeta+Enter')
  await expect(page.locator('.thread', { hasText: text })).toBeVisible()
}

/** Creates a share link in the Share dialog and returns its URL on this server. */
export async function createLink(page: Page, opts: { kind: 'Can comment' | 'Can view' | 'Can approve'; label: string; email?: string }) {
  await page.locator('.share-btn').click()
  await page.locator('.share-new button', { hasText: opts.kind }).click()
  await page.locator('.share-new input').first().fill(opts.label)
  if (opts.email) await page.locator('.share-new input[type=email]').fill(opts.email)
  const before = await page.locator('.share-row').count()
  await page.locator('.share-new .btn.primary').click()
  await expect(page.locator('.share-row')).toHaveCount(before + 1)
  const url = await page.locator('.share-row').first().locator('.share-url').textContent()
  await page.keyboard.press('Escape')
  return new URL(url!).hash
}

/** Opens a share link as a guest and enters a name. */
export async function openAsGuest(page: Page, hash: string, name: string) {
  await page.goto(`/${hash}`)
  await page.getByPlaceholder('e.g. Alex').fill(name)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.locator('.card').first()).toBeVisible()
}

/** The newest approval code the server mailed to this address. */
export function lastCodeFor(email: string): string {
  const lines = readFileSync(path.join(process.env.E2E_DIR!, 'mail.jsonl'), 'utf8').trim().split('\n')
  const mail = lines.map((l) => JSON.parse(l)).findLast((m) => m.to === email)
  const code = mail?.text.match(/\b(\d{6})\b/)?.[1]
  if (!code) throw new Error(`No code mailed to ${email}`)
  return code
}

import { expect, test, type Page } from '@playwright/test'
import { commentOnOperation, createLink, createReview, guestPage, lastCodeFor, openAsGuest, ownerPage, uniqueName } from './helpers'

const chip = (p: Page) => p.locator('.approval-chip')

async function approveInPanel(page: Page) {
  await chip(page).click()
  await page
    .locator('.approval-actions')
    .getByRole('button', { name: /^Approve v\d/ })
    .click()
  await page.getByRole('button', { name: 'Approve', exact: true }).last().click()
}

test('a major thread blocks approval until it is resolved; the owner approves', async ({ browser }) => {
  const page = await ownerPage(browser)
  await createReview(page, uniqueName('Approve'))
  await expect(chip(page)).toHaveText('0 of 1 approvals')

  await commentOnOperation(page, 'Breaking: no pagination')
  await page.locator('.thread.active .thread-tools').getByRole('button', { name: 'Mark major' }).click()
  await expect(page.locator('.thread .badge', { hasText: 'major' })).toBeVisible()
  await expect(chip(page)).toHaveText('Blocked · 1 major')

  await chip(page).click()
  await expect(page.locator('.approval-actions button')).toBeDisabled()
  await chip(page).click()

  await page.locator('.thread.active .resolve-btn').click()
  await expect(chip(page)).toHaveText('0 of 1 approvals')
  await approveInPanel(page)
  await expect(chip(page)).toHaveText('✓ Approved v1')
})

test('an approver confirms their email with a code, then approves; a forwarded link cannot', async ({ browser }) => {
  const owner = await ownerPage(browser)
  const id = await createReview(owner, uniqueName('Email'))
  const email = `alex.${Math.random().toString(36).slice(2, 8)}@example.com`

  // The Share dialog asks for both a name and an email for an approver link.
  await owner.locator('.share-btn').click()
  await owner.locator('.share-new button', { hasText: 'Can approve' }).click()
  await owner.locator('.share-new .btn.primary').click()
  await expect(owner.locator('.modal .error')).toContainText('name')
  await owner.keyboard.press('Escape')
  const hash = await createLink(owner, { kind: 'Can approve', label: 'Alex', email })

  const alex = await guestPage(browser)
  await openAsGuest(alex, hash, 'Alex')
  await chip(alex).click()
  await expect(alex.locator('.approval-verify')).toContainText(`a•••@example.com`)
  await alex.getByRole('button', { name: 'Email me a code' }).click()
  await expect(alex.locator('.approval-code input')).toBeVisible()

  // A wrong code is refused and counts down.
  const code = lastCodeFor(email)
  await alex.locator('.approval-code input').fill(code === '000000' ? '111111' : '000000')
  await alex.locator('.approval-code').getByRole('button', { name: 'Confirm' }).click()
  await expect(alex.locator('.approval-pop .error')).toContainText('4 tries left')

  // The right code unlocks Approve.
  await alex.locator('.approval-code input').fill(code)
  await alex.locator('.approval-code').getByRole('button', { name: 'Confirm' }).click()
  await alex.locator('.approval-actions').getByRole('button', { name: 'Approve v1' }).click()
  await alex.getByRole('button', { name: 'Approve', exact: true }).last().click()
  await expect(chip(alex)).toHaveText('✓ Approved v1')
  await chip(alex).click()
  await expect(alex.locator('.approval-list')).toContainText('Alex')
  await expect(alex.locator('.approval-list')).toContainText('email confirmed')

  // The pass survives a reload in Alex's browser.
  await alex.reload()
  await expect(chip(alex)).toHaveText('✓ Approved v1')

  // Someone else with the forwarded link must confirm the email too: they never see the code.
  // They cannot withdraw Alex's approval either.
  const other = await guestPage(browser)
  await openAsGuest(other, hash, 'Someone')
  await chip(other).click()
  await expect(other.locator('.approval-verify')).toContainText('To withdraw this approval, first confirm your email')
  await expect(other.getByRole('button', { name: /Withdraw/ })).toHaveCount(0)
  const token = hash.split('/')[2]
  const status = await other.evaluate(
    async ({ id, token }) =>
      (await fetch(`/api/documents/${id}/approval`, { method: 'DELETE', headers: { 'x-redline-share': token } })).status,
    { id, token },
  )
  expect(status).toBe(403)
  await expect(chip(other)).toHaveText('✓ Approved v1')

  // The owner sees the confirmed approval in the history.
  await owner.reload()
  await owner.locator('.topbar').getByRole('button', { name: 'History' }).click()
  await expect(owner.locator('.history-modal')).toContainText('approved v1')
})

test('a new version resets the approvals', async ({ browser }) => {
  const page = await ownerPage(browser)
  const id = await createReview(page, uniqueName('Reset'))
  await approveInPanel(page)
  await expect(chip(page)).toHaveText('✓ Approved v1')

  await page.evaluate(async (id) => {
    await fetch(`/api/documents/${id}/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: "openapi: 3.0.0\ninfo:\n  title: Invoices\n  version: '2'\npaths: {}\n", author: 'GJ' }),
    })
  }, id)
  await page.reload()
  await expect(chip(page)).toHaveText('0 of 1 approvals')
})

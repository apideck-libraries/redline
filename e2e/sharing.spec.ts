import { expect, test } from '@playwright/test'
import { commentOnOperation, createLink, createReview, guestPage, openAsGuest, ownerPage, uniqueName } from './helpers'

test('a comment link: the guest comments, the owner sees it live', async ({ browser }) => {
  const owner = await ownerPage(browser)
  await createReview(owner, uniqueName('Shared'))
  const hash = await createLink(owner, { kind: 'Can comment', label: 'Partner team' })

  const guest = await guestPage(browser)
  await openAsGuest(guest, hash, 'Sam')
  await commentOnOperation(guest, 'Why is this not paginated?')

  // The owner's page polls and shows the guest's comment, under the guest's name.
  const t = owner.locator('.thread', { hasText: 'Why is this not paginated?' })
  await expect(t).toBeVisible({ timeout: 15_000 })
  await expect(t).toContainText('Sam')
})

test('a view link reads only', async ({ browser }) => {
  const owner = await ownerPage(browser)
  await createReview(owner, uniqueName('View only'))
  await commentOnOperation(owner, 'Owner note')
  const hash = await createLink(owner, { kind: 'Can view', label: 'Readers' })

  const guest = await guestPage(browser)
  await openAsGuest(guest, hash, 'Reader')
  await expect(guest.locator('.pill', { hasText: 'View only' })).toBeVisible()
  await expect(guest.locator('.comment-toggle')).toHaveCount(0)
  await expect(guest.locator('.thread', { hasText: 'Owner note' })).toBeVisible()
  // No Share, no upload for guests.
  await expect(guest.locator('.share-btn')).toHaveCount(0)
})

test('a revoked link stops working for the guest', async ({ browser }) => {
  const owner = await ownerPage(browser)
  await createReview(owner, uniqueName('Revoke'))
  const hash = await createLink(owner, { kind: 'Can comment', label: 'Temp' })
  const guest = await guestPage(browser)
  await openAsGuest(guest, hash, 'Temp')

  await owner.locator('.share-btn').click()
  owner.once('dialog', (d) => d.accept())
  await owner.locator('.share-row').first().getByRole('button', { name: 'Revoke' }).click()
  const confirm = owner
    .locator('.modal')
    .getByRole('button', { name: /Revoke/ })
    .last()
  if (await confirm.isVisible().catch(() => false)) await confirm.click()

  await expect(guest.getByText('This link no longer works')).toBeVisible({ timeout: 15_000 })
})

test('a page without a link or owner cookie shows the intro, not data', async ({ browser }) => {
  const guest = await guestPage(browser)
  await guest.goto('/')
  await expect(guest.locator('.card')).toHaveCount(0)
  const res = await guest.request.get('/api/documents', { headers: { 'x-forwarded-for': '203.0.113.9' } })
  expect(res.status()).toBe(401)
})

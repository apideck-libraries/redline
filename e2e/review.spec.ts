import { expect, test } from '@playwright/test'
import { SPEC, commentOnOperation, createReview, openOperation, ownerPage, uniqueName } from './helpers'

test('upload a spec, and its inline comments become threads', async ({ browser }) => {
  const page = await ownerPage(browser)
  const name = uniqueName('Uploaded')
  await page.goto('/')
  await page.getByRole('button', { name: 'New review' }).click()
  await page.locator('.modal input[type=file]').setInputFiles({
    name: 'invoices.yaml',
    mimeType: 'application/yaml',
    buffer: Buffer.from(SPEC.replace('    get:\n      summary: List', '    # apideck: add pagination\n    get:\n      summary: List')),
  })
  await page.locator('.modal .preview input').first().fill(name)
  await page.locator('.modal .btn.primary').click()
  await expect(page.locator('.thread', { hasText: 'add pagination' })).toBeVisible()
  await openOperation(page)
  await expect(page.locator('.op-head')).toContainText('/invoices')
  // The review is listed on the home page.
  await page.goto('/')
  await expect(page.getByText(name)).toBeVisible()
})

test('comment, reply, edit history, resolve, and the review history', async ({ browser }) => {
  const page = await ownerPage(browser)
  await createReview(page, uniqueName('Comments'))
  await commentOnOperation(page, 'Pagination is missing')

  const thread = page.locator('.thread.active')
  await thread.getByPlaceholder('Reply…').fill('Agreed, use a cursor')
  await thread.getByRole('button', { name: 'Reply' }).click()
  await expect(thread).toContainText('Agreed, use a cursor')

  await thread.locator('.resolve-btn').click()
  await expect(page.locator('.thread', { hasText: 'Pagination is missing' })).toHaveCount(0) // the Open tab hides it
  await page.locator('.comments .seg button', { hasText: 'Resolved' }).click()
  await page.locator('.thread', { hasText: 'Pagination is missing' }).click()

  // Per-thread history: created, reply, resolved, newest first.
  await page.locator('.thread.active .thread-tools').getByRole('button', { name: 'History' }).click()
  const items = page.locator('.thread-history .history li')
  await expect(items).toHaveCount(3)
  await expect(items.nth(0)).toContainText('resolved the thread')
  await expect(items.nth(2)).toContainText('started a thread on GET /invoices')

  // Review history in the top bar.
  await page.locator('.topbar').getByRole('button', { name: 'History' }).click()
  await expect(page.locator('.history-modal')).toContainText('created the review')
  await expect(page.locator('.history-modal')).toContainText('uploaded v1')
})

test('a new version keeps the threads and the export carries them', async ({ browser }) => {
  const page = await ownerPage(browser)
  const id = await createReview(page, uniqueName('Versions'))
  await commentOnOperation(page, 'Rename id to invoice_id', 1)

  const v2 = await page.evaluate(
    async ({ id, src }) => {
      const r = await fetch(`/api/documents/${id}/versions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: src, author: 'GJ', label: 'second' }),
      })
      return (await r.json()).id as string
    },
    { id, src: SPEC.replace("version: '1'", "version: '2'") },
  )
  await page.reload()
  await expect(page.locator('.topbar select').first()).toContainText('v2')
  await expect(page.locator('.thread', { hasText: 'Rename id to invoice_id' })).toBeVisible()

  const md = await page.evaluate(async (v) => (await fetch(`/api/versions/${v}/export?format=md&resolved=1`)).text(), v2)
  expect(md).toContain('Rename id to invoice_id')
})

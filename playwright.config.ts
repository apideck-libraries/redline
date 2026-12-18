// End-to-end tests: a real browser against a real server (production build, fresh SQLite file).
// Run with `npm run test:e2e`. Locally it uses the installed Chrome; CI installs Chromium.

import { defineConfig } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const PORT = Number(process.env.E2E_PORT ?? 4399)
// One fresh data folder per run; the workers inherit the path to read the mail the server "sends".
process.env.E2E_DIR ??= mkdtempSync(path.join(tmpdir(), 'redline-e2e-'))
const dir = process.env.E2E_DIR

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  expect: { timeout: 7_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel: process.env.CI ? undefined : 'chrome',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run build && node server/index.js',
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(PORT),
      REDLINE_DB: path.join(dir, 'redline.db'),
      REDLINE_MAIL_FILE: path.join(dir, 'mail.jsonl'),
      // No outside services: the AI reviewer is off, mail goes to the file above.
      ANTHROPIC_API_KEY: '',
      RESEND_API_KEY: '',
    },
  },
})

// Open a temporary public tunnel (Cloudflare quick tunnel) to the local Redline server, so secret
// links work for people outside this computer. Stop with Ctrl-C: the tunnel and its address go away.
//   npm run share            # tunnel to http://127.0.0.1:4321 (start `npm run dev` or `npm start` first)
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.PORT ?? 4321)
const file = path.join(path.dirname(process.env.REDLINE_DB ?? path.join(root, 'data', 'redline.db')), 'public-url')

try {
  const r = await fetch(`http://127.0.0.1:${port}/api/session`)
  if (!r.ok) throw new Error(String(r.status))
} catch {
  console.error(`No Redline server on 127.0.0.1:${port}. Start it first: npm run dev`)
  process.exit(1)
}

const cf = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] })
cf.on('error', () => {
  console.error('cloudflared is not installed: brew install cloudflared')
  process.exit(1)
})
let announced = false
cf.stderr.on('data', (d) => {
  const m = !announced && String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
  if (!m) return
  announced = true
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, m[0])
  console.log(
    `Tunnel open: ${m[0]}\nShare links now use this address. Only secret links work through it; the review list stays private.\nCtrl-C closes the tunnel.`,
  )
})
const stop = () => {
  try {
    fs.unlinkSync(file)
  } catch {}
  cf.kill()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
cf.on('exit', (code) => {
  try {
    fs.unlinkSync(file)
  } catch {}
  if (!announced) console.error(`cloudflared exited (${code}) before the tunnel opened.`)
  process.exit(code ?? 0)
})

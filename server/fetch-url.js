// Fetch a spec from a URL for the owner's upload dialog, without letting the server be used to reach
// internal addresses (SSRF): http(s) only, every address checked, redirects followed by hand and
// checked again, the connection pinned to the checked address (no DNS rebinding), size and time capped.

import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

export const MAX_BYTES = 20 * 1024 * 1024
const TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 5

export class FetchError extends Error {}

/** Whether an IP address is one the public internet routes to. */
export function isPublicAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224 // multicast and reserved
    )
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase()
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPublicAddress(mapped[1])
    if (v === '::' || v === '::1') return false
    const first = parseInt(v.split(':')[0] || '0', 16)
    if ((first & 0xfe00) === 0xfc00) return false // unique local fc00::/7
    if ((first & 0xffc0) === 0xfe80) return false // link-local fe80::/10
    if ((first & 0xff00) === 0xff00) return false // multicast
    if (v.startsWith('64:ff9b:') || v.startsWith('2001:db8:')) return false
    return true
  }
  return false
}

/** A GitHub "blob" page URL becomes the raw file URL; other URLs are unchanged. */
export function rawUrlOf(input) {
  const m = input.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/)
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` : input
}

async function checkedAddress(hostname, lookup, allowed) {
  const host = hostname.replace(/^\[|\]$/g, '')
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host)
  if (!addresses.length) throw new FetchError(`${hostname} does not resolve`)
  const bad = addresses.find((a) => !allowed(a.address))
  if (bad) throw new FetchError(`${hostname} points to a private or local address; only public URLs can be fetched`)
  return addresses[0]
}

function get(url, address, signal) {
  const lib = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.get(
      url,
      {
        signal,
        headers: { accept: 'application/yaml, application/json, text/yaml, text/plain, */*;q=0.5', 'user-agent': 'Redline spec fetch' },
        // Connect to the address that was checked, not to a fresh DNS answer.
        lookup: (_host, opts, cb) =>
          opts?.all ? cb(null, [{ address: address.address, family: address.family }]) : cb(null, address.address, address.family),
      },
      resolve,
    )
    req.on('error', reject)
  })
}

/**
 * @param {string} input the URL the owner typed
 * @param {{ lookup?: (host: string) => Promise<{address: string, family: number}[]>, allowed?: (ip: string) => boolean }} [deps]
 * @returns {Promise<{ source: string, filename: string, url: string }>}
 */
export async function fetchSpec(input, { lookup = (h) => dns.lookup(h, { all: true }), allowed = isPublicAddress } = {}) {
  let url
  try {
    url = new URL(rawUrlOf(String(input ?? '').trim()))
  } catch {
    throw new FetchError('That is not a valid URL')
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  try {
    for (let hop = 0; ; hop++) {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new FetchError('Only http and https URLs can be fetched')
      if (url.username || url.password) throw new FetchError('URLs with a user name or password are not accepted')
      const address = await checkedAddress(url.hostname, lookup, allowed)
      const res = await get(url, address, signal)
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume()
        if (hop >= MAX_REDIRECTS) throw new FetchError('Too many redirects')
        url = new URL(res.headers.location, url)
        continue
      }
      if (status !== 200) {
        res.resume()
        throw new FetchError(`The server answered ${status}${status === 404 || status === 403 ? ' (is the file public?)' : ''}`)
      }
      if (Number(res.headers['content-length'] ?? 0) > MAX_BYTES) throw new FetchError('That file is over 20 MB')
      const chunks = []
      let size = 0
      for await (const chunk of res) {
        size += chunk.length
        if (size > MAX_BYTES) {
          res.destroy()
          throw new FetchError('That file is over 20 MB')
        }
        chunks.push(chunk)
      }
      const source = Buffer.concat(chunks).toString('utf8')
      const last = url.pathname.split('/').pop() || url.hostname
      let filename = last
      try {
        filename = decodeURIComponent(last)
      } catch {
        /* keep the raw segment */
      }
      filename = filename.slice(0, 200)
      return { source, filename, url: url.toString() }
    }
  } catch (e) {
    if (e instanceof FetchError) throw e
    if (signal.aborted) throw new FetchError('The server took too long to answer')
    throw new FetchError(`Could not fetch the URL: ${e instanceof Error ? e.message : String(e)}`)
  }
}

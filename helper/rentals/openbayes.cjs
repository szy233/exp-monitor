// exp-monitor: OpenBayes for rentals.sh.
//
// Run as a program, it turns the openbayes-user skill's answer (the Jupyter
// workspaces running now) into the pane's rental lines, one per workspace:
//   ob-<project> root@<host> <port> [proxy=<host:port>] provider=openbayes since=<epoch> gpu=<name>
//
// Preloaded (node --require), it sends Node's fetch through the proxy named in
// HTTPS_PROXY, which the fetch built into Node 20 ignores: that is how a hub
// that reaches the internet only through a proxy talks to the API.
'use strict'

const http = require('http')
const https = require('https')
const tls = require('tls')

const proxyUrl = () => {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || ''
  return raw ? new URL(raw.includes('://') ? raw : `http://${raw}`) : undefined
}

function sendFetchThroughProxy() {
  const proxy = proxyUrl()
  if (!proxy || typeof globalThis.fetch !== 'function') return
  const skip = (process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map(one => one.trim().replace(/^\./, ''))
    .filter(Boolean)
  const isSkipped = host => skip.some(one => host === one || host.endsWith(`.${one}`))

  // An HTTPS connection opened inside a CONNECT tunnel through the proxy.
  class Tunnel extends https.Agent {
    createConnection(opts, done) {
      const target = `${opts.host}:${opts.port || 443}`
      const req = http.request({ host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: target, headers: { host: target } })
      req.once('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy()
          done(new Error(`proxy answered ${res.statusCode}`))
          return
        }
        done(null, tls.connect({ socket, servername: opts.servername || opts.host }))
      })
      req.once('error', done)
      req.end()
    }
  }
  const agent = new Tunnel({ keepAlive: false })
  const direct = globalThis.fetch

  globalThis.fetch = (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url)
    if (url.protocol !== 'https:' || isSkipped(url.hostname)) return direct(input, init)
    const headers = Object.fromEntries(new Headers(init.headers || (typeof input === 'object' && 'headers' in input ? input.headers : undefined)))
    // Bytes as sent: this fetch does not unpack compressed answers.
    headers['accept-encoding'] = 'identity'
    return new Promise((resolve, reject) => {
      const req = https.request(url, { method: init.method || 'GET', headers, agent }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('error', reject)
        res.on('end', () => {
          const out = new Headers()
          for (const [key, value] of Object.entries(res.headers)) for (const one of [].concat(value)) out.append(key, String(one))
          const isEmpty = res.statusCode === 204 || res.statusCode === 304
          resolve(new Response(isEmpty ? null : Buffer.concat(chunks), { status: res.statusCode, statusText: res.statusMessage, headers: out }))
        })
      })
      req.on('error', reject)
      const signal = init.signal
      if (signal?.aborted) req.destroy(new Error('aborted'))
      else signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true })
      const body = init.body
      if (body !== undefined && body !== null) req.write(typeof body === 'string' || body instanceof Uint8Array ? body : String(body))
      req.end()
    })
  }
}

function printRentals(text) {
  let answer
  try {
    answer = JSON.parse(text)
  } catch {
    process.stderr.write(`OpenBayes 没有给出可读的答复：${text.trim().slice(0, 120) || '空'}\n`)
    process.exit(1)
  }
  const jobs = answer?.me?.jobs?.data ?? answer?.data?.me?.jobs?.data
  if (!Array.isArray(jobs)) {
    const why = answer?.errors?.[0]?.message ?? answer?.error ?? JSON.stringify(answer).slice(0, 120)
    process.stderr.write(`OpenBayes：${String(why).slice(0, 160)}\n`)
    process.exit(1)
  }
  const proxy = proxyUrl()
  const used = new Set()
  for (const job of jobs) {
    const ssh = (job.links || []).find(link => link.name === 'ssh')?.value || ''
    // `ssh root@ssh.openbayes.com -p40022`, or the URL form.
    const found = /([\w.-]+@[\w.-]+)\s+-p\s*(\d+)/.exec(ssh) || /ssh:\/\/([\w.-]+@[\w.-]+):(\d+)/.exec(ssh)
    if (!found) continue
    const slug =
      String(job.project?.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 7)
        .replace(/-+$/, '') || String(job.id).toLowerCase().slice(0, 6)
    let alias = `ob-${slug}`
    for (let n = 2; used.has(alias); n++) alias = `ob-${slug}${n}`
    used.add(alias)
    const since = job.startedAt ? Math.floor(Date.parse(job.startedAt) / 1000) : NaN
    const gpu = String(job.resource?.verboseName || job.resource?.name || '')
      .replace(/^NVIDIA\s+(GeForce\s+)?/i, '')
      .replace(/\s+/g, '_')
      .replace(/[^\w.-]/g, '')
    const parts = [
      alias,
      found[1],
      found[2],
      proxy ? `proxy=${proxy.hostname}:${proxy.port || 80}` : '',
      'provider=openbayes',
      Number.isFinite(since) ? `since=${since}` : '',
      gpu ? `gpu=${gpu}` : '',
    ]
    process.stdout.write(`${parts.filter(Boolean).join(' ')}\n`)
  }
}

if (require.main === module) {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => (text += chunk))
  process.stdin.on('end', () => printRentals(text))
} else {
  sendFetchThroughProxy()
}

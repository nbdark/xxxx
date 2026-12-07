const express = require('express')
const crypto = require('crypto')
const path = require('path')
const config = require('./lib/config')
const wa = require('./lib/bot')

const PORT = Number(process.env.PORT) || 3000
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123'
if (ADMIN_PASS === 'admin123') console.warn('[!] Using default admin password. Set ADMIN_PASS env var!')

const app = express()
app.set('trust proxy', true)
app.use(express.json())
app.use(express.static(path.join(__dirname, 'public')))
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')))

/* ---------- helpers ---------- */
const tokens = new Set()
const cookie = (req, name) => {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|; )${name}=([^;]*)`))
  return m ? decodeURIComponent(m[1]) : null
}
const safeEq = (a, b) => {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b))
  return A.length === B.length && crypto.timingSafeEqual(A, B)
}
const auth = (req, res, next) => (tokens.has(cookie(req, 'tok')) ? next() : res.status(401).json({ error: 'Unauthorized' }))
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => res.status(400).json({ error: e.message || String(e) }))

// tiny in-memory rate limiter: max `n` hits per `ms` per IP
const hits = new Map()
const limit = (n, ms) => (req, res, next) => {
  const k = req.ip + req.path, now = Date.now()
  const arr = (hits.get(k) || []).filter((t) => now - t < ms)
  if (arr.length >= n) return res.status(429).json({ error: 'Too many attempts. Try again later.' })
  arr.push(now); hits.set(k, arr); next()
}
setInterval(() => hits.clear(), 60 * 60 * 1000)

/* ---------- PUBLIC: pairing site (/) ---------- */
app.post('/api/public/pair', limit(5, 10 * 60 * 1000), wrap(async (req, res) => res.json({ code: await wa.pair(req.body?.number) })))
app.get('/api/public/status', limit(120, 10 * 60 * 1000), (req, res) => res.json({ state: wa.status(req.query.number).state }))

/* ---------- ADMIN (/admin) ---------- */
app.post('/api/login', limit(10, 10 * 60 * 1000), (req, res) => {
  if (!safeEq(req.body?.password || '', ADMIN_PASS)) return res.status(401).json({ error: 'Wrong password' })
  const t = crypto.randomBytes(24).toString('hex')
  tokens.add(t)
  res.setHeader('Set-Cookie', `tok=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`)
  res.json({ ok: true })
})
app.post('/api/logout', (req, res) => {
  tokens.delete(cookie(req, 'tok'))
  res.setHeader('Set-Cookie', 'tok=; Max-Age=0; Path=/')
  res.json({ ok: true })
})
app.get('/api/me', auth, (req, res) => res.json({ ok: true }))

// sessions (paired users)
app.get('/api/sessions', auth, (req, res) => res.json(wa.list()))
app.patch('/api/sessions/:number', auth, wrap(async (req, res) => {
  if (typeof req.body?.online === 'boolean') wa.setOnline(req.params.number, req.body.online)
  res.json({ ok: true })
}))
app.delete('/api/sessions/:number', auth, wrap(async (req, res) => {
  await wa.destroy(req.params.number, { logout: true })
  res.json({ ok: true })
}))

// channels
const parseList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((x) => x.trim()).filter(Boolean)

app.get('/api/channels', auth, (req, res) => res.json(config.get().channels))
app.post('/api/channels', auth, wrap(async (req, res) => res.json(await wa.addChannel(req.body?.link, parseList(req.body?.emojis)))))
app.patch('/api/channels/:jid', auth, wrap(async (req, res) => {
  const ch = config.get().channels.find((c) => c.jid === req.params.jid)
  if (!ch) throw new Error('Not found')
  if (typeof req.body.enabled === 'boolean') ch.enabled = req.body.enabled
  if (req.body.emojis !== undefined) ch.emojis = parseList(req.body.emojis)
  config.save()
  res.json(ch)
}))
app.delete('/api/channels/:jid', auth, wrap(async (req, res) => {
  const cfg = config.get()
  cfg.channels = cfg.channels.filter((c) => c.jid !== req.params.jid)
  config.save()
  res.json({ ok: true })
}))

// settings
app.get('/api/settings', auth, (req, res) => {
  const { prefix, owners, autoReact, emojis, stickpack, stickauth } = config.get()
  res.json({ prefix, owners, autoReact, emojis, stickpack, stickauth })
})
app.post('/api/settings', auth, wrap(async (req, res) => {
  const cfg = config.get(), b = req.body || {}
  if (typeof b.prefix === 'string' && b.prefix.trim()) cfg.prefix = b.prefix.trim()[0]
  if (b.owners !== undefined) cfg.owners = parseList(b.owners).map((x) => x.replace(/\D/g, '')).filter(Boolean)
  if (typeof b.autoReact === 'boolean') cfg.autoReact = b.autoReact
  if (b.emojis !== undefined) { const e = parseList(b.emojis); if (e.length) cfg.emojis = e }
  if (typeof b.stickpack === 'string') cfg.stickpack = b.stickpack
  if (typeof b.stickauth === 'string') cfg.stickauth = b.stickauth
  config.save()
  res.json({ ok: true })
}))

app.listen(PORT, () => {
  console.log(`[web] pair site  : http://localhost:${PORT}/`)
  console.log(`[web] admin panel: http://localhost:${PORT}/admin`)
  wa.boot().catch((e) => console.error('[boot]', e))
})

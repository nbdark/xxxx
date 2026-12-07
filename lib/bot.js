const fs = require('fs')
const path = require('path')
const pino = require('pino')
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent
} = require('@whiskeysockets/baileys')
const config = require('./config')
const { extractViewOnce, sendViewOnce, sleep } = require('./util')

const logger = pino({ level: 'silent' })
const ROOT = path.join(__dirname, '..', 'sessions')
const POLL_MS = 40 * 1000
const PRESENCE_MS = 25 * 1000
const PAIR_TTL = 3 * 60 * 1000
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS) || 50

const sessions = new Map() // number -> session
const commands = new Map()
let version

/* ---------------- plugins ---------------- */

function loadPlugins() {
  const dir = path.join(__dirname, '..', 'plugins')
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    try {
      for (const p of [].concat(require(path.join(dir, f)))) {
        for (const c of [].concat(p.command || [])) commands.set(c, p)
      }
      console.log('[plugin]', f)
    } catch (e) {
      console.error('[plugin] failed to load', f, e.message)
    }
  }
}

/* ---------------- helpers ---------------- */

const num = (jid = '') => jid.split('@')[0].split(':')[0]
const dirOf = (n) => path.join(ROOT, n)

// per-session settings: { online: false, autovv: null }
function sessCfg(n) {
  const c = config.get()
  c.sessions ||= {}
  return (c.sessions[n] ||= { online: false, autovv: null })
}

function getText(msg) {
  const m = normalizeMessageContent(msg.message) || {}
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || ''
}

function isOwner(s, sender, fromMe) {
  if (fromMe) return true
  const n = num(sender)
  return n === s.number || config.get().owners.includes(n)
}

function pickEmoji(ch) {
  const pool = ch.emojis?.length ? ch.emojis : config.get().emojis
  return pool[Math.floor(Math.random() * pool.length)]
}

/* ---------------- channel auto-react (per session) ---------------- */

async function reactPost(s, ch, serverId) {
  const cfg = config.get()
  if (!cfg.autoReact || ch.enabled === false || s.state !== 'open') return
  const id = `${ch.jid}:${serverId}`
  if (s.reacted.has(id)) return
  s.reacted.add(id)
  if (s.reacted.size > 3000) s.reacted.delete(s.reacted.values().next().value)

  const emoji = pickEmoji(ch)
  try {
    await s.sock.newsletterReactMessage(ch.jid, String(serverId), emoji)
    console.log(`[react ${s.number}] ${ch.name || ch.jid} #${serverId} ${emoji}`)
  } catch {
    try {
      await s.sock.newsletterFollow(ch.jid) // not following -> follow, retry once
      await sleep(1500)
      await s.sock.newsletterReactMessage(ch.jid, String(serverId), emoji)
    } catch (e) {
      s.reacted.delete(id)
      console.warn(`[react ${s.number}] failed ${ch.jid} #${serverId}:`, e?.message || e)
    }
  }
}

async function fetchLatestIds(s, jid) {
  let res
  try { res = await s.sock.newsletterFetchMessages('jid', jid, 5) }       // baileys 6.7.x
  catch { res = await s.sock.newsletterFetchMessages(jid, 5) }            // newer signature
  const list = Array.isArray(res) ? res : res?.messages || res?.content || []
  return list
    .map((m) => m?.server_id || m?.serverId || m?.id || m?.key?.server_id)
    .filter(Boolean).map(String).filter((x) => /^\d+$/.test(x))
}

async function pollChannels(s) {
  if (s.state !== 'open') return
  for (const ch of config.get().channels) {
    if (ch.enabled === false) continue
    try {
      const ids = (await fetchLatestIds(s, ch.jid)).sort((a, b) => Number(a) - Number(b))
      if (!ids.length) continue
      const prev = s.lastSeen.get(ch.jid)
      if (prev === undefined) { s.lastSeen.set(ch.jid, Number(ids[ids.length - 1])); continue } // baseline
      for (const id of ids) if (Number(id) > prev) await reactPost(s, ch, id)
      s.lastSeen.set(ch.jid, Math.max(prev, Number(ids[ids.length - 1])))
    } catch (e) {
      console.warn(`[poll ${s.number}]`, ch.jid, e?.message || e)
    }
  }
}

async function subscribeChannel(s, ch) {
  try { await s.sock.newsletterFollow(ch.jid) } catch {}
  try { await s.sock.subscribeNewsletterUpdates(ch.jid) } catch {}
}

async function onOpen(s) {
  for (const ch of config.get().channels) await subscribeChannel(s, ch)
  clearInterval(s.pollTimer)
  s.pollTimer = setInterval(() => pollChannels(s).catch(() => {}), POLL_MS)
  setTimeout(() => pollChannels(s).catch(() => {}), 5000 + Math.random() * 5000)
  applyPresence(s)
}

/* ---------------- online presence ---------------- */

function applyPresence(s) {
  if (s.state !== 'open') return
  const on = sessCfg(s.number).online
  s.sock.sendPresenceUpdate(on ? 'available' : 'unavailable').catch(() => {})
}
setInterval(() => sessions.forEach(applyPresence), PRESENCE_MS)

/* ---------------- incoming ---------------- */

async function handle(s, msg) {
  const sock = s.sock
  const key = msg.key
  if (!key?.remoteJid) return
  const from = key.remoteJid

  if (from.endsWith('@newsletter')) {
    const ch = config.get().channels.find((c) => c.jid === from)
    const sid = key.server_id || key.serverId || msg.newsletter_server_id
    if (ch && sid) await reactPost(s, ch, sid)
    return
  }

  if (!msg.message || from === 'status@broadcast') return
  if (key.id && s.seen.has(key.id)) return
  if (key.id) {
    s.seen.add(key.id)
    if (s.seen.size > 3000) s.seen.delete(s.seen.values().next().value)
  }

  const sender = key.participant || from
  const sc = sessCfg(s.number)

  // Auto view-once (per user, forwards only to that user's chosen chat)
  if (sc.autovv && !key.fromMe) {
    const vo = extractViewOnce(msg.message) || extractViewOnce(normalizeMessageContent(msg.message))
    if (vo) {
      const info = `*Auto view once*\nFrom: @${num(sender)}\nChat: ${from.endsWith('@g.us') ? 'group ' : ''}${num(from)}`
      try {
        if (vo.kind === 'audio') await sock.sendMessage(sc.autovv, { text: info, mentions: [sender] })
        await sendViewOnce(sock, sc.autovv, vo, vo.kind === 'audio' ? '' : info)
      } catch (e) {
        console.warn(`[autovv ${s.number}]`, e?.message || e)
      }
    }
  }

  // Commands
  const body = getText(msg).trim()
  const prefix = config.get().prefix
  if (!body.startsWith(prefix)) return
  const [cmdRaw, ...rest] = body.slice(prefix.length).split(/\s+/)
  const command = cmdRaw.toLowerCase()
  const plugin = commands.get(command)
  if (!plugin) return

  const owner = isOwner(s, sender, key.fromMe)
  if (plugin.owner && !owner) return

  const ctx = {
    sock, msg, from, sender, prefix, command, owner,
    text: rest.join(' '),
    args: rest,
    config,
    bot: s,
    sess: sc,
    saveSess: () => config.save(),
    reply: (t) => sock.sendMessage(from, { text: t }, { quoted: msg }),
    react: (e) => sock.sendMessage(from, { react: { text: e, key } }).catch(() => {})
  }
  try {
    await plugin.run(ctx)
  } catch (e) {
    console.error(`[cmd ${command}]`, e)
    ctx.react('❌')
    ctx.reply('Error: ' + (e?.message || e))
  }
}

/* ---------------- session lifecycle ---------------- */

async function start(number) {
  let s = sessions.get(number)
  if (!s) {
    s = { number, sock: null, state: 'closed', pairingCode: null, connecting: false, destroyed: false,
          seen: new Set(), reacted: new Set(), lastSeen: new Map(), pollTimer: null, pairTimer: null }
    sessions.set(number, s)
  }
  if (s.connecting || s.destroyed) return s
  s.connecting = true
  try {
    fs.mkdirSync(dirOf(number), { recursive: true })
    const { state, saveCreds } = await useMultiFileAuthState(dirOf(number))
    if (!version) { try { version = (await fetchLatestBaileysVersion()).version } catch {} }

    const sock = makeWASocket({
      version, logger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,   // don't show "online" just because the bot connected
      syncFullHistory: false
    })
    s.sock = sock
    s.state = 'connecting'
    for (const p of new Set(commands.values())) { try { p.init && p.init(sock, number) } catch (e) { console.warn('[plugin init]', e.message) } }

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
      if (s.destroyed || s.sock !== sock) return
      if (connection === 'open') {
        s.state = 'open'
        s.pairingCode = null
        clearTimeout(s.pairTimer)
        sessCfg(s.number); config.save()
        console.log('[wa] connected', s.number)
        onOpen(s).catch((e) => console.warn('[onOpen]', e.message))
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode
        s.state = 'closed'
        clearInterval(s.pollTimer)
        const registered = !!sock.authState?.creds?.registered
        console.log('[wa] closed', s.number, code)
        if (code === DisconnectReason.loggedOut) return destroy(number)
        if (!registered && code !== DisconnectReason.restartRequired) return destroy(number) // never paired
        setTimeout(() => start(number).catch(console.error), 3000)
      }
    })

    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages) handle(s, m).catch((e) => console.error('[handle]', e))
    })
  } finally {
    s.connecting = false
  }
  return s
}

async function destroy(number, { logout = false, keepConfig = false } = {}) {
  const s = sessions.get(number)
  if (s) {
    s.destroyed = true
    clearInterval(s.pollTimer)
    clearTimeout(s.pairTimer)
    if (logout) { try { await s.sock?.logout() } catch {} }
    try { s.sock?.ws?.close() } catch {}
    sessions.delete(number)
  }
  fs.rmSync(dirOf(number), { recursive: true, force: true })
  if (!keepConfig) {
    const c = config.get()
    if (c.sessions?.[number]) { delete c.sessions[number]; config.save() }
  }
}

// Public pairing: any user can link their own number.
async function pair(number) {
  number = String(number || '').replace(/\D/g, '')
  if (number.length < 7 || number.length > 15) throw new Error('Invalid number. Use country code, e.g. 94771234567')

  const existing = sessions.get(number)
  if (existing?.state === 'open') throw new Error('This number is already connected.')
  if (!existing && sessions.size >= MAX_SESSIONS) throw new Error('Server is full. Try again later.')
  if (existing) await destroy(number, { keepConfig: true })

  const s = await start(number)
  await sleep(2500)
  if (s.sock.authState?.creds?.registered) throw new Error('This number is already registered. Unlink the device first.')
  const code = await s.sock.requestPairingCode(number)
  s.pairingCode = code
  // abandon if never completed
  s.pairTimer = setTimeout(() => {
    if (s.state !== 'open' && !s.sock?.authState?.creds?.registered) destroy(number)
  }, PAIR_TTL)
  return code
}

function status(number) {
  const s = sessions.get(String(number || '').replace(/\D/g, ''))
  return s ? { state: s.state, pairingCode: s.pairingCode } : { state: 'none', pairingCode: null }
}

function list() {
  return [...sessions.values()].map((s) => ({ number: s.number, state: s.state, online: sessCfg(s.number).online }))
}

function setOnline(number, on) {
  const s = sessions.get(number)
  if (!s) throw new Error('Session not found')
  sessCfg(number).online = !!on
  config.save()
  applyPresence(s)
}

/* ---------------- channels (admin) ---------------- */

function anyOpen() {
  return [...sessions.values()].find((s) => s.state === 'open')
}

async function resolveChannel(input) {
  input = String(input || '').trim()
  if (!input) throw new Error('Empty input')
  const s = anyOpen()
  if (/@newsletter$/.test(input)) {
    let name = input
    try { if (s) name = (await s.sock.newsletterMetadata('jid', input))?.name || input } catch {}
    return { jid: input, name }
  }
  const m = input.match(/whatsapp\.com\/channel\/([\w-]+)/i)
  const code = m ? m[1] : /^[\w-]{10,}$/.test(input) ? input : null
  if (!code) throw new Error('Send a channel link (https://whatsapp.com/channel/...) or a JID ending with @newsletter')
  if (!s) throw new Error('No connected bot yet. Pair at least one number first.')
  const meta = await s.sock.newsletterMetadata('invite', code)
  if (!meta?.id) throw new Error('Channel not found')
  return { jid: meta.id, name: meta.name || meta.id }
}

async function addChannel(input, emojis = []) {
  const { jid, name } = await resolveChannel(input)
  const cfg = config.get()
  if (cfg.channels.some((c) => c.jid === jid)) throw new Error('Channel already added')
  const ch = { jid, name, enabled: true, emojis }
  cfg.channels.push(ch)
  config.save()
  for (const s of sessions.values()) if (s.state === 'open') subscribeChannel(s, ch)
  return ch
}

/* ---------------- boot ---------------- */

async function boot() {
  loadPlugins()
  fs.mkdirSync(ROOT, { recursive: true })
  for (const n of fs.readdirSync(ROOT)) {
    const credsFile = path.join(ROOT, n, 'creds.json')
    let registered = false
    try { registered = JSON.parse(fs.readFileSync(credsFile, 'utf8')).registered } catch {}
    if (!/^\d+$/.test(n) || !registered) { fs.rmSync(path.join(ROOT, n), { recursive: true, force: true }); continue }
    await start(n).catch((e) => console.error('[boot]', n, e.message))
    await sleep(1500)
  }
}

module.exports = { boot, pair, status, list, setOnline, destroy, addChannel }

const fs = require('fs')
const path = require('path')

const FILE = path.join(__dirname, '..', 'data', 'config.json')

const DEFAULTS = {
  prefix: '.',
  owners: [],                       // owner numbers, e.g. ["94771234567"]. Paired number is always owner.
  autoReact: true,                  // master switch for channel auto-react
  emojis: ['❤️', '👍', '🙏', '😮'], // default reaction pool
  channels: [],                     // { jid, name, enabled, emojis: [] }
  sessions: {},                     // per paired number: { online, autovv }
  stickpack: 'WA Bot',
  stickauth: 'Audio Sticker'
}

let cfg = { ...DEFAULTS }

function load() {
  try {
    cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }
  } catch {
    cfg = { ...DEFAULTS }
  }
  global.stickpack = cfg.stickpack
  global.stickauth = cfg.stickauth
  return cfg
}

function save() {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2))
  global.stickpack = cfg.stickpack
  global.stickauth = cfg.stickauth
}

load()

module.exports = { get: () => cfg, save, load }

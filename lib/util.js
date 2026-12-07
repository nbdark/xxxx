const { downloadContentFromMessage } = require('@whiskeysockets/baileys')

const TYPES = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' }

// Returns { type, kind, content } if the message is a view-once media, else null.
function extractViewOnce(message) {
  if (!message) return null
  const wrapped =
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2Extension?.message
  const inner = wrapped || message
  for (const [type, kind] of Object.entries(TYPES)) {
    const c = inner[type]
    if (c && (wrapped || c.viewOnce)) return { type, kind, content: c }
  }
  return null
}

async function downloadVO(vo) {
  const stream = await downloadContentFromMessage(vo.content, vo.kind)
  const chunks = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

// Re-sends a view-once media as normal media.
async function sendViewOnce(sock, to, vo, caption = '', quoted) {
  const buf = await downloadVO(vo)
  const cap = [vo.content.caption, caption].filter(Boolean).join('\n\n') || undefined
  const opts = quoted ? { quoted } : {}
  if (vo.kind === 'image') return sock.sendMessage(to, { image: buf, caption: cap }, opts)
  if (vo.kind === 'video') return sock.sendMessage(to, { video: buf, caption: cap }, opts)
  return sock.sendMessage(to, { audio: buf, mimetype: vo.content.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(vo.content.ptt) }, opts)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

module.exports = { extractViewOnce, downloadVO, sendViewOnce, sleep }

const axios = require('axios')

const API = process.env.MOVIE_API || 'https://shadow-movie-x-sinhalasub-api.lakshandamayantha592.workers.dev'
const TTL = 10 * 60 * 1000
const state = (globalThis.__movieState ||= new Map()) // `${from}:${sender}` -> { results, qualities, at }

const http = (path, params) => axios.get(API + path, { params, timeout: 30000 }).then((r) => r.data)

function normQualities(dl) {
  const raw = dl?.qualities || dl?.server1 || dl?.downloads || []
  const list = Array.isArray(raw) ? raw : Object.values(raw)
  return list
    .map((q) => ({
      label: q.quality || q.name || q.label || q.title || 'Unknown',
      size: q.size || q.filesize || '',
      url: q.url || q.link || q.download || q.href || ''
    }))
    .filter((q) => q.url)
}

module.exports = [
  {
    name: 'movie',
    command: ['movie', 'film', 'sinhalasub'],
    desc: 'Search movies (Sinhala sub)',
    async run({ sock, msg, from, sender, text, prefix, reply, react }) {
      const key = `${from}:${sender}`
      const arg = text.trim()
      if (!arg) return reply(`Usage:\n${prefix}movie <name>\n${prefix}movie <number> (after searching)`)

      const st = state.get(key)
      const fresh = st && Date.now() - st.at < TTL

      // .movie <number> -> info + qualities
      if (/^\d{1,2}$/.test(arg) && fresh) {
        const item = st.results[Number(arg) - 1]
        if (!item) return reply('Invalid number.')
        react('⏳')
        const [info, dl] = await Promise.all([
          http('/info', { url: item.url }).catch(() => ({})),
          http('/dl', { url: item.url })
        ])
        const qualities = normQualities(dl)
        state.set(key, { ...st, qualities, title: info.title || item.title, at: Date.now() })

        const lines = qualities.map((q, i) => `${i + 1}. ${q.label}${q.size ? ' — ' + q.size : ''}`)
        const caption =
          `🎬 *${info.title || item.title}*\n` +
          (info.imdb ? `⭐ IMDb: ${typeof info.imdb === 'object' ? info.imdb.rating || JSON.stringify(info.imdb) : info.imdb}\n` : '') +
          `\n${lines.length ? '*Qualities:*\n' + lines.join('\n') + `\n\nReply: *${prefix}mdl <number>*` : 'No download links found.'}`
        const poster = info.poster || info.image || info.thumbnail || item.image || item.thumbnail || item.poster
        if (poster) {
          try { return await sock.sendMessage(from, { image: { url: poster }, caption }, { quoted: msg }) } catch {}
        }
        return reply(caption)
      }

      // .movie <name> -> search
      react('🔎')
      const s = await http('/search', { q: arg })
      const results = (s.items || []).slice(0, 10)
      if (!results.length) return reply('No results found 😕')
      state.set(key, { results, at: Date.now() })
      const lines = results.map((r, i) => `${i + 1}. ${r.title}`)
      return reply(`*🎬 Results for:* ${arg}\n\n${lines.join('\n')}\n\nReply: *${prefix}movie <number>*`)
    }
  },
  {
    name: 'mdl',
    command: ['mdl'],
    desc: 'Download a movie quality',
    async run({ sock, msg, from, sender, text, prefix, reply, react }) {
      const st = state.get(`${from}:${sender}`)
      if (!st?.qualities?.length || Date.now() - st.at > TTL) return reply(`Search first: ${prefix}movie <name>`)
      const q = st.qualities[Number(text.trim()) - 1]
      if (!q) return reply('Invalid quality number.')

      react('⬇️')
      const fileName = `${st.title} [${q.label}].mp4`.replace(/[\\/:*?"<>|]/g, '')
      try {
        await sock.sendMessage(from, { document: { url: q.url }, mimetype: 'video/mp4', fileName, caption: `🎬 ${st.title}\n📀 ${q.label}` }, { quoted: msg })
        react('✅')
      } catch (e) {
        // direct send failed (page links / too large) -> give the link
        react('⚠️')
        reply(`Could not send the file directly.\n\n🎬 ${st.title}\n📀 ${q.label}\n🔗 ${q.url}`)
      }
    }
  }
]

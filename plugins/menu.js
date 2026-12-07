module.exports = {
  name: 'menu',
  command: ['menu', 'help', 'ping'],
  desc: 'Show commands',
  async run({ reply, prefix, command, config }) {
    if (command === 'ping') return reply('Pong 🏓')
    const p = prefix
    const cfg = config.get()
    return reply(
      `*🤖 BOT MENU*\n\n` +
      `🎬 *Movie*\n• ${p}movie <name> — search\n• ${p}movie <number> — movie info + qualities\n• ${p}mdl <number> — download that quality\n\n` +
      `🔊 *Audio sticker*\n• ${p}saudio — send/reply a video\n\n` +
      `🎭 *Sticker react* (owner)\n• ${p}rstc add / set / list / del / reset — manage list (reply a sticker)\n• ${p}rstc 5 — reply a message, send 5 sticker reacts\n• ${p}rstc auto on|random|off\n• ${p}unrstc — remove reacts (reply) / ${p}unrstc all\n\n` +
      `👁️ *View once* (owner)\n• ${p}vv — reply to a view-once\n• ${p}vv <jid> — send it to another chat\n• ${p}autovv here | <number/jid> | off\n\n` +
      `📣 Channel auto-react: ${cfg.autoReact ? 'ON ✅' : 'OFF ❌'} (${cfg.channels.length} channels) — manage in the admin panel`
    )
  }
}

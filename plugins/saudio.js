const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

let baileys;
try {
  baileys = require('baileys');
} catch {
  baileys = require('@whiskeysockets/baileys');
}

const { proto, prepareWAMessageMedia, downloadMediaMessage, normalizeMessageContent } = baileys;

const MAX_STICKER_BYTES = 500000;
const SOUND_SECONDS = 5;

let ffmpegPath = null;
let ffprobePath = null;
let protoPatched = false;

function resolveBinary(name, envKey) {
  if (process.env[envKey]) return process.env[envKey];

  const candidates = [
    `/data/data/com.termux/files/usr/bin/${name}`,
    `/usr/bin/${name}`,
    `/usr/local/bin/${name}`
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }

  return name;
}

function getFfmpeg() {
  if (!ffmpegPath) ffmpegPath = resolveBinary('ffmpeg', 'FFMPEG_PATH');
  return ffmpegPath;
}

function getFfprobe() {
  if (!ffprobePath) ffprobePath = resolveBinary('ffprobe', 'FFPROBE_PATH');
  return ffprobePath;
}

function run(bin, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let stderr = '';
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });

    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      finish(new Error('Proses media terlalu lama.'));
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });

    child.on('error', (err) => {
      finish(
        err.code === 'ENOENT'
          ? new Error(`Binary ${path.basename(bin)} tidak ditemukan.`)
          : err
      );
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish();
        return;
      }

      const detail = stderr.trim().split('\n').slice(-3).join(' | ');
      finish(new Error(detail || `Proses media gagal (kode ${code}).`));
    });
  });
}

function probe(file, args) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(getFfprobe(), ['-v', 'error', ...args, file], {
      stdio: ['ignore', 'pipe', 'ignore']
    });

    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      resolve(code === 0 ? output.trim() : null);
    });
  });
}

async function hasAudio(file) {
  const result = await probe(file, [
    '-select_streams',
    'a:0',
    '-show_entries',
    'stream=codec_type',
    '-of',
    'default=nw=1:nk=1'
  ]);

  if (result === null) return null;
  return result.split('\n').map((line) => line.trim()).includes('audio');
}

async function audioDuration(file) {
  const result = await probe(file, [
    '-show_entries',
    'format=duration',
    '-of',
    'default=nw=1:nk=1'
  ]);

  const duration = Number.parseFloat(result || '');
  return Number.isFinite(duration) && duration > 0 ? duration : SOUND_SECONDS;
}

function stickerArgs(input, output, quality, fps) {
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    input,
    '-t',
    String(SOUND_SECONDS),
    '-an',
    '-vf',
    `scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps}`,
    '-c:v',
    'libwebp_anim',
    '-lossless',
    '0',
    '-quality',
    String(quality),
    '-loop',
    '0',
    '-f',
    'webp',
    output
  ];
}

function audioArgs(input, output) {
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    input,
    '-t',
    String(SOUND_SECONDS),
    '-vn',
    '-map',
    '0:a:0',
    '-ac',
    '1',
    '-ar',
    '48000',
    '-c:a',
    'libopus',
    '-b:a',
    '64k',
    '-application',
    'voip',
    '-f',
    'ogg',
    output
  ];
}

async function convertSticker(input, output) {
  const attempts = [
    [68, 12],
    [55, 12],
    [45, 10],
    [35, 10],
    [25, 8],
    [15, 8]
  ];

  let lastSize = 0;

  for (const [quality, fps] of attempts) {
    await run(getFfmpeg(), stickerArgs(input, output, quality, fps));
    lastSize = fs.statSync(output).size;
    if (lastSize <= MAX_STICKER_BYTES) return fs.readFileSync(output);
  }

  throw new Error(
    `Stiker masih ${Math.ceil(lastSize / 1024)} KB (maks 500 KB). Coba video yang lebih pendek atau sederhana.`
  );
}

async function convertAudio(input, output) {
  await run(getFfmpeg(), audioArgs(input, output));
  return fs.readFileSync(output);
}

function ensureStickerAudioPatch() {
  if (protoPatched) return;

  const StickerMessage = proto?.Message?.StickerMessage;
  const AudioMessage = proto?.Message?.AudioMessage;
  const Message = proto?.Message;

  if (!StickerMessage || !AudioMessage) {
    throw new Error('Protokol Baileys tidak mendukung stiker audio.');
  }

  const nativeStickerEncode = String(StickerMessage.encode);
  const nativeAudio = nativeStickerEncode.includes('audioMessage');
  const nativePremium = nativeStickerEncode.includes('premium');
  const nativeEmojis = nativeStickerEncode.includes('emojis');
  const stickerPatched =
    StickerMessage.__stickerAudioPatched || StickerMessage.__svoicePatched;

  if ((!nativeAudio || !nativePremium || !nativeEmojis) && !stickerPatched) {
    const originalFromObject = StickerMessage.fromObject;
    StickerMessage.fromObject = function (data) {
      const message = originalFromObject.call(this, data);
      if (data) {
        if (data.audioMessage != null) {
          message.audioMessage =
            data.audioMessage instanceof AudioMessage
              ? data.audioMessage
              : AudioMessage.fromObject(data.audioMessage);
        }
        if (data.premium != null) {
          message.premium = data.premium | 0;
        }
        if (data.emojis != null) {
          message.emojis = String(data.emojis);
        }
      }
      return message;
    };

    const originalEncode = StickerMessage.encode;
    StickerMessage.encode = function (message, writer) {
      const output = originalEncode.call(this, message, writer);
      if (!message) return output;

      if (
        !nativePremium &&
        message.premium != null &&
        Object.prototype.hasOwnProperty.call(message, 'premium')
      ) {
        output.uint32(192).int32(message.premium);
      }

      if (
        !nativeEmojis &&
        message.emojis != null &&
        Object.prototype.hasOwnProperty.call(message, 'emojis')
      ) {
        output.uint32(202).string(message.emojis);
      }

      if (
        !nativeAudio &&
        message.audioMessage != null &&
        Object.prototype.hasOwnProperty.call(message, 'audioMessage')
      ) {
        AudioMessage.encode(message.audioMessage, output.uint32(210).fork()).ldelim();
      }

      return output;
    };

    StickerMessage.__stickerAudioPatched = true;
    StickerMessage.__svoicePatched = true;
  }

  const messageHasNativeWrapper =
    !!Message &&
    ('audioStickerMessage' in Message.prototype ||
      String(Message.encode).includes('audioStickerMessage'));
  const messagePatched =
    Message?.__stickerAudioPatched || Message?.__svoicePatched;

  if (Message?.FutureProofMessage && !messageHasNativeWrapper && !messagePatched) {
    const innerMessages = new WeakSet();
    const originalEncode = Message.encode;

    Message.encode = function (message, writer) {
      if (!message || innerMessages.has(message)) {
        return originalEncode.call(this, message, writer);
      }

      const sticker = message.stickerMessage;
      const hasAudio =
        sticker &&
        sticker.audioMessage != null &&
        Object.prototype.hasOwnProperty.call(sticker, 'audioMessage');

      if (!hasAudio) {
        return originalEncode.call(this, message, writer);
      }

      if (sticker.premium == null) sticker.premium = 0;

      let output;
      delete message.stickerMessage;
      try {
        output = originalEncode.call(this, message, writer);
      } finally {
        message.stickerMessage = sticker;
      }

      const inner = { stickerMessage: sticker };
      innerMessages.add(inner);
      Message.FutureProofMessage.encode({ message: inner }, output.uint32(1074).fork()).ldelim();
      return output;
    };

    Message.__stickerAudioPatched = true;
    Message.__svoicePatched = true;
  }

  protoPatched = true;
}

function mediaOptions(sock, chat) {
  if (typeof sock.waUploadToServer !== 'function') {
    throw new Error('Fitur upload media tidak tersedia di koneksi ini.');
  }

  return {
    upload: sock.waUploadToServer,
    logger: sock.logger || console,
    options: {},
    jid: chat
  };
}

async function prepareStickerAudio(sock, chat, audioBuffer, seconds) {
  const prepared = await prepareWAMessageMedia(
    {
      audio: audioBuffer,
      ptt: false,
      seconds: Math.max(1, Math.min(SOUND_SECONDS, Math.round(seconds || SOUND_SECONDS))),
      mimetype: 'audio/ogg; codecs=opus'
    },
    mediaOptions(sock, chat)
  );

  if (!prepared?.audioMessage) {
    throw new Error('Gagal menyiapkan audio stiker.');
  }

  return prepared.audioMessage;
}

async function sendEmbedded(sock, m, stickerBuffer, audioMessage, animated) {
  return sock.sendMessage(
    m.chat,
    {
      sticker: stickerBuffer,
      isAnimated: animated,
      width: 512,
      height: 512,
      premium: 0,
      emojis: '🎵',
      audioMessage
    },
    { quoted: m.raw }
  );
}

async function sendFallback(sock, m, stickerBuffer, audioBuffer, seconds, animated) {
  await sock.sendMessage(
    m.chat,
    { sticker: stickerBuffer, isAnimated: animated, width: 512, height: 512 },
    { quoted: m.raw }
  );

  await sock.sendMessage(
    m.chat,
    {
      audio: audioBuffer,
      ptt: true,
      seconds: Math.max(1, Math.min(SOUND_SECONDS, Math.round(seconds || SOUND_SECONDS))),
      mimetype: 'audio/ogg; codecs=opus'
    },
    { quoted: m.raw }
  );
}

function isVideoTarget(media) {
  if (!media?.hasMedia) return false;
  if (media.mediaType === 'video') return true;
  return (
    media.mediaType === 'document' &&
    String(media.mimetype || '').toLowerCase().startsWith('video/')
  );
}

const original = {
  command: ['saudio'],
  category: 'Media',
  description: 'Ubah video menjadi stiker bergerak dengan audio',

  async execute(sock, m, { prefix, command }) {
    const target = isVideoTarget(m) ? m : isVideoTarget(m.quoted) ? m.quoted : null;

    if (!target) {
      await m.reply(
        `Reply atau kirim video dengan caption *${prefix}${command}* untuk membuat stiker suara.`
      );
      return false;
    }

    let tempDir = null;

    try {
      const videoBuffer = await target.download();
      if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
        throw new Error('Gagal mengunduh video.');
      }

      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saudio-'));
      const input = path.join(tempDir, 'input.mp4');
      fs.writeFileSync(input, videoBuffer);

      const audioPresent = await hasAudio(input);
      if (audioPresent === false) {
        throw new Error('Video tidak memiliki audio.');
      }

      const stickerBuffer = await convertSticker(
        input,
        path.join(tempDir, 'sticker.webp')
      );
      const audioBuffer = await convertAudio(
        input,
        path.join(tempDir, 'audio.ogg')
      );
      const seconds = await audioDuration(path.join(tempDir, 'audio.ogg'));
      const animated = stickerBuffer.includes(Buffer.from('ANIM'));
      const audioMessage = await prepareStickerAudio(
        sock,
        m.chat,
        audioBuffer,
        seconds
      );

      ensureStickerAudioPatch();

      try {
        await sendEmbedded(sock, m, stickerBuffer, audioMessage, animated);
      } catch (embeddedError) {
        console.error('[saudio] stiker audio gagal:', embeddedError);
        await sendFallback(sock, m, stickerBuffer, audioBuffer, seconds, animated);
        await m.reply(
          'Stiker suara belum didukung pada pengiriman ini, jadi saya kirim stiker + voice note.'
        );
      }

      await m.react('✅');
      return true;
    } catch (err) {
      await m.react('❌');
      await m.reply(`Gagal membuat stiker suara: ${err.message || err}`);
      return false;
    } finally {
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }
};

// ---- adapter: this bot's ctx -> the `m` object the code above expects ----
function describeMedia(sock, message, key) {
  const c = normalizeMessageContent(message)
  const body = c && (c.videoMessage || c.documentMessage)
  if (!body) return { hasMedia: false }
  return {
    hasMedia: true,
    mediaType: c.videoMessage ? 'video' : 'document',
    mimetype: body.mimetype,
    download: () => downloadMediaMessage({ key, message }, 'buffer', {}, { logger: sock.logger, reuploadRequest: sock.updateMediaMessage })
  }
}

function buildM(ctx) {
  const { sock, msg, from } = ctx
  const m = { chat: from, raw: msg, reply: ctx.reply, react: ctx.react, ...describeMedia(sock, msg.message, msg.key), quoted: null }
  const content = normalizeMessageContent(msg.message) || {}
  for (const v of Object.values(content)) {
    const info = v && typeof v === 'object' ? v.contextInfo : null
    if (info?.quotedMessage) {
      m.quoted = describeMedia(sock, info.quotedMessage, { remoteJid: from, id: info.stanzaId, participant: info.participant })
      break
    }
  }
  return m
}

module.exports = {
  name: 'saudio',
  command: ['saudio'],
  category: 'fun',
  desc: 'Video -> audio sticker',
  async run(ctx) {
    return original.execute(ctx.sock, buildM(ctx), { prefix: ctx.prefix, command: ctx.command })
  }
}

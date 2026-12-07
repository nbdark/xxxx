/**
 * react-stiker.js
 * Creator 1: Sahril2nd
 * Creator 2: JavraaXaturn
 * Note: Kode aslinya milik Mas Sahril, geyss. Gw cuma ngerombak biar stiker audio bisa masuk daftar react, 20 jenis stiker bisa masuk sekali react, dan nambahin .unrstc buat ngehapus react stiker di pesan.
 */

/**
 * react-stiker.js
 * Creator 1: Sahril2nd
 * Creator 2: JavraaXaturn
 * Saluran Creator 1: https://whatsapp.com/channel/0029Vb9jLVwJUM2WHAO4Ak1q
 * Saluran Creator 2: https://whatsapp.com/channel/0029VbDYdp55fM5hFodFIX1a
 * Note: Kode aslinya milik Mas Sahril, geyss. Gw cuma ngerombak biar stiker audio bisa masuk daftar react,
 *       20 jenis stiker bisa masuk sekali react, dan nambahin .unrstc buat ngehapus react stiker di pesan.
 * Deskripsi:
 *   Bikin bot react ke pesan pakai STIKER (stiker biasa + stiker bersuara). Khusus owner.
 *   Satu file berdiri sendiri (nggak butuh file lain di lib/), taruh di folder commands/.
 *   Satu file ini ngurus dua command: .rstc (kirim react + kelola daftar) dan .unrstc (hapus react).
 *
 *   KIRIM REACT (reply pesan yang mau di-react)
 *     .rstc <angka>            kirim react sebanyak <angka> (maks 100), muter dari daftar stiker
 *     .rstc <angka> <nomor>    sama, tapi pakai stiker nomor tertentu
 *     .rstc no5, 11            stiker nomor 5 dikirim 11x (bisa juga .rstc 11,no5; tanpa jumlah = 1x)
 *     .rstc                    satu putaran, 1 react per stiker di daftar
 *
 *   KELOLA DAFTAR (maks 20 stiker, stiker biasa dan bersuara boleh campur)
 *     .rstc add   (reply stiker)   tambah ke daftar, stiker kembar ditolak
 *     .rstc set   (reply stiker)   ganti seluruh daftar jadi 1 stiker (minta konfirmasi: .rstc set ya)
 *     .rstc list                   lihat isi daftar
 *     .rstc del <nomor>            hapus satu stiker (konfirmasi: .rstc del <nomor> ya)
 *     .rstc reset                  kosongkan daftar (konfirmasi: .rstc reset ya)
 *
 *   AUTO REACT
 *     .rstc auto on                react otomatis ke tiap pesan masuk di chat ini (stiker pertama)
 *     .rstc auto random            sama, tapi stikernya acak dari daftar
 *     .rstc auto off               matikan auto react di chat ini
 *
 *   HAPUS REACT
 *     .unrstc  (reply pesan)       hapus semua react stiker bot di pesan itu
 *     .unrstc all                  hapus semua react stiker bot yang tercatat di chat ini
 *     alias: .rstcundo  .hapusrstc  .delrstc
 *
 *   CATATAN PENTING
 *     - .unrstc cuma bisa hapus react yang dikirim bot SETELAH file ini aktif (id-nya dicatat di data/rstc_sent.json).
 *     - Yang bisa dihapus cuma react dari akun bot itu sendiri, bukan react orang lain.
 *     - Daftar stiker disimpan di data/reactstc.json. Daftar kosong sampai kamu .rstc add / .rstc set.
 */
'use strict';

// Format react: Message.stickerMessage + messageContextInfo.messageAssociation{ associationType 11, parentMessageKey } (sejajar, satu Message).
// messageContextInfo dikirim sebagai properti NATIVE (kalau proto library mengenalnya) supaya ikut tersalin ke
// pembungkus deviceSentMessage (salinan untuk HP utama pengirim di chat pribadi); fallback: dikodekan manual (field 35) lewat patch encode.
// Stiker bersuara: Message.audioStickerMessage (field 134, FutureProofMessage) berisi stickerMessage + audio; konteks react
// dipasang di pembungkus luar dan di dalam stickerMessage.
// Membaca stiker bersuara yang masuk: proto.Message.decode dibungkus supaya field 134 (yang dibuang proto bawaan) disimpan mentah.
// Daftar disimpan sebagai metadata. Add/set mengunduh lalu UPLOAD ULANG supaya link-nya segar.
// Hook auto-react dan pencatat react dipasang sendiri lewat global.__sock (kalau ada) atau saat command pertama dipanggil.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { AsyncLocalStorage } = require('async_hooks');
// multi-user: every paired number gets its own sticker list / logs (ALS carries the session number)
const als = new AsyncLocalStorage();
const cur = () => als.getStore() || 'default';
const dataFile = (n, name) => path.join(__dirname, '..', 'data', 'rstc', n + '-' + name + '.json');
const DB_FILE_FOR = (n) => dataFile(n, 'reactstc');
const LOG_FILE_FOR = (n) => dataFile(n, 'rstc_sent');
const STORE_FILE_FOR = (n) => dataFile(n, 'astk');
const MAX_LIST = 20;
const MAX_COUNT = 100;
const MAX_STICKER_BYTES = 8 * 1024 * 1024; // batas ukuran stiker yang boleh ditambah
const DELAY_SMALL = 100;   // ms, angka <= 20
const DELAY_BIG = 300;     // ms, angka > 20 (biar nomor bot tidak gampang kena limit)
const CONFIRM_MS = 30000;  // batas waktu konfirmasi reset / set / del
const AUTO_COOLDOWN = Math.max(0, Number(process.env.RSTC_AUTO_COOLDOWN || 3000)); // ms per chat untuk mode auto
const UNDO_NAMES = new Set(['unrstc', 'rstcundo', 'hapusrstc', 'delrstc']);
const NOLOG = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return NOLOG; }, level: 'silent' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const friendly = (msg) => { const e = new Error(msg); e.friendly = true; return e; };

// ---------- library WhatsApp (dicari otomatis) ----------
const PKGS = ['@whiskeysockets/baileys', 'baileys', '@adiwajshing/baileys'];
let B = null;       // objek library (punya .proto, .prepareWAMessageMedia, dst)
let BMOD = null;    // modul mentah (untuk downloadContentFromMessage)
async function loadBaileys() {
  if (B) return B;
  for (const pkg of PKGS) {
    try {
      const mod = await import(pkg);
      const lib = mod.proto ? mod : (mod.default || mod);
      if (lib && lib.proto) { B = lib; BMOD = mod; return B; }
    } catch { /* coba paket berikutnya */ }
  }
  throw new Error('Library WhatsApp (Baileys) tidak ditemukan');
}
async function downloader() {
  await loadBaileys();
  const fn = BMOD.downloadContentFromMessage || (BMOD.default && BMOD.default.downloadContentFromMessage) || B.downloadContentFromMessage;
  if (!fn) throw new Error('downloadContentFromMessage tidak tersedia');
  return fn;
}

// ---------- helper pesan ----------
const WRAPPERS = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage'];
function unwrap(message) {
  let m = message;
  for (let i = 0; i < 6 && m; i++) {
    const key = WRAPPERS.find((w) => m[w] && m[w].message);
    if (!key) break;
    m = m[key].message;
  }
  return m;
}
function contextField(message, field) {
  const m = unwrap(message);
  if (!m) return null;
  for (const v of Object.values(m)) {
    const x = v && typeof v === 'object' && v.contextInfo ? v.contextInfo[field] : null;
    if (x) return x;
  }
  return null;
}
const getQuoted = (message) => contextField(message, 'quotedMessage');
const getQuotedId = (message) => contextField(message, 'stanzaId');
const quotedParticipant = (message) => contextField(message, 'participant');
function textOf(message) {
  const m = unwrap(message);
  if (!m) return '';
  return m.conversation || (m.extendedTextMessage && m.extendedTextMessage.text) || (m.imageMessage && m.imageMessage.caption) || (m.videoMessage && m.videoMessage.caption) || (m.documentMessage && m.documentMessage.caption) || '';
}
function sizeOf(msg) {
  const fl = msg && msg.fileLength;
  if (fl == null) return 0;
  if (typeof fl === 'object') return typeof fl.toNumber === 'function' ? fl.toNumber() : Number(fl.low) || 0;
  return Number(fl) || 0;
}
async function downloadMedia(info) {
  const dl = await downloader();
  const chunks = [];
  for await (const c of await dl(info.msg, info.type)) chunks.push(c);
  return Buffer.concat(chunks);
}

// ---------- baca stiker bersuara yang masuk ----------
// Proto bawaan tidak mengenal audioStickerMessage (field 134) dan membuangnya saat decode. Maka decode Message dibungkus:
// isi byte-nya dipindai (level atas), kalau ada field 134 byte-nya ditempel di `message.__audioSticker`.
// Struktur: FutureProofMessage{ message(1): Message{ stickerMessage(26): StickerMessage{ ..., audioMessage(26) } } }
function readVarint(b, p) {
  let r = 0, mul = 1;
  for (let i = 0; i < 10; i++) {
    if (p + i >= b.length) return [0, -1];
    const c = b[p + i];
    r += (c & 0x7f) * mul;
    if (!(c & 0x80)) return [r, p + i + 1];
    mul *= 128;
  }
  return [0, -1];
}
// cari field `field` (length-delimited) di level atas buf[start:end]; kembalikan subarray atau null
function scanField(buf, start, end, field) {
  let p = start;
  while (p < end) {
    let tag; [tag, p] = readVarint(buf, p);
    if (p < 0) return null;
    const f = Math.floor(tag / 8), wt = tag % 8;
    if (wt === 0) { [, p] = readVarint(buf, p); if (p < 0) return null; }
    else if (wt === 1) p += 8;
    else if (wt === 5) p += 4;
    else if (wt === 2) {
      let len; [len, p] = readVarint(buf, p);
      if (p < 0 || p + len > end) return null;
      if (f === field) return buf.subarray(p, p + len);
      p += len;
    } else return null;
  }
  return null;
}
const RAW_MAX = 300000;
function bounds(reader, length) {
  if (reader instanceof Uint8Array) return { buf: reader, start: 0, end: length === undefined ? reader.length : Math.min(reader.length, length) };
  if (reader && reader.buf) { const start = reader.pos; return { buf: reader.buf, start, end: length === undefined ? reader.len : Math.min(reader.len, start + length) }; }
  return null;
}
// StickerMessage: field 26 (audioMessage) tidak dikenal proto -> ambil mentah (stiker bersuara yang datang sebagai stickerMessage biasa)
function installSticker(proto) {
  const SM = proto && proto.Message && proto.Message.StickerMessage;
  if (!SM || typeof SM.decode !== 'function' || SM.decode.__astk) return false;
  const orig = SM.decode;
  const wrapped = function decode(reader, length) {
    const bd = bounds(reader, length);
    const msg = orig.apply(this, arguments);
    if (bd && msg && typeof msg === 'object') {
      try {
        const au = scanField(bd.buf, bd.start, bd.end, 26);
        if (au) msg.__audioRaw = Buffer.from(au);
        if (bd.end - bd.start < RAW_MAX) msg.__raw = Buffer.from(bd.buf.subarray(bd.start, bd.end));
      } catch { /* abaikan */ }
    }
    return msg;
  };
  wrapped.__astk = true;
  SM.decode = wrapped;
  return true;
}
function installDecode(proto) {
  try { installSticker(proto); } catch { /* abaikan */ }
  if (!proto || !proto.Message || typeof proto.Message.decode !== 'function' || proto.Message.decode.__astk) return false;
  const orig = proto.Message.decode;
  let depth = 0;
  const wrapped = function decode(reader, length) {
    let buf = null, start = 0, end = 0;
    if (reader instanceof Uint8Array) { buf = reader; end = length === undefined ? reader.length : Math.min(reader.length, length); }
    else if (reader && reader.buf) { buf = reader.buf; start = reader.pos; end = length === undefined ? reader.len : Math.min(reader.len, start + length); }
    const top = depth === 0;
    depth++;
    let msg;
    try { msg = orig.apply(this, arguments); } finally { depth--; }
    if (buf && msg && typeof msg === 'object') {
      try {
        const fp = scanField(buf, start, end, 134);
        if (fp) msg.__audioSticker = Buffer.from(fp);
        if ((fp || msg.stickerMessage) && end - start < RAW_MAX) msg.__raw = Buffer.from(buf.subarray(start, end));
        if (top && end - start < RAW_MAX) { // pesan paling luar (sebelum library membuka deviceSentMessage)
          const inner = msg.deviceSentMessage && msg.deviceSentMessage.message;
          if (fp || msg.stickerMessage || (inner && (inner.stickerMessage || inner.__audioSticker))) {
            const outer = Buffer.from(buf.subarray(start, end));
            msg.__outerRaw = outer;
            if (inner && typeof inner === 'object') inner.__outerRaw = outer;
          }
        }
      } catch { /* pemindaian gagal: abaikan, pesan tetap normal */ }
    }
    return msg;
  };
  wrapped.__astk = true;
  proto.Message.decode = wrapped;
  return true;
}
// pasang secepat mungkin supaya stiker bersuara yang masuk terbaca
loadBaileys().then((b) => installDecode(b.proto)).catch(() => {});

// parse ketat satu level; null kalau bukan protobuf yang valid
function parseStrict(buf) {
  const out = []; let p = 0;
  while (p < buf.length) {
    let tag; [tag, p] = readVarint(buf, p);
    if (p < 0) return null;
    const f = Math.floor(tag / 8), wt = tag % 8;
    if (f < 1) return null;
    if (wt === 0) { [, p] = readVarint(buf, p); if (p < 0) return null; out.push({ f, wt }); }
    else if (wt === 1) { p += 8; if (p > buf.length) return null; out.push({ f, wt }); }
    else if (wt === 5) { p += 4; if (p > buf.length) return null; out.push({ f, wt }); }
    else if (wt === 2) {
      let len; [len, p] = readVarint(buf, p);
      if (p < 0 || p + len > buf.length) return null;
      out.push({ f, wt, sub: buf.subarray(p, p + len) });
      p += len;
    } else return null;
  }
  return out;
}
// AudioMessage = ada field 2 (mimetype) berawalan "audio/" dan (field 1 url "http" atau field 9 directPath "/")
function looksLikeAudio(fields) {
  const mime = fields.find((x) => x.f === 2 && x.sub);
  if (!mime || !mime.sub.toString('latin1').startsWith('audio/')) return false;
  const url = fields.find((x) => x.f === 1 && x.sub);
  const dp = fields.find((x) => x.f === 9 && x.sub);
  return !!((url && url.sub.toString('latin1').startsWith('http')) || (dp && dp.sub.toString('latin1').startsWith('/')) || fields.some((x) => x.f === 7 && x.sub));
}
function findAudioDeep(buf, depth) {
  depth = depth || 0;
  const fields = parseStrict(buf);
  if (!fields || depth > 8) return null;
  if (depth > 0 && looksLikeAudio(fields)) return buf;
  for (const x of fields) {
    if (!x.sub || x.sub.length < 8) continue;
    const r = findAudioDeep(x.sub, depth + 1);
    if (r) return r;
  }
  return null;
}

// simpanan stiker bersuara yang MASUK (reply sering membawa salinan terpotong tanpa audio): id -> { st, au } di data/astk.json
const STORE_MAX = 300;
const stores = new Map(); const storeTimers = new Map();
function loadStore() {
  const n = cur();
  if (stores.has(n)) return stores.get(n);
  const m = new Map();
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(STORE_FILE_FOR(n), 'utf8')))) m.set(k, v); } catch { /* belum ada */ }
  stores.set(n, m);
  return m;
}
function saveStore() {
  const n = cur();
  if (storeTimers.has(n)) return;
  const t = setTimeout(() => {
    storeTimers.delete(n);
    try { fs.mkdirSync(path.dirname(STORE_FILE_FOR(n)), { recursive: true }); fs.writeFileSync(STORE_FILE_FOR(n), JSON.stringify(Object.fromEntries(stores.get(n)))); } catch (e) { console.error('[rstc] simpan stiker masuk gagal:', e.message); }
  }, 2000);
  if (t.unref) t.unref();
  storeTimers.set(n, t);
}
// dari isi pesan (sudah di-unwrap) -> { stickerMsg, audioBytes } atau null
function extractRaw(um, b) {
  if (!um) return null;
  // 1) audio di dalam StickerMessage (field 26) yang tertangkap decoder
  if (um.stickerMessage && um.stickerMessage.__audioRaw) return { stickerMsg: um.stickerMessage, audioBytes: um.stickerMessage.__audioRaw };
  // 2) pembungkus field 134
  if (um.__audioSticker) {
    const fp = um.__audioSticker;
    const inner = scanField(fp, 0, fp.length, 1);
    const st = inner && scanField(inner, 0, inner.length, 26);
    if (st) {
      const au = scanField(st, 0, st.length, 26) || findAudioDeep(st);
      if (au) return { stickerMsg: b.proto.Message.StickerMessage.decode(st), audioBytes: au };
    }
    const au = findAudioDeep(fp);
    if (au && um.stickerMessage) return { stickerMsg: um.stickerMessage, audioBytes: au };
  }
  // 3) pemindai dalam pada byte mentah (lokasi audio tidak terduga)
  const raw = um.__outerRaw || um.__raw || (um.stickerMessage && um.stickerMessage.__raw);
  if (raw) {
    const au = findAudioDeep(raw);
    if (au) {
      let sm = um.stickerMessage;
      if (!sm) { const st = scanField(raw, 0, raw.length, 26); if (st) sm = b.proto.Message.StickerMessage.decode(st); }
      if (sm) return { stickerMsg: sm, audioBytes: au };
    }
  }
  return null;
}
// dipanggil untuk SETIAP pesan masuk: kalau stiker bersuara, simpan (id -> byte) di disk
async function recordIncoming(m) {
  try {
    const um = m && m.message && unwrap(m.message);
    if (!um || !(um.stickerMessage || um.__audioSticker || um.__outerRaw)) return;
    const b = await loadBaileys();
    installDecode(b.proto);
    const r = extractRaw(um, b);
    const id = m.key && m.key.id;
    if (!r || !id) return;
    const st = loadStore();
    st.set(id, { st: Buffer.from(b.proto.Message.StickerMessage.encode(r.stickerMsg).finish()).toString('base64'), au: Buffer.from(r.audioBytes).toString('base64') });
    while (st.size > STORE_MAX) st.delete(st.keys().next().value);
    saveStore();
  } catch (e) { console.error('[rstc] rekam stiker masuk gagal:', e.message); }
}
// message = isi pesan yang di-reply; stanzaId = id pesan aslinya (cadangan: simpanan lokal)
// hasil: { sticker: {type,msg}, audio: {type,msg} } atau null
async function getAudioSticker(message, stanzaId) {
  const b = await loadBaileys();
  const um = unwrap(message);
  const r = extractRaw(um, b);
  if (r) return { sticker: { type: 'sticker', msg: r.stickerMsg }, audio: { type: 'audio', msg: b.proto.Message.AudioMessage.decode(r.audioBytes) } };
  const rec = stanzaId && loadStore().get(stanzaId);
  if (!rec) return null;
  return {
    sticker: { type: 'sticker', msg: b.proto.Message.StickerMessage.decode(Buffer.from(rec.st, 'base64')) },
    audio: { type: 'audio', msg: b.proto.Message.AudioMessage.decode(Buffer.from(rec.au, 'base64')) },
  };
}
// stiker dari pesan yang di-reply -> { kind: 'normal'|'audio', vis: Buffer, audio: Buffer|null, audioSec } atau null (bukan stiker)
async function getSticker(m) {
  const q = getQuoted(m.message);
  if (!q) return null;
  const b = await loadBaileys();
  installDecode(b.proto);
  const as = await getAudioSticker(q, getQuotedId(m.message));
  if (as) {
    if (sizeOf(as.sticker.msg) > MAX_STICKER_BYTES) throw friendly('Stikernya terlalu besar.');
    const vis = await downloadMedia(as.sticker);
    const audio = as.audio ? await downloadMedia(as.audio) : null;
    return { kind: 'audio', vis, audio, audioSec: as.audio ? Number(as.audio.msg.seconds) || null : null };
  }
  const um = unwrap(q);
  if (um && um.stickerMessage) {
    if (sizeOf(um.stickerMessage) > MAX_STICKER_BYTES) throw friendly('Stikernya terlalu besar.');
    return { kind: 'normal', vis: await downloadMedia({ type: 'sticker', msg: um.stickerMessage }), audio: null, audioSec: null };
  }
  return null;
}

// ---------- DB ----------
function loadDB() {
  try {
    const j = JSON.parse(fs.readFileSync(DB_FILE_FOR(cur()), 'utf8'));
    return {
      stickers: Array.isArray(j.stickers) ? j.stickers : [],
      autoChats: j.autoChats && typeof j.autoChats === 'object' ? j.autoChats : {},
    };
  } catch { return { stickers: [], autoChats: {} }; }
}
function saveDB(db) {
  fs.mkdirSync(path.dirname(DB_FILE_FOR(cur())), { recursive: true });
  fs.writeFileSync(DB_FILE_FOR(cur()), JSON.stringify(db));
}

// ---------- patch encode (tambah field mentah ke Message) ----------
let patched = false;
function patchProto(proto) {
  if (patched) return;
  patched = true;
  const orig = proto.Message.encode;
  const wrapped = function encode(message, writer) {
    const w = orig.call(this, message, writer);
    if (message && message.__rstcCtx) w.uint32(282).bytes(message.__rstcCtx);       // messageContextInfo = 35 -> (35 << 3) | 2
    if (message && message.__rstcAudio) w.uint32(1074).bytes(message.__rstcAudio);  // audioStickerMessage = 134 -> (134 << 3) | 2
    return w;
  };
  for (const k of Object.keys(orig)) if (k.startsWith('__')) wrapped[k] = orig[k]; // jaga flag patch lain
  wrapped.__rstc = true;
  proto.Message.encode = wrapped;
}

// apakah proto yang terpasang mengenali MessageContextInfo.messageAssociation (jalur native)?
let nativeAssoc = null;
function supportsAssoc(proto) {
  if (nativeAssoc !== null) return nativeAssoc;
  try {
    const bytes = proto.MessageContextInfo.encode({ messageAssociation: { associationType: 11, parentMessageKey: { remoteJid: 'a@s.whatsapp.net', fromMe: false, id: 'X' } } }).finish();
    nativeAssoc = bytes.length > 0;
  } catch { nativeAssoc = false; }
  return nativeAssoc;
}

// MessageContextInfo{ messageAssociation(10): MessageAssociation{ associationType(1)=11, parentMessageKey(2): MessageKey } }
// MessageKey ditulis lengkap, fromMe SELALU eksplisit (true/false), sama seperti encode proto native. (jalur manual)
function ctxBytes(key) {
  const { Writer } = require('protobufjs/minimal');
  const kw = Writer.create();
  kw.uint32(10).string(key.remoteJid);
  kw.uint32(16).bool(!!key.fromMe);
  kw.uint32(26).string(key.id);
  if (key.participant) kw.uint32(34).string(key.participant);
  const keyB = kw.finish();
  const assoc = Writer.create().uint32(8).uint32(11).uint32(18).bytes(keyB).finish();
  return Buffer.from(Writer.create().uint32(82).bytes(assoc).finish());
}
function ctxObject(key) {
  const k = { remoteJid: key.remoteJid, fromMe: !!key.fromMe, id: key.id };
  if (key.participant) k.participant = key.participant;
  return { messageAssociation: { associationType: 11, parentMessageKey: k } };
}

// ---------- target pesan ----------
const numberOf = (jid) => String(jid || '').split('@')[0].split(':')[0];
function isMe(sock, jid) {
  const n = numberOf(jid);
  if (!n) return false;
  const u = sock.user || {};
  return n === numberOf(u.id) || (!!u.lid && n === numberOf(u.lid));
}
// dari pesan command yang me-reply pesan target
function targetFromReply(sock, m) {
  const id = getQuotedId(m.message);
  if (!id) return null;
  const chat = m.key.remoteJid;
  const part = quotedParticipant(m.message);
  const fromMe = !!part && isMe(sock, part);
  const key = { remoteJid: chat, fromMe, id };
  if (String(chat).endsWith('@g.us') && !fromMe && part) key.participant = part;
  return key;
}

// ---------- kirim satu react ----------
async function sendReact(sock, b, chat, entry, key) {
  patchProto(b.proto);
  const gen = b.generateMessageIDV2 || b.generateMessageID;
  const id = gen(sock.user && sock.user.id);
  const native = supportsAssoc(b.proto);
  const SM = b.proto.Message.StickerMessage;
  const smObj = SM.decode(Buffer.from(entry.st, 'base64'));
  let msg;
  if (entry.k === 'a' && entry.au) {
    const { Writer } = require('protobufjs/minimal');
    const smW = SM.encode(smObj);
    smW.uint32(210).bytes(Buffer.from(entry.au, 'base64'));            // StickerMessage.audioMessage = 26
    const smBytes = Buffer.from(smW.finish());
    const iw = Writer.create().uint32(210).bytes(smBytes);             // Message.stickerMessage = 26 (di dalam pembungkus)
    iw.uint32(282).bytes(ctxBytes(key));                               // konteks react di dalam (messageContextInfo = 35)
    const fp = Writer.create().uint32(10).bytes(iw.finish()).finish(); // FutureProofMessage.message = 1
    msg = { __rstcAudio: Buffer.from(fp) };                            // Message.audioStickerMessage = 134
    if (native) msg.messageContextInfo = ctxObject(key); else msg.__rstcCtx = ctxBytes(key); // konteks react di luar
  } else {
    msg = { stickerMessage: smObj };
    if (native) msg.messageContextInfo = ctxObject(key); else msg.__rstcCtx = ctxBytes(key);
  }
  await sock.relayMessage(chat, msg, { messageId: id });
  return id;
}

// ---------- bikin entri dari stiker yang di-reply ----------
function isAnimatedWebp(buf) {
  try { return buf.toString('ascii', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0; } catch { return false; }
}
async function buildEntry(sock, b, sk) {
  const up = { upload: sock.waUploadToServer, logger: NOLOG };
  const animated = isAnimatedWebp(sk.vis);
  const st = await b.prepareWAMessageMedia({ sticker: sk.vis, mimetype: 'image/webp', width: 512, height: 512, isAnimated: animated }, up);
  const e = {
    k: 's', animated, size: sk.vis.length,
    h: crypto.createHash('sha256').update(sk.vis).update(sk.audio || '').digest('hex'),
    st: Buffer.from(b.proto.Message.StickerMessage.encode(st.stickerMessage).finish()).toString('base64'),
  };
  if (sk.kind === 'audio' && sk.audio) {
    const au = await b.prepareWAMessageMedia({ audio: sk.audio, mimetype: 'audio/ogg; codecs=opus', ptt: false }, up);
    if (sk.audioSec) au.audioMessage.seconds = Math.max(1, Math.round(sk.audioSec));
    e.k = 'a';
    e.sec = au.audioMessage.seconds || null;
    e.au = Buffer.from(b.proto.Message.AudioMessage.encode(au.audioMessage).finish()).toString('base64');
  }
  return e;
}

// ---------- pencatat react (untuk .unrstc) ----------
// Bungkus sock.relayMessage, catat tiap pesan yang membawa messageAssociation tipe 11:
// { chat -> { idPesanTarget -> [idStikerReact] } }, disimpan di data/rstc_sent.json (tahan restart).
const LOG_MAX_TARGETS = 100; // per chat
const LOG_MAX_IDS = 500;     // per pesan target
const logDbs = new Map(); const logTimers = new Map();
function logLoad() {
  const n = cur();
  if (logDbs.has(n)) return logDbs.get(n);
  let d = {};
  try { d = JSON.parse(fs.readFileSync(LOG_FILE_FOR(n), 'utf8')); } catch { d = {}; }
  if (!d || typeof d !== 'object') d = {};
  logDbs.set(n, d);
  return d;
}
function logSave() {
  const n = cur();
  if (logTimers.has(n)) return;
  const t = setTimeout(() => {
    logTimers.delete(n);
    try { fs.mkdirSync(path.dirname(LOG_FILE_FOR(n)), { recursive: true }); fs.writeFileSync(LOG_FILE_FOR(n), JSON.stringify(logDbs.get(n))); } catch (e) { console.error('[rstc] simpan catatan gagal:', e.message); }
  }, 800);
  if (t.unref) t.unref();
  logTimers.set(n, t);
}
function logAdd(chat, parentId, id) {
  const d = logLoad();
  const c = d[chat] || (d[chat] = {});
  const arr = c[parentId] || (c[parentId] = []);
  arr.push(id);
  if (arr.length > LOG_MAX_IDS) arr.shift();
  const keys = Object.keys(c);
  if (keys.length > LOG_MAX_TARGETS) delete c[keys[0]];
  logSave();
}
function logPeek(chat, parentId) {
  const c = logLoad()[chat];
  return (c && c[parentId] && c[parentId].slice()) || [];
}
function logTargets(chat) {
  const c = logLoad()[chat] || {};
  return Object.keys(c).filter((k) => c[k] && c[k].length);
}
function logRemove(chat, parentId, id) {
  const c = logLoad()[chat];
  if (!c || !c[parentId]) return;
  c[parentId] = c[parentId].filter((x) => x !== id);
  if (!c[parentId].length) delete c[parentId];
  if (!Object.keys(c).length) delete logLoad()[chat];
  logSave();
}
// id pesan target dari pesan react yang sedang dikirim (jalur native atau bytes manual __rstcCtx)
function parseCtxId(buf) {
  try {
    const { Reader } = require('protobufjs/minimal');
    const r = Reader.create(buf);
    while (r.pos < r.len) {
      const t = r.uint32();
      if (t === 82) {
        const a = Reader.create(r.bytes());
        let type = 0;
        while (a.pos < a.len) {
          const ta = a.uint32();
          if (ta === 8) type = a.uint32();
          else if (ta === 18) {
            const k = Reader.create(a.bytes());
            let id = null;
            while (k.pos < k.len) {
              const tk = k.uint32();
              if (tk === 26) id = k.string(); else k.skipType(tk & 7);
            }
            if (type === 11 && id) return id;
          } else a.skipType(ta & 7);
        }
      } else r.skipType(t & 7);
    }
  } catch { /* abaikan */ }
  return null;
}
function parentIdOf(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const na = msg.messageContextInfo && msg.messageContextInfo.messageAssociation;
  if (na && Number(na.associationType) === 11 && na.parentMessageKey && na.parentMessageKey.id) return na.parentMessageKey.id;
  if (msg.__rstcCtx) return parseCtxId(msg.__rstcCtx);
  return null;
}

// ---------- teks bantuan ----------
const kb = (n) => (n / 1024).toFixed(0) + ' KB';
const descr = (s) => (s.k === 'a' ? 'bersuara' + (s.sec ? ' ' + s.sec + ' dtk' : '') : 'biasa') + ', ' + (s.animated ? 'animasi' : 'diam') + ', ' + kb(s.size);
const HELP = 'ℹ️ *rstc — react pakai stiker*\n' +
  '*Kirim* (reply pesan target): *rstc <angka>* (maks ' + MAX_COUNT + '), *rstc <angka> <nomor>* (pakai stiker nomor tertentu), *rstc no5, 11* (stiker nomor 5 dikirim 11x), *rstc* (satu putaran semua stiker)\n' +
  '*Kelola* (reply stiker): *rstc set* (ganti jadi 1), *rstc add* (tambah, maks ' + MAX_LIST + ')\n' +
  '*Tanpa reply*: *rstc list*, *rstc del <nomor>*, *rstc reset* (kosongkan)\n' +
  '*Auto*: *rstc auto on* (stiker pertama), *rstc auto random*, *rstc auto off*\n' +
  '*Hapus react*: *unrstc* (reply pesan), *unrstc all*\n' +
  'set, del, dan reset minta konfirmasi dulu: tambahkan *ya* di akhir perintah dalam ' + CONFIRM_MS / 1000 + ' detik.\n' +
  'Stiker biasa dan stiker bersuara boleh campur.';

const EMPTY = '⚠️ Daftar stiker kosong. Tambah dulu: reply stiker dengan *rstc add*.';
const USAGE = '⚠️ Format: *.rstc no5, 11* (stiker nomor 5 dikirim 11x) atau *.rstc 11,no5*. Tanpa jumlah (*.rstc no5*) = dikirim 1x. Reply pesan yang mau di-react.';
const isYes = (a) => ['ya', 'yes', 'y', 'konfirmasi'].includes(String(a || '').toLowerCase());

// terjemahkan format "no<N>, <jumlah>" ke format "<jumlah> <N>"
//   .rstc no5 -> stiker 5 sekali | .rstc no5, 11 / .rstc 11,no5 -> stiker 5 sebanyak 11x
function rewriteArgs(args) {
  const raw = args.join(' ').toLowerCase();
  const m = raw.match(/(?<![a-z])no\.?\s*(\d+)/);
  if (!m) return args; // bukan format baru
  const rest = raw.replace(m[0], ' ');
  if (!/^[\s,;]*(\d+)?[\s,;]*$/.test(rest)) return null; // ada sisa aneh / angka lebih dari satu
  const c = rest.match(/\d+/);
  return [c ? c[0] : '1', m[1]];
}

const busySet = new Set(); // per session number
const pending = new Map(); // chat|pengirim|aksi -> waktu kedaluwarsa konfirmasi

// ---------- .rstc ----------
async function rstcMain(sock, m, args) {
  const chat = m.key.remoteJid;
  const say = (text) => sock.sendMessage(chat, { text }, { quoted: m });
  const react = (emoji) => sock.sendMessage(chat, { react: { text: emoji, key: m.key } }).catch(() => {});
  const sub = String(args[0] || '').toLowerCase();
  const db = loadDB();
  const who = chat + '|' + (m.key.fromMe ? 'me' : (m.key.participant || chat));
  const ask = (action) => pending.set(who + '|' + action, Date.now() + CONFIRM_MS);
  const live = (action) => (pending.get(who + '|' + action) || 0) > Date.now();
  const done = (action) => pending.delete(who + '|' + action);
  const noPending = (cmd) => say('⚠️ Nggak ada permintaan yang menunggu konfirmasi (atau sudah lewat ' + CONFIRM_MS / 1000 + ' dtk). Ketik *' + cmd + '* dulu.');

  // ----- tanpa reply -----
  if (sub === 'help' || sub === 'bantuan') return say(HELP);
  if (sub === 'list') {
    if (!db.stickers.length) return say(EMPTY);
    const rows = db.stickers.map((s, i) => (i + 1) + '. ' + (s.k === 'a' ? '🔊 bersuara' + (s.sec ? ' ' + s.sec + ' dtk' : '') : '🖼️ biasa') + ' · ' + (s.animated ? 'animasi' : 'diam') + ' · ' + kb(s.size));
    return say('📋 *Daftar stiker react* (' + db.stickers.length + '/' + MAX_LIST + ')\n' + rows.join('\n'));
  }
  if (sub === 'reset') {
    const arg = String(args[1] || '').toLowerCase();
    if (arg === 'batal') {
      done('reset');
      return say('👍 Reset dibatalkan, daftar aman.');
    }
    if (isYes(arg)) {
      if (!live('reset')) return noPending('rstc reset');
      done('reset');
      const n = db.stickers.length;
      db.stickers = [];
      saveDB(db);
      return say('🗑️ Daftar dikosongkan (' + n + ' stiker dihapus). Isi lagi lewat *rstc add*.');
    }
    if (!db.stickers.length) return say('ℹ️ Daftar sudah kosong, nggak ada yang perlu di-reset.');
    ask('reset');
    return say('⚠️ Ini akan menghapus *' + db.stickers.length + ' stiker* dari daftar dan nggak bisa dikembalikan.\nKetik *rstc reset ya* dalam ' + CONFIRM_MS / 1000 + ' detik untuk lanjut, atau *rstc reset batal* untuk membatalkan.');
  }
  if (sub === 'del' || sub === 'hapus') {
    const n = parseInt(args[1], 10);
    if (!(n >= 1 && n <= db.stickers.length)) return say('⚠️ Pakai: *rstc del <nomor>* (lihat *rstc list*).');
    const act = 'del' + n;
    if (isYes(args[2])) {
      if (!live(act)) return noPending('rstc del ' + n);
      done(act);
      db.stickers.splice(n - 1, 1);
      saveDB(db);
      return say('🗑️ Stiker nomor ' + n + ' dihapus. Sisa ' + db.stickers.length + ' (nomor di bawahnya bergeser naik).');
    }
    ask(act);
    return say('⚠️ Hapus stiker *nomor ' + n + '* (' + descr(db.stickers[n - 1]) + ')?\nKetik *rstc del ' + n + ' ya* dalam ' + CONFIRM_MS / 1000 + ' detik untuk lanjut. Nomor lain bergeser naik setelah dihapus.');
  }
  if (sub === 'auto') {
    const mode = String(args[1] || '').toLowerCase();
    if (mode === 'on' || mode === 'random' || mode === 'acak') {
      if (!db.stickers.length) return say(EMPTY);
      db.autoChats[chat] = mode === 'on' ? 'first' : 'random';
      saveDB(db);
      return say('✅ Auto react ' + (mode === 'on' ? '(stiker pertama)' : '(acak)') + ' NYALA di chat ini. Jeda minimal ' + Math.round(AUTO_COOLDOWN / 1000) + ' dtk per chat.');
    }
    if (mode === 'off') {
      delete db.autoChats[chat];
      saveDB(db);
      return say('⛔ Auto react MATI di chat ini.');
    }
    return say('Pakai: *rstc auto on* / *rstc auto random* / *rstc auto off*. Status chat ini: ' + (db.autoChats[chat] ? (db.autoChats[chat] === 'random' ? 'acak' : 'stiker pertama') : 'mati') + '.');
  }

  // ----- kelola daftar (reply stiker) -----
  if (sub === 'set' || sub === 'add') {
    if (sub === 'add' && db.stickers.length >= MAX_LIST) return say('⚠️ Daftar penuh (maks ' + MAX_LIST + '). Hapus dulu pakai *rstc del <nomor>*.');
    if (sub === 'set' && db.stickers.length) { // set menimpa seluruh daftar -> konfirmasi (daftar kosong: tidak ada yang hilang)
      if (isYes(args[1])) {
        if (!live('set')) return noPending('rstc set');
      } else {
        ask('set');
        return say('⚠️ *rstc set* akan MENIMPA ' + db.stickers.length + ' stiker di daftar jadi 1 stiker saja.\nKalau yakin, reply stiker yang diinginkan lalu ketik *rstc set ya* dalam ' + CONFIRM_MS / 1000 + ' detik. Mau menambah tanpa menghapus? Pakai *rstc add*.');
      }
    }
    if (busySet.has(cur())) return say('⏳ Lagi proses stiker lain, coba lagi sebentar.');
    busySet.add(cur());
    await react('⏳');
    try {
      const sk = await getSticker(m);
      if (!sk) { await react('⚠️'); return say('⚠️ Reply ke *stiker* dulu, lalu ketik *rstc ' + sub + (sub === 'set' && db.stickers.length ? ' ya' : '') + '*.'); }
      const b = await loadBaileys();
      const e = await buildEntry(sock, b, sk);
      if (sub === 'add' && db.stickers.some((s) => s.h === e.h)) { await react('⚠️'); return say('⚠️ Stiker itu sudah ada di daftar.'); }
      if (sub === 'set') { db.stickers = [e]; done('set'); } else db.stickers.push(e);
      saveDB(db);
      await react('✅');
      return say('✅ ' + (sub === 'set' ? 'Daftar diganti jadi 1 stiker' : 'Stiker ditambah (nomor ' + db.stickers.length + ')') + ' — ' + descr(e) + '. Total: ' + db.stickers.length + '/' + MAX_LIST + '.');
    } catch (e) {
      if (!e.friendly) console.error('[rstc] ' + sub + ':', e && (e.stack || e.message) || e);
      await react('❌');
      return say('❌ Gagal: ' + String((e && e.message) || e).slice(0, 200));
    } finally { busySet.delete(cur()); }
  }

  // ----- kirim react (reply pesan) -----
  if (sub && !/^\d+$/.test(sub)) return say(HELP);
  if (!db.stickers.length) return say(EMPTY);
  const key = targetFromReply(sock, m);
  if (!key) return say('⚠️ Reply pesan yang mau di-react. Bantuan: *rstc help*.');

  let list = db.stickers;
  if (args[1] !== undefined) {
    const n = parseInt(args[1], 10);
    if (!(n >= 1 && n <= db.stickers.length)) return say('⚠️ Nomor stiker tidak ada (lihat *rstc list*, isi ' + db.stickers.length + ').');
    list = [db.stickers[n - 1]];
  }
  let count = sub ? parseInt(sub, 10) : list.length;
  if (!(count >= 1)) return say(HELP);
  if (count > MAX_COUNT) count = MAX_COUNT;
  if (busySet.has(cur())) return say('⏳ Lagi proses react lain, coba lagi sebentar.');
  busySet.add(cur());
  try {
    const b = await loadBaileys();
    const delay = count > 20 ? DELAY_BIG : DELAY_SMALL;
    let ok = 0, failStreak = 0, lastErr = '';
    for (let i = 0; i < count; i++) {
      try {
        await sendReact(sock, b, chat, list[i % list.length], key);
        ok++; failStreak = 0;
      } catch (e) {
        lastErr = String((e && e.message) || e).slice(0, 150);
        console.error('[rstc] kirim gagal:', e && (e.stack || e.message) || e);
        if (++failStreak >= 3) break;
      }
      if (i < count - 1) await sleep(delay);
    }
    if (ok < count) return say('⚠️ Terkirim ' + ok + '/' + count + (lastErr ? ' (error: ' + lastErr + ')' : '') + '.');
    if (count > 5) return say('✅ ' + ok + ' react terkirim.');
  } finally { busySet.delete(cur()); }
}

// ---------- .unrstc ----------
const undoSet = new Set();
async function unrstc(sock, m, args) {
  const chat = m.key.remoteJid;
  const say = (text) => sock.sendMessage(chat, { text }, { quoted: m });
  const sub = String(args[0] || '').toLowerCase();

  let targets;
  if (sub === 'all' || sub === 'semua') {
    targets = logTargets(chat);
    if (!targets.length) return say('ℹ️ Nggak ada react stiker yang tercatat di chat ini.');
  } else {
    const tid = getQuotedId(m.message);
    if (!tid) return say('⚠️ Reply pesan yang mau dihapus react stikernya, atau *unrstc all* untuk semua di chat ini.');
    targets = [tid];
    if (!logPeek(chat, tid).length) return say('ℹ️ Nggak ada react stiker bot yang tercatat di pesan itu. (React yang dikirim sebelum file ini aktif nggak kecatat.)');
  }
  if (undoSet.has(cur())) return say('⏳ Lagi proses hapus react lain, coba lagi sebentar.');
  undoSet.add(cur());
  try {
    const total = targets.reduce((n, t) => n + logPeek(chat, t).length, 0);
    const delay = total > 20 ? DELAY_BIG : DELAY_SMALL + 20;
    let ok = 0, fail = 0, failStreak = 0, lastErr = '';
    outer:
    for (const t of targets) {
      for (const id of logPeek(chat, t)) {
        try {
          await sock.sendMessage(chat, { delete: { remoteJid: chat, fromMe: true, id } });
          logRemove(chat, t, id);
          ok++; failStreak = 0;
        } catch (e) {
          fail++;
          lastErr = String((e && e.message) || e).slice(0, 150);
          console.error('[unrstc] hapus gagal:', e && (e.stack || e.message) || e);
          if (++failStreak >= 3) break outer;
        }
        await sleep(delay);
      }
    }
    if (fail) return say('⚠️ Terhapus ' + ok + '/' + total + (lastErr ? ' (error: ' + lastErr + ')' : '') + '.');
    return say('✅ ' + ok + ' react stiker dihapus.');
  } finally { undoSet.delete(cur()); }
}

// ---------- mode auto ----------
const lastAuto = new Map();
const SKIP_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'protocolMessage', 'reactionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'encReactionMessage']);
async function onUpsert(sock, ev) {
  let db = null;
  for (const m of (ev && ev.messages) || []) {
    try {
      if (!m || !m.key || !m.message) continue;
      recordIncoming(m); // simpan stiker bersuara yang masuk (untuk .rstc add lewat reply)
      if (ev.type && ev.type !== 'notify') continue;
      if (m.key.fromMe) continue;
      const chat = m.key.remoteJid;
      if (!chat || chat === 'status@broadcast' || String(chat).endsWith('@newsletter')) continue;
      const ts = Number(m.messageTimestamp && (m.messageTimestamp.low ?? m.messageTimestamp) || 0);
      if (ts && Date.now() / 1000 - ts > 120) continue;
      if (!db) db = loadDB();
      const mode = db.autoChats[chat];
      if (!mode || !db.stickers.length) continue;
      const um = unwrap(m.message) || {};
      if (!Object.keys(um).some((k) => !SKIP_KEYS.has(k) && !k.startsWith('__'))) continue;
      const assoc = um.messageContextInfo && um.messageContextInfo.messageAssociation;
      if ((um.stickerMessage || um.__audioSticker) && assoc && Number(assoc.associationType) === 11) continue; // jangan react ke react stiker
      const now = Date.now();
      if (now - (lastAuto.get(chat) || 0) < AUTO_COOLDOWN) continue;
      lastAuto.set(chat, now);
      const entry = mode === 'random' ? db.stickers[Math.floor(Math.random() * db.stickers.length)] : db.stickers[0];
      const key = { remoteJid: chat, fromMe: false, id: m.key.id };
      if (String(chat).endsWith('@g.us') && (m.key.participant || m.participant)) key.participant = m.key.participant || m.participant;
      await sendReact(sock, await loadBaileys(), chat, entry, key);
    } catch (e) { console.error('[rstc] auto gagal:', e && e.message || e); }
  }
}

// ---------- hook per koneksi (dipasang oleh bot saat socket dibuat) ----------
const hooked = new WeakSet();
function hook(s, number) {
  if (!s || hooked.has(s) || !s.ev || typeof s.relayMessage !== 'function') return;
  hooked.add(s);
  const orig = s.relayMessage.bind(s);
  s.relayMessage = async (jid, message, opts) => {
    const r = await orig(jid, message, opts);
    try {
      const pid = parentIdOf(message);
      const id = opts && opts.messageId;
      if (pid && id) als.run(number, () => logAdd(jid, pid, id));
    } catch { /* jangan ganggu pengiriman */ }
    return r;
  };
  s.ev.on('messages.upsert', (ev) => { Promise.resolve(als.run(number, () => onUpsert(s, ev))).catch(() => {}); });
}

async function execute(sock, m, args) {
  // satu file, dua command: lihat kata pertama pesan untuk tahu yang dipanggil .rstc atau .unrstc (dan aliasnya)
  const used = String(textOf(m.message) || '').trim().split(/\s+/)[0].toLowerCase().replace(/^[^a-z0-9]+/, '');
  if (UNDO_NAMES.has(used)) return unrstc(sock, m, args);
  const a = rewriteArgs(args);
  if (!a) return sock.sendMessage(m.key.remoteJid, { text: USAGE }, { quoted: m });
  return rstcMain(sock, m, a);
}

module.exports = {
  name: 'rstc',
  command: ['rstc', 'reactstc', 'unrstc', 'rstcundo', 'hapusrstc', 'delrstc'],
  owner: true,
  desc: 'React with stickers (incl. audio stickers)',
  init(sock, number) { hook(sock, number); },
  async run(ctx) {
    return als.run(ctx.bot.number, () => execute(ctx.sock, ctx.msg, ctx.args));
  },
};

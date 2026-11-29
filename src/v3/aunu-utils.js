// AunuMD • utilitas eksperimental aunu* yang diporting persis dari
// implementasi library 2.x (Utils/aunu-experimental) supaya perilaku —
// terutama codec watermark zero-width — tetap kompatibel dengan pesan
// lama: watermark yang ditulis bot versi 2.x harus tetap terbaca di v3.
const WM_BIT0 = '\u200B'; // ZERO WIDTH SPACE (bit 0)
const WM_BIT1 = '\u200C'; // ZERO WIDTH NON-JOINER (bit 1)
const WM_START = '\u200D'; // ZERO WIDTH JOINER (span start)
const WM_END = '\u2060'; // WORD JOINER (span end)
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeWatermark(payload) {
  if (!payload) return '';
  const bytes = textEncoder.encode(String(payload));
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return WM_START + [...bits].map((b) => (b === '1' ? WM_BIT1 : WM_BIT0)).join('') + WM_END;
}

export const appendWatermark = (text, payload) => String(text ?? '') + encodeWatermark(payload);

export function extractWatermark(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf(WM_START);
  if (start < 0) return null;
  const end = text.indexOf(WM_END, start + 1);
  if (end < 0) return null;
  let bits = '';
  for (const ch of text.slice(start + 1, end)) {
    if (ch === WM_BIT0) bits += '0';
    else if (ch === WM_BIT1) bits += '1';
    else return null;
  }
  if (bits.length === 0 || bits.length % 8 !== 0) return null;
  const bytes = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  try {
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

export function stripWatermark(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/\u200D[\u200B\u200C]*\u2060/g, '');
}

// PNG kecil avatar "akun terhapus" bawaan WhatsApp (dipakai aunuSideText).
export const DELETED_PROFILE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAABPklEQVR4nO3aTWpCQRCFUVfvTHB1mSSLcZiAoETr56oHvgVUH3ryut7h6/tHNzqsTxAeIECAAAEKDhAgQIAABQcIECBAgIIDBAgQIEB/Op7O6zNkAR1P59t9LtBdmgSmHaB/0ewyLQA9rLNiNA30pM680ShQic6wEaAYoEKdSSNAGUDlOmNGgAABAvTuQE06M0ZuECBAgAAB8i0GKMxobGZASUDepCeMhqe1F4sEeoBpa0i7+Xiga6/1GaKB0gIECBAgAAB8i0GKMxobGZASUDepCeMhqe1F4sEeoBpa0i7+Xiga6/1GaKB0gIECBAgQMEBAgQIEKDgAAEC9FlAnjt+IfLfW201koBKaOaZ/GG2CtRKM8PUCDSm02rUBTSs02fUArSi02RUD7So02FUDLSuU25UCbTu0mFUBrQu0mQEaARo3aLPCBCgdaB1hVYjQIAAAXploPXzdxu5QYAAAQL03kDJRs8fDdCdLjutlqODlBNDAAAAAElFTkSuQmCC';
export const getDeletedProfileImage = () => Buffer.from(DELETED_PROFILE_PNG_BASE64, 'base64');

// Waveform voice-note palsu yang masuk akal (deterministik, sama seperti 2.x).
export function buildFakeWaveform(samples = 72, seed = 42) {
  const out = Buffer.alloc(Math.max(8, samples | 0));
  let state = seed >>> 0 || 1;
  for (let i = 0; i < out.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    const wave = 0.55 + 0.45 * Math.sin(i / 3.1);
    out[i] = Math.max(8, Math.min(250, Math.round(((state % 100) / 100) * 255 * wave)));
  }
  return out;
}

// Durasi mengetik yang masuk akal untuk aunuHumanSend (sama seperti 2.x).
export function computeTypingDuration(text, options = {}) {
  const cps = options.cps && options.cps > 0 ? options.cps : 5;
  const minMs = options.minMs ?? 700;
  const maxMs = options.maxMs ?? 8000;
  const base = Math.round(((typeof text === 'string' ? text.length : 0) / cps) * 1000);
  const clamped = Math.min(maxMs, Math.max(minMs, base));
  if (options.jitter === false) return clamped;
  const jittered = Math.round(clamped * (0.8 + Math.random() * 0.4));
  return Math.min(maxMs, Math.max(minMs, jittered));
}

// Nama berkas aset Twemoji untuk satu emoji (aturan penamaan Twemoji:
// U+FE0F dibuang kecuali urutan mengandung ZWJ). Dipakai aunuSendEmojiSticker.
export const TWEMOJI_ASSET_BASE_URL = 'https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/';
export function twemojiFileName(emoji) {
  if (typeof emoji !== 'string' || !emoji.trim()) throw new Error('aunuSendEmojiSticker: emoji tidak boleh kosong');
  const value = emoji.trim();
  if (/\s/u.test(value)) throw new Error('aunuSendEmojiSticker: emoji harus satu urutan emoji (tanpa spasi)');
  const chars = [...value];
  const hasZwj = chars.includes('\u200d');
  const parts = [];
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0xfe0f && !hasZwj) continue;
    parts.push(cp.toString(16));
  }
  if (!parts.length || parts.every((p) => p === '200d' || p === 'fe0f')) {
    throw new Error('aunuSendEmojiSticker: emoji tidak valid (tidak ada codepoint yang bisa dirender)');
  }
  return parts.join('-') + '.png';
}

export default {
  encodeWatermark,
  appendWatermark,
  extractWatermark,
  stripWatermark,
  getDeletedProfileImage,
  buildFakeWaveform,
  computeTypingDuration,
  twemojiFileName,
  TWEMOJI_ASSET_BASE_URL
};

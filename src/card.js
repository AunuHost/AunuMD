// AunuMD • pengirim kartu interaktif (judul + isi + footer + tombol native-flow).
//
// v3: kartu kini berangkat lewat jalur NATIVE library — konten
// { interactive } adalah ContentInput resmi @aunucore/baileys 3.x
// (kind 'interactive'), dan MessagesService menstempel messageSecret +
// node <biz> secara struktural. Workaround rakitan tangan era 2.7.0
// (generateWAMessageFromContent + relayMessage manual) sudah dibuang.
//
// Satu perbedaan katalog v3: InteractiveInput tidak punya header media,
// jadi foto header dikirim sebagai pesan gambar tersendiri tepat sebelum
// kartu (dulu menyatu di header kartu pada 2.x). Disiplin kecepatan era
// 2.x dipertahankan: sumber gambar diselesaikan sekali lalu di-cache
// sebagai Buffer per proses, persiapan dibatasi timeout, dan bila gambar
// gagal/lambat kartu TETAP terkirim tanpa foto.
import { readFile } from 'node:fs/promises';

export const CARD_ENABLED = true;

const ROOT = new URL('../', import.meta.url); // akar paket bot (src/ satu tingkat di bawah)
const imageCache = new Map(); // kunci sumber -> Buffer

export async function resolveImage(input, timeoutMs = 12000) {
  if (!input) return null;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) return input;
  const url = typeof input === 'string' ? input : (typeof input?.url === 'string' ? input.url : null);
  if (!url) return null;
  if (imageCache.has(url)) return imageCache.get(url);
  let buf;
  if (/^https?:\/\//i.test(url)) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`unduh gambar gagal: HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    buf = await readFile(new URL(url.replace(/^\.?\//, ''), ROOT));
  }
  imageCache.set(url, buf);
  return buf;
}

function withTimeout(promise, ms) {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {}); // telan penolakan susulan setelah timeout menang
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`persiapan gambar melewati ${ms}ms`)), ms);
  });
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

// Pemetaan tombol — identik dengan mapCardButton di aunu-experimental library.
function mapCardButton(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.name && typeof b.buttonParamsJson !== 'undefined') {
    return {
      name: b.name,
      buttonParamsJson: typeof b.buttonParamsJson === 'string' ? b.buttonParamsJson : JSON.stringify(b.buttonParamsJson ?? {})
    };
  }
  const display_text = b.displayText || b.text || '';
  switch (b.type) {
    case 'url':
      return { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text, url: b.url || '', merchant_url: b.url || '' }) };
    case 'copy':
      return { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text, id: b.id || 'copy', copy_code: b.copyCode || '' }) };
    case 'call':
      return { name: 'cta_call', buttonParamsJson: JSON.stringify({ display_text, id: b.phoneNumber || '' }) };
    case 'reply':
    default:
      return { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text, id: b.id || display_text }) };
  }
}

export async function sendCard(sock, jid, options = {}) {
  // Foto header: pesan gambar tersendiri sebelum kartu (katalog v3 tidak
  // menyediakan header media pada InteractiveInput). Gagal/lambat tidak
  // pernah menggagalkan kartu.
  if (options.image) {
    const timeoutMs = options.imageTimeoutMs ?? 12000;
    try {
      const buf = await withTimeout(resolveImage(options.image, timeoutMs), timeoutMs);
      if (buf) await sock.sendMessage(jid, { image: buf });
    } catch { /* degradasi anggun: kartu tetap terkirim, tanpa foto */ }
  }
  const buttons = (options.buttons || []).map(mapCardButton).filter(Boolean);
  if (options.likeDislike) {
    buttons.push({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '👍 Suka', id: options.likeId || 'aunu_like' }) });
    buttons.push({ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: '👎 Tidak Suka', id: options.dislikeId || 'aunu_dislike' }) });
  }
  const interactive = {
    header: (options.title || options.subtitle)
      ? { title: options.title || '', subtitle: options.subtitle }
      : undefined,
    body: { text: options.text || '' },
    footer: options.footer ? { text: options.footer } : undefined,
    nativeFlowMessage: { buttons, messageParamsJson: '' }
  };
  return sock.sendMessage(jid, { interactive });
}

export default { sendCard, resolveImage, CARD_ENABLED };

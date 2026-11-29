// AunuMD • penerjemah konten 2.x -> ContentInput v3.
//
// Plugin-plugin AunuMD berbicara dalam bentuk konten gaya 2.x
// ({ text }, { image: Buffer }, { react }, { poll }, ...). Modul ini
// menerjemahkannya menjadi ContentInput v3 (@aunucore/baileys 3.x):
// media diunggah dulu lewat MediaService (v3 hanya menerima deskriptor
// media yang sudah terunggah), kutipan menjadi QuotedRef, dan bentuk
// interaktif dipetakan ke InteractiveInput native v3.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { services } from '@aunucore/baileys';

const { compileRichMessage } = services;
const ROOT = new URL('../../', import.meta.url); // akar paket bot

export async function resolveBytes(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') {
    if (/^https?:\/\//i.test(input)) {
      const res = await fetch(input);
      if (!res.ok) throw new Error(`unduh media gagal: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    return readFile(new URL(input.replace(/^\.?\//, ''), ROOT));
  }
  if (typeof input.url === 'string') {
    const res = await fetch(input.url);
    if (!res.ok) throw new Error(`unduh media gagal: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  if (input.stream) {
    const chunks = [];
    for await (const chunk of input.stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
  return null;
}

export function sniffMimetype(bytes, fallback) {
  if (bytes && bytes.length >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    if (bytes.toString('latin1', 4, 8) === 'ftyp') return 'video/mp4';
    if (bytes.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg; codecs=opus';
    if (bytes.toString('latin1', 0, 4) === '%PDF') return 'application/pdf';
    if (bytes.toString('latin1', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  }
  return fallback;
}

// Kunci pesan gaya 2.x -> MessageKeyInput v3.
export function keyInputFrom(key, fallbackChat) {
  if (!key || typeof key !== 'object') return undefined;
  return {
    chat: key.remoteJid || key.chat || fallbackChat,
    id: key.id,
    ...(key.fromMe !== undefined ? { fromMe: !!key.fromMe } : {}),
    ...(key.participant ? { participant: key.participant } : {})
  };
}

// Pesan mentah (StoredMessage v3) -> QuotedRef v3.
export function quotedRefFrom(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  if (raw.content && typeof raw.content === 'object') {
    // StoredMessage v3: { id, chatId, from, fromMe, content }
    return { id: raw.id, chat: raw.chatId, sender: raw.from, stub: raw.content };
  }
  if (raw.key) {
    // Bentuk kunci 2.x yang diteruskan apa adanya oleh sebagian pemanggil.
    return {
      id: raw.key.id,
      chat: raw.key.remoteJid,
      sender: raw.key.participant || raw.key.remoteJid,
      stub: { text: '' }
    };
  }
  if (raw.id && raw.chat && raw.sender) return raw; // sudah QuotedRef
  return undefined;
}

const MEDIA_KIND = {
  image: { mediaType: 'image', mime: 'image/jpeg' },
  video: { mediaType: 'video', mime: 'video/mp4' },
  audio: { mediaType: 'audio', mime: 'audio/mpeg' },
  document: { mediaType: 'document', mime: 'application/octet-stream' },
  sticker: { mediaType: 'sticker', mime: 'image/webp' }
};

export async function uploadMediaInput(ctx, kind, bytes, extra = {}) {
  const spec = MEDIA_KIND[kind];
  const mediaType = kind === 'audio' && extra.ptt ? 'ptt' : spec.mediaType;
  const up = await ctx.media.uploadMedia(bytes, { mediaType });
  const input = {
    url: up.url,
    ...(up.directPath ? { directPath: up.directPath } : {}),
    mediaKey: up.mediaKey,
    fileSha256: up.fileSha256,
    ...(up.fileEncSha256 ? { fileEncSha256: up.fileEncSha256 } : {}),
    mimetype: extra.mimetype || sniffMimetype(bytes, spec.mime),
    fileLength: extra.fileLength ?? bytes.length
  };
  return input;
}

function mapInteractiveButtons(buttons) {
  const out = [];
  for (const b of buttons || []) {
    if (!b || typeof b !== 'object') continue;
    if (b.name) {
      out.push({ name: b.name, paramsJson: typeof b.paramsJson === 'string' ? b.paramsJson : (b.buttonParamsJson || '{}') });
      continue;
    }
    const display_text = b.displayText || b.text || '';
    if (b.type === 'url') out.push({ name: 'cta_url', paramsJson: JSON.stringify({ display_text, url: b.url || '', merchant_url: b.url || '' }) });
    else if (b.type === 'copy') out.push({ name: 'cta_copy', paramsJson: JSON.stringify({ display_text, id: b.id || 'copy', copy_code: b.copyCode || '' }) });
    else if (b.type === 'call') out.push({ name: 'cta_call', paramsJson: JSON.stringify({ display_text, id: b.phoneNumber || '' }) });
    else out.push({ name: 'quick_reply', paramsJson: JSON.stringify({ display_text, id: b.id || display_text }) });
  }
  return out;
}

function translateInteractive(raw) {
  if (raw.bodyText !== undefined || raw.headerTitle !== undefined) {
    return {
      ...(raw.headerTitle ? { headerTitle: raw.headerTitle } : {}),
      ...(raw.headerSubtitle ? { headerSubtitle: raw.headerSubtitle } : {}),
      ...(raw.bodyText ? { bodyText: raw.bodyText } : {}),
      ...(raw.footerText ? { footerText: raw.footerText } : {}),
      ...(raw.buttons ? { buttons: mapInteractiveButtons(raw.buttons) } : {}),
      ...(raw.messageParamsJson ? { messageParamsJson: raw.messageParamsJson } : {}),
      ...(raw.cards ? { cards: raw.cards.map(translateInteractive) } : {})
    };
  }
  // Bentuk proto 2.x: { header, body, footer, nativeFlowMessage: { buttons } }
  const nf = raw.nativeFlowMessage || {};
  return {
    ...(raw.header?.title ? { headerTitle: raw.header.title } : {}),
    ...(raw.header?.subtitle ? { headerSubtitle: raw.header.subtitle } : {}),
    ...(raw.body?.text ? { bodyText: raw.body.text } : {}),
    ...(raw.footer?.text ? { footerText: raw.footer.text } : {}),
    buttons: mapInteractiveButtons(nf.buttons || raw.buttons || []),
    ...(nf.messageParamsJson ? { messageParamsJson: nf.messageParamsJson } : {})
  };
}

// Terjemahkan satu konten gaya 2.x. Mengembalikan { content, sendOpts }.
export async function translateContent(ctx, jid, content, options = {}) {
  if (!content || typeof content !== 'object') throw new Error('konten pesan tidak valid');
  if (content.spoiler === true) throw new Error('konten spoiler belum didukung library v3 (3.0.1)');
  if (content.groupStatus === true) throw new Error('konten group status belum didukung library v3 (3.0.1)');
  if (options.ephemeralExpiration !== undefined || content.ephemeralExpiration !== undefined) {
    throw new Error('ephemeralExpiration per-pesan belum didukung library v3 (3.0.1)');
  }

  const sendOpts = {};
  if (options.messageId) sendOpts.messageId = options.messageId;
  if (content.viewOnce === true || options.viewOnce === true) sendOpts.viewOnce = 'v2';

  const quoted = options.quotedRef || (options.quoted ? quotedRefFrom(options.quoted) : undefined);
  const mentions = content.mentions || options.mentions || undefined;
  const contextual = {
    ...(mentions ? { mentions } : {}),
    ...(quoted ? { quoted } : {})
  };
  const withCtx = (obj) => ({ ...obj, ...contextual });

  // --- rich HTML (jalur rich.js AunuMD) ---
  if (content.richHtml && typeof content.richHtml === 'object') {
    const { html, title } = content.richHtml;
    const primitives = [];
    if (title) primitives.push({ kind: 'text', text: `> ${title}` });
    primitives.push({ kind: 'html', html: String(html ?? '') });
    const compiled = compileRichMessage(primitives);
    const kind = Object.keys(compiled.content)[0];
    const merged = { [kind]: { ...compiled.content[kind], ...contextual } };
    return { content: merged, sendOpts };
  }

  if (typeof content.text === 'string' && !content.buttons && !content.templateButtons && !content.listMessage && !content.list) {
    if (mentions || quoted) return { content: { extendedText: withCtx({ text: content.text }) }, sendOpts };
    return { content: { text: content.text }, sendOpts };
  }

  if (content.react && typeof content.react === 'object') {
    const key = keyInputFrom(content.react.key, jid);
    return { content: { reaction: { key, text: String(content.react.text ?? '') } }, sendOpts };
  }

  if (content.delete) {
    const key = keyInputFrom(content.delete, jid);
    return { content: { delete: { key } }, sendOpts };
  }

  if (content.poll && typeof content.poll === 'object') {
    const p = content.poll;
    return {
      content: {
        pollCreation: withCtx({
          name: String(p.name ?? ''),
          options: (p.values || []).map(String),
          ...(p.selectableCount !== undefined ? { selectableCount: p.selectableCount } : {})
        })
      },
      sendOpts
    };
  }

  if (content.location && typeof content.location === 'object') {
    const l = content.location;
    return {
      content: {
        location: withCtx({
          latitude: l.degreesLatitude ?? l.latitude ?? 0,
          longitude: l.degreesLongitude ?? l.longitude ?? 0,
          ...(l.name ? { name: l.name } : {}),
          ...(l.address ? { address: l.address } : {}),
          ...(l.caption ? { caption: l.caption } : {})
        })
      },
      sendOpts
    };
  }

  if (content.contacts && typeof content.contacts === 'object') {
    const c = content.contacts;
    const list = (c.contacts || []).map((entry) => ({
      displayName: entry.displayName || entry.name || '',
      vcard: entry.vcard || ''
    }));
    return { content: { contacts: withCtx({ ...(c.displayName ? { displayName: c.displayName } : {}), list }) }, sendOpts };
  }

  if (content.product && typeof content.product === 'object') {
    const p = content.product;
    const product = {
      productId: String(p.productId ?? ''),
      title: String(p.title ?? ''),
      ...(p.description ? { description: p.description } : {}),
      ...(p.currencyCode ? { currencyCode: p.currencyCode } : {}),
      ...(p.priceAmount1000 !== undefined ? { priceAmount1000: p.priceAmount1000 } : {}),
      ...(p.retailerId ? { retailerId: p.retailerId } : {}),
      ...(p.url ? { url: p.url } : {}),
      ...(content.body ? { body: content.body } : {}),
      ...(content.footer ? { footer: content.footer } : {}),
      ...(content.businessOwnerJid ? { businessOwnerJid: content.businessOwnerJid } : {})
    };
    if (p.productImage) {
      const bytes = await resolveBytes(p.productImage);
      if (bytes) product.image = await uploadMediaInput(ctx, 'image', bytes, {});
    }
    return { content: { product: withCtx(product) }, sendOpts };
  }

  if (content.interactive && typeof content.interactive === 'object') {
    return { content: { interactive: withCtx(translateInteractive(content.interactive)) }, sendOpts };
  }

  if (Array.isArray(content.templateButtons)) {
    const buttons = content.templateButtons.map((tb) => {
      if (tb.quickReplyButton) return { name: 'quick_reply', paramsJson: JSON.stringify({ display_text: tb.quickReplyButton.displayText || '', id: tb.quickReplyButton.id || tb.quickReplyButton.displayText || '' }) };
      if (tb.urlButton) return { name: 'cta_url', paramsJson: JSON.stringify({ display_text: tb.urlButton.displayText || '', url: tb.urlButton.url || '', merchant_url: tb.urlButton.url || '' }) };
      if (tb.callButton) return { name: 'cta_call', paramsJson: JSON.stringify({ display_text: tb.callButton.displayText || '', id: tb.callButton.phoneNumber || '' }) };
      return null;
    }).filter(Boolean);
    return {
      content: {
        interactive: withCtx({
          ...(content.text ? { bodyText: content.text } : {}),
          ...(content.footer ? { footerText: content.footer } : {}),
          buttons
        })
      },
      sendOpts
    };
  }

  if (content.buttons && typeof content.buttons === 'object') {
    const b = content.buttons;
    const list = Array.isArray(b) ? b : (b.buttons || []);
    const buttons = list.map((entry) => ({
      buttonId: entry.buttonId || entry.id || '',
      displayText: entry.displayText || entry.buttonText?.displayText || entry.text || ''
    }));
    return {
      content: {
        buttons: withCtx({
          contentText: b.text || b.contentText || content.text || '',
          ...(b.footer || content.footer ? { footerText: b.footer || content.footer } : {}),
          buttons
        })
      },
      sendOpts
    };
  }

  const listRaw = content.listMessage || content.list;
  if (listRaw && typeof listRaw === 'object') {
    const sections = (listRaw.sections || []).map((s) => ({
      ...(s.title ? { title: s.title } : {}),
      rows: (s.rows || []).map((r) => ({
        title: r.title || '',
        ...(r.description ? { description: r.description } : {}),
        rowId: r.rowId || r.id || ''
      }))
    }));
    return {
      content: {
        list: withCtx({
          title: listRaw.title || listRaw.listTitle || '',
          buttonText: listRaw.buttonText || 'Pilih',
          ...(listRaw.description || content.text ? { description: listRaw.description || content.text } : {}),
          ...(listRaw.footerText || content.footer ? { footerText: listRaw.footerText || content.footer } : {}),
          sections
        })
      },
      sendOpts
    };
  }

  if (content.forward && typeof content.forward === 'object') {
    const key = content.forward.key || {};
    const stored = key.id && ctx.messageStore ? ctx.messageStore.get(key.remoteJid || jid, key.id) : undefined;
    if (!stored) throw new Error('pesan yang diteruskan tidak ditemukan di store lokal');
    return { content: { forward: { content: stored.content, ...(content.forward.score !== undefined ? { score: content.forward.score } : {}) } }, sendOpts };
  }

  if (content.album && typeof content.album === 'object') {
    const items = [];
    for (const item of content.album.items || []) {
      const sub = await translateContent(ctx, jid, item, {});
      items.push(sub.content);
    }
    return {
      content: {
        album: withCtx({
          ...(content.album.expectedImageCount !== undefined ? { expectedImageCount: content.album.expectedImageCount } : {}),
          ...(content.album.expectedVideoCount !== undefined ? { expectedVideoCount: content.album.expectedVideoCount } : {}),
          items
        })
      },
      sendOpts
    };
  }

  // --- media ---
  for (const kind of ['image', 'video', 'audio', 'document', 'sticker']) {
    if (content[kind] !== undefined) {
      const bytes = await resolveBytes(content[kind]);
      if (!bytes) throw new Error(`media ${kind} tidak dapat dibaca`);
      const extra = {
        mimetype: content.mimetype,
        ...(content.fileLength !== undefined ? { fileLength: content.fileLength } : {}),
        ...(content.ptt ? { ptt: true } : {})
      };
      const input = await uploadMediaInput(ctx, kind, bytes, extra);
      const payload = { ...input };
      if (content.caption !== undefined && kind !== 'sticker') payload.caption = content.caption;
      if (content.jpegThumbnail) payload.jpegThumbnail = content.jpegThumbnail;
      if (kind === 'video') {
        if (content.seconds !== undefined) payload.seconds = content.seconds;
        if (content.gifPlayback !== undefined) payload.gifPlayback = content.gifPlayback;
        if (content.ptv) payload.ptv = true;
      }
      if (kind === 'audio') {
        if (content.seconds !== undefined) payload.seconds = content.seconds;
        if (content.ptt) payload.ptt = true;
        if (content.waveform) payload.waveform = content.waveform;
      }
      if (kind === 'document') {
        payload.fileName = content.fileName || 'file';
        if (content.pageCount !== undefined) payload.pageCount = content.pageCount;
        if (content.title) payload.title = content.title;
      }
      if (kind === 'sticker') {
        if (content.isAnimated !== undefined) payload.isAnimated = content.isAnimated;
      }
      const wrapped = { [kind]: withCtx(payload) };
      return { content: wrapped, sendOpts };
    }
  }

  if (content.stickerAudio && typeof content.stickerAudio === 'object') {
    const sa = content.stickerAudio;
    const stickerBytes = await resolveBytes(sa.sticker);
    const audioBytes = await resolveBytes(sa.audio);
    if (!stickerBytes || !audioBytes) throw new Error('stickerAudio: media tidak dapat dibaca');
    const sticker = await uploadMediaInput(ctx, 'sticker', stickerBytes, {});
    const audio = await uploadMediaInput(ctx, 'audio', audioBytes, { ...(sa.seconds ? {} : {}) });
    if (sa.seconds !== undefined) audio.seconds = sa.seconds;
    const soundSha256 = createHash('sha256').update(audioBytes).digest('hex');
    return { content: { stickerAudio: { sticker, audio, soundSha256 } }, sendOpts };
  }

  if (content.a2ui !== undefined) {
    const w = content.a2ui;
    return {
      content: {
        a2ui: withCtx({
          data: typeof w === 'string' ? w : JSON.stringify(w),
          ...(content.text ? { text: content.text } : {}),
          ...(content.a2uiType ? { type: content.a2uiType } : {})
        })
      },
      sendOpts
    };
  }

  throw new Error(`bentuk konten belum didukung penerjemah v3: ${Object.keys(content).join(', ')}`);
}

export default { translateContent, resolveBytes, sniffMimetype, keyInputFrom, quotedRefFrom, uploadMediaInput };

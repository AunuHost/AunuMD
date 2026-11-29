// AunuMD • serializer pesan v3: mengubah StoredMessage (pesan terurai
// ContentInput dari MessagesService) menjadi objek m yang nyaman untuk
// plugin — kontrak yang sama seperti serializer 2.x dulu (m.text,
// m.quoted, m.reply, m.react, m.senderAlt, normalisasi LID -> PN).
import config from '../config.js';
import { getSetting } from './database.js';
import { sendRichText } from './rich.js';

// Nama tipe gaya 2.x untuk tiap kind ContentInput v3 — plugin memeriksa
// m.type / m.quoted.type dengan pola seperti .includes('image').
const TYPE_BY_KIND = {
  text: 'conversation',
  extendedText: 'extendedTextMessage',
  image: 'imageMessage',
  video: 'videoMessage',
  audio: 'audioMessage',
  sticker: 'stickerMessage',
  document: 'documentMessage',
  reaction: 'reactionMessage',
  buttonReply: 'buttonsResponseMessage',
  listReply: 'listResponseMessage',
  interactive: 'interactiveMessage',
  pollCreation: 'pollCreationMessage',
  pollResult: 'pollResultMessage',
  album: 'albumMessage',
  contacts: 'contactsArrayMessage',
  location: 'locationMessage',
  product: 'productMessage',
  event: 'eventMessage',
  aiRichResponse: 'richResponseMessage',
  forward: 'forwardMessage',
  a2ui: 'a2uiMessage'
};

const MEDIA_TYPE_BY_KIND = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  document: 'document',
  sticker: 'sticker'
};

export function kindOf(content) {
  if (!content || typeof content !== 'object') return '';
  return Object.keys(content)[0] || '';
}

export function payloadOf(content) {
  const kind = kindOf(content);
  return kind ? content[kind] : undefined;
}

function textFromContent(content) {
  const kind = kindOf(content);
  const payload = payloadOf(content);
  if (kind === 'text') return typeof payload === 'string' ? payload : '';
  if (!payload || typeof payload !== 'object') return '';
  switch (kind) {
    case 'extendedText': return payload.text || '';
    case 'image':
    case 'video':
    case 'document': return payload.caption || '';
    case 'buttonReply': return payload.selectedButtonId || '';
    case 'listReply': return payload.selectedRowId || '';
    case 'aiRichResponse': return payload.text || '';
    case 'location': return payload.caption || '';
    default: return payload.text || payload.caption || '';
  }
}

export function smsg(sock, raw, logger) {
  void logger;
  const content = raw?.content || {};
  const kind = kindOf(content);
  const payload = payloadOf(content) || {};
  const chat = raw?.chatId || '';
  const isGroup = chat.endsWith('@g.us');
  const from = raw?.from || chat;

  const m = {
    raw,
    key: {
      remoteJid: chat,
      fromMe: !!raw?.fromMe,
      id: raw?.id || '',
      ...(isGroup ? { participant: from } : {})
    },
    id: raw?.id || '',
    chat,
    fromMe: !!raw?.fromMe,
    // v3 tidak memaparkan pushName pada StoredMessage — nama pengguna
    // kini hanya terisi dari pesan yang membawa nama di jalur lain.
    pushName: ''
  };
  m.isGroup = isGroup;
  m.sender = isGroup ? from : chat;
  m.senderAlt = (typeof sock?.altFor === 'function' ? sock.altFor(m.sender) : undefined) || null;

  // Normalisasi alamat LID -> PN untuk chat pribadi (tetap berlaku dari
  // era 2.x, terbukti live 26 Nov 2026): rich yang dikirim ke alamat @lid
  // di-echo server tetapi tidak pernah tampil di klien penerima; payload
  // identik ke alamat PN tampil penuh. Selama PN alternatif diketahui
  // dari peta identitas v3, seluruh balasan memakai alamat PN.
  m.chatLid = null;
  if (!m.isGroup && m.chat.endsWith('@lid')) {
    const pn = typeof sock?.altFor === 'function' ? sock.altFor(m.chat) : undefined;
    if (pn && pn.endsWith('@s.whatsapp.net')) {
      m.chatLid = m.chat;
      m.chat = pn;
      m.sender = pn;
      m.senderAlt = pn;
      m.key.remoteJid = pn;
    }
  }

  m.type = TYPE_BY_KIND[kind] || kind || '';
  m.msg = payload;
  m.text = textFromContent(content);
  m.mentionedJid = (payload && typeof payload === 'object' && Array.isArray(payload.mentions)) ? payload.mentions : [];

  const quotedRef = (payload && typeof payload === 'object') ? payload.quoted : undefined;
  if (quotedRef && typeof quotedRef === 'object') {
    const stub = quotedRef.stub;
    const qKind = kindOf(stub);
    const qPayload = payloadOf(stub) || {};
    m.quoted = {
      key: {
        remoteJid: m.chat,
        fromMe: false,
        id: quotedRef.id || '',
        participant: quotedRef.sender || undefined
      },
      sender: quotedRef.sender || '',
      type: TYPE_BY_KIND[qKind] || qKind || '',
      msg: qPayload,
      text: textFromContent(stub),
      download: async () => {
        const mediaType = MEDIA_TYPE_BY_KIND[qKind];
        if (!mediaType || !qPayload || typeof qPayload !== 'object') return null;
        try {
          const bytes = await sock.downloadMedia(qPayload, mediaType);
          return Buffer.from(bytes);
        } catch { return null; }
      }
    };
  } else {
    m.quoted = null;
  }

  // SEMUA balasan teks bot berangkat sebagai rich response (fallback teks polos di dalam sendRichText).
  m.reply = (text) => sendRichText(sock, m.chat, text, { quoted: raw, title: getSetting('botName', config.botName) });
  m.react = (emoji) => sock.sendMessage(m.chat, { react: { text: emoji, key: m.key } });
  return m;
}

export default smsg;

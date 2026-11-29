// AunuMD • fasad soket v3: permukaan gaya 2.x di atas layanan domain v3.
//
// Plugin AunuMD memanggil sock.sendMessage / sock.groupMetadata /
// sock.aunu* — fasad ini menyediakan semuanya di atas @aunucore/baileys
// 3.x (createClient + MessagesService/GroupsService/dll.), termasuk
// porting fitur eksperimental aunu* dari implementasi 2.x. Fitur yang
// memang belum ada di v3 3.0.1 (edit pesan di tempat, spoiler,
// groupStatusMessageV2, vanish ephemeral per-pesan, update profil)
// melempar error yang jelas — tidak pernah gagal diam-diam.
import { services } from '@aunucore/baileys';
import { translateContent, resolveBytes, keyInputFrom, uploadMediaInput } from './translate.js';
import {
  appendWatermark,
  extractWatermark,
  stripWatermark,
  getDeletedProfileImage,
  buildFakeWaveform,
  computeTypingDuration,
  twemojiFileName,
  TWEMOJI_ASSET_BASE_URL
} from './aunu-utils.js';
import { makeSticker } from '../helper.js';

const { compileRichMessage } = services;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const UNSUPPORTED_EDIT = 'fitur edit pesan di tempat belum didukung library v3 (3.0.1)';

export class V3Facade {
  constructor({ client, services: svc, messageStore, config, log }) {
    this.client = client;
    this.messages = svc.messages;
    this.groups = svc.groups;
    this.newsletter = svc.newsletter;
    this.contacts = svc.contacts;
    this.presence = svc.presence;
    this.privacy = svc.privacy;
    this.business = svc.business;
    this.media = svc.media;
    this.chats = svc.chats;
    this.identity = client.session.identity;
    this.messageStore = messageStore;
    this.config = config;
    this.log = log;
    this.ctx = { media: svc.media, messageStore };
    this.connectionState = 'closed';
    this.groupMetaCache = new Map();
    this.scheduled = new Map();
    this.destructs = new Map();
    this.seq = 0;
  }

  get user() {
    const me = this.client.session.creds()?.me;
    if (!me?.id) return undefined;
    return { id: me.id, name: me.name || '', lid: this.identity.lidFor(me.id) };
  }

  altFor(jid) {
    if (!jid || typeof jid !== 'string') return undefined;
    return this.identity.pnFor(jid) || this.identity.lidFor(jid);
  }

  async _sendOptsFor(jid) {
    const opts = {};
    const alt = this.altFor(jid);
    if (alt && alt !== jid) opts.alternateAddress = alt;
    if (typeof jid === 'string' && jid.endsWith('@g.us')) {
      const meta = await this.groupMetadata(jid).catch(() => null);
      if (meta?.participants?.length) opts.groupMembers = meta.participants.map((p) => p.id);
    }
    return opts;
  }

  async _sendDirect(jid, v3content, extraOpts = {}) {
    const opts = { ...(await this._sendOptsFor(jid)), ...extraOpts };
    const stored = await this.messages.send(jid, v3content, opts);
    if (this.config?.debug) {
      try { this.log?.info(`[debug][send] jid=${jid} kind=${Object.keys(v3content)[0]} -> id=${stored.id}`); } catch {}
    }
    return { key: { remoteJid: jid, fromMe: true, id: stored.id }, message: stored.content, status: 1 };
  }

  async sendMessage(jid, content, options = {}) {
    const target = String(jid);
    const { content: v3content, sendOpts } = await translateContent(this.ctx, target, content, options);
    return this._sendDirect(target, v3content, sendOpts);
  }

  async relayMessage() {
    throw new Error('relayMessage mentah tidak tersedia di library v3 — gunakan sendMessage');
  }

  // ---------- grup ----------
  async groupMetadata(jid) {
    const cached = this.groupMetaCache.get(jid);
    if (cached && Date.now() - cached.at < 60000) return cached.meta;
    const meta = await this.groups.getGroupMetadata(jid);
    const adapted = { ...meta, desc: meta.description };
    this.groupMetaCache.set(jid, { at: Date.now(), meta: adapted });
    return adapted;
  }
  async groupParticipantsUpdate(jid, participants, action) {
    return this.groups.participantsUpdate(jid, participants, action);
  }
  async groupSettingUpdate(jid, setting) {
    // Bentuk 2.x memakai string ('announcement' | 'not_announcement' |
    // 'locked' | 'unlocked'); v3 memakai objek { announce?, restrict? }.
    if (typeof setting === 'string') {
      const map = {
        announcement: { announce: true },
        not_announcement: { announce: false },
        locked: { restrict: true },
        unlocked: { restrict: false }
      };
      if (!map[setting]) throw new Error(`groupSettingUpdate: pengaturan tidak dikenal: ${setting}`);
      return this.groups.settingUpdate(jid, map[setting]);
    }
    return this.groups.settingUpdate(jid, setting);
  }
  async groupInviteCode(jid) { return this.groups.inviteCode(jid); }
  async groupRevokeInvite(jid) { return this.groups.revokeInviteCode(jid); }
  async groupAcceptInvite(code) { return this.groups.acceptInvite(code); }
  async groupLeave(jid) { return this.groups.leaveGroup(jid); }
  async groupUpdateSubject(jid, subject) { return this.groups.updateSubject(jid, subject); }
  async groupUpdateDescription(jid, description) { return this.groups.updateDescription(jid, description); }
  async groupFetchAllParticipating() { return this.groups.fetchAllParticipating(); }
  async groupCreate(subject, participants) { return this.groups.createGroup(subject, participants); }

  // ---------- kontak / profil / privasi ----------
  async profilePictureUrl(jid, type = 'preview') { return this.contacts.profilePictureUrl(jid, type); }
  async fetchBlocklist() { return this.contacts.fetchBlocklist(); }
  async updateBlockStatus(jid, action) { return this.contacts.updateBlockStatus(jid, action); }
  async sendPresenceUpdate(type, jid) { return this.presence.sendPresenceUpdate(type, jid); }
  async presenceSubscribe(jid) { return this.presence.presenceSubscribe(jid); }
  async updateProfilePicture() { throw new Error('updateProfilePicture belum didukung library v3 (3.0.1)'); }
  async removeProfilePicture() { throw new Error('removeProfilePicture belum didukung library v3 (3.0.1)'); }
  async updateProfileName() { throw new Error('updateProfileName belum didukung library v3 (3.0.1)'); }
  async updateProfileStatus() { throw new Error('updateProfileStatus belum didukung library v3 (3.0.1)'); }
  async updateMediaMessage() { throw new Error('updateMediaMessage tidak tersedia di library v3'); }

  // ---------- newsletter ----------
  async newsletterMetadata(type, value) {
    // Kontrak 2.x: newsletterMetadata('jid' | 'invite', nilai). v3 hanya
    // menyediakan lookup berdasarkan JID — resolusi kode invite belum
    // ada primitifnya di library 3.0.1.
    if (value === undefined) return this.newsletter.getNewsletterMetadata(type);
    if (type === 'jid') return this.newsletter.getNewsletterMetadata(value);
    throw new Error(`newsletterMetadata('${type}'): resolusi newsletter via kode invite belum didukung library v3 (3.0.1) — gunakan JID newsletter`);
  }
  async newsletterFollow(jid) { return this.newsletter.followNewsletter(jid); }
  async newsletterUnfollow(jid) { return this.newsletter.unfollowNewsletter(jid); }

  // ---------- media ----------
  async waUploadToServer(bytes, options = {}) {
    return this.media.uploadMedia(bytes, { mediaType: options.mediaType || 'image' });
  }
  async downloadMedia(payload, kind) {
    return this.media.downloadMedia({
      ...(payload.url ? { url: payload.url } : {}),
      ...(payload.directPath ? { directPath: payload.directPath } : {}),
      mediaKey: payload.mediaKey,
      mediaType: kind
    });
  }

  async sendSoundSticker(jid, { sticker, audio, seconds } = {}, options = {}) {
    return this.sendMessage(jid, { stickerAudio: { sticker, audio, ...(seconds !== undefined ? { seconds } : {}) } }, options);
  }

  // ---------- aunu*: watermark ----------
  aunuWatermark(text, tag) { return appendWatermark(text, tag); }
  aunuReadWatermark(text) { return extractWatermark(text); }
  aunuStripWatermark(text) { return stripWatermark(text); }

  // ---------- aunu*: human send ----------
  async aunuHumanSend(jid, content, options = {}) {
    if (content && typeof content.text === 'string') {
      try { await this.presence.sendPresenceUpdate('composing', jid); } catch {}
      await delay(computeTypingDuration(content.text, options));
      try { await this.presence.sendPresenceUpdate('paused', jid); } catch {}
    }
    return this.sendMessage(jid, content, options);
  }

  // ---------- aunu*: jadwal & musnah-sendiri (timer di sisi bot) ----------
  aunuSchedule(jid, content, when, options = {}) {
    // Kontrak plugin AunuMD: `when` adalah timestamp absolut (Date.now()+durasi).
    const at = when instanceof Date ? when.getTime() : Number(when);
    const id = `aunu-sched-${++this.seq}`;
    const entry = { jid, at, timer: undefined };
    const fire = () => {
      this.scheduled.delete(id);
      Promise.resolve(this.sendMessage(jid, content, options)).catch((err) => {
        this.log?.warn?.(`aunu: pesan terjadwal gagal terkirim (${id}): ${err.message}`);
      });
    };
    const arm = () => {
      const remaining = at - Date.now();
      entry.timer = remaining > MAX_TIMER_DELAY_MS ? setTimeout(arm, MAX_TIMER_DELAY_MS) : setTimeout(fire, Math.max(0, remaining));
      entry.timer.unref?.();
    };
    arm();
    this.scheduled.set(id, entry);
    return { id, at, cancel: () => this.aunuCancelScheduled(id) };
  }
  aunuCancelScheduled(id) {
    const entry = this.scheduled.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.scheduled.delete(id);
    return true;
  }
  aunuListScheduled() {
    return [...this.scheduled.entries()].map(([id, entry]) => ({ id, jid: entry.jid, at: entry.at }));
  }
  async aunuSelfDestruct(jid, content, seconds, options = {}) {
    const sent = await this.sendMessage(jid, content, options);
    const key = sent?.key;
    if (key?.id) {
      const fireAt = Date.now() + Math.max(0.05, Number(seconds) || 0) * 1000;
      const fire = () => {
        this.destructs.delete(key.id);
        Promise.resolve(this.sendMessage(jid, { delete: key })).catch((err) => {
          this.log?.warn?.(`aunu: hapus musnah-sendiri gagal (${key.id}): ${err.message}`);
        });
      };
      const arm = () => {
        const remaining = fireAt - Date.now();
        const timer = remaining > MAX_TIMER_DELAY_MS ? setTimeout(arm, MAX_TIMER_DELAY_MS) : setTimeout(fire, Math.max(0, remaining));
        timer.unref?.();
        this.destructs.set(key.id, timer);
      };
      arm();
    }
    return sent;
  }
  aunuCancelSelfDestruct(messageId) {
    const timer = this.destructs.get(messageId);
    if (!timer) return false;
    clearTimeout(timer);
    this.destructs.delete(messageId);
    return true;
  }

  // ---------- aunu*: doctor ----------
  aunuDoctor() {
    return {
      experimental: true,
      // v3 tidak mengekspos versi WA terbundel ke host; payloadOptions
      // adalah milik pemanggil. null -> plugin menampilkan '-'.
      bundledWaVersion: null,
      registered: this.client.session.state() === 'registered',
      me: this.user?.id ?? null,
      wsOpen: this.connectionState === 'open',
      lidPairsKnown: this.identity.size ?? null,
      scheduledPending: this.scheduled.size,
      selfDestructPending: this.destructs.size,
      generatedAt: new Date().toISOString()
    };
  }

  // ---------- aunu*: kartu (jembatan ke src/card.js) ----------
  async aunuCard(jid, options = {}) {
    const { sendCard } = await import('../card.js');
    return sendCard(this, jid, options);
  }
  async aunuPromoCode(jid, options = {}) {
    if (!options.code) throw new Error('aunuPromoCode: options.code wajib diisi');
    const code = String(options.code);
    const text = options.text ?? `Kode promo untukmu:\n\n*${code}*\n\nKetuk tombol di bawah untuk menyalin kode.`;
    return this.aunuCard(jid, {
      title: options.title ?? '🎁 Kode Promo',
      subtitle: options.subtitle,
      text,
      footer: options.footer,
      image: options.image,
      buttons: [
        { type: 'copy', displayText: options.buttonText ?? '📋 Salin Kode', id: 'aunu_copy_code', copyCode: code },
        ...(options.buttons || [])
      ]
    });
  }

  // ---------- aunu*: kutipan rekayasa ----------
  async aunuFakeQuote(jid, content, quote = {}, options = {}) {
    const quotedRef = {
      id: quote.id || `AUNU${Math.random().toString(16).slice(2, 14).toUpperCase()}`,
      chat: jid,
      sender: quote.from || jid,
      stub: { text: quote.text || '' }
    };
    return this.sendMessage(jid, content, { ...options, quotedRef });
  }

  // ---------- aunu*: reaksi ----------
  async aunuWordReact(jid, key, text) {
    if (!text || typeof text !== 'string') throw new Error('aunuWordReact: teks reaksi wajib diisi');
    return this.sendMessage(jid, { react: { text, key } });
  }
  async aunuReactSequence(jid, key, emojis, options = {}) {
    const intervalMs = options.intervalMs ?? 800;
    const list = Array.isArray(emojis) ? emojis : [emojis];
    let n = 0;
    for (const emoji of list) {
      if (n > 0 && intervalMs > 0) await delay(intervalMs);
      await this.sendMessage(jid, { react: { text: emoji, key } });
      n += 1;
    }
    return n;
  }

  // ---------- aunu*: status & teks samping ----------
  async aunuPostStatus(text) {
    // Warna latar/font status teks belum ada padanannya di ContentInput v3;
    // status tetap terkirim sebagai teks biasa ke status@broadcast.
    return this.sendMessage('status@broadcast', { text: String(text ?? '') });
  }
  async aunuSideText(jid, options = {}) {
    const { text, title, name, body, url } = options;
    if (!text) throw new Error('aunuSideText: options.text wajib diisi');
    let thumbnail;
    if (options.deletedProfile) thumbnail = getDeletedProfileImage();
    else if (Buffer.isBuffer(options.image)) thumbnail = options.image;
    else if (options.profileOf) {
      try {
        const ppUrl = await this.profilePictureUrl(options.profileOf, 'image');
        if (ppUrl) thumbnail = Buffer.from(await (await fetch(ppUrl)).arrayBuffer());
      } catch {}
    } else if (options.image?.url) {
      try { thumbnail = Buffer.from(await (await fetch(options.image.url)).arrayBuffer()); } catch {}
    }
    const content = {
      extendedText: {
        text,
        title: title ?? name ?? '',
        description: body ?? text,
        ...(thumbnail ? { jpegThumbnail: thumbnail } : {}),
        ...(url ? { matchedText: url } : {})
      }
    };
    return this._sendDirect(jid, content);
  }

  // ---------- aunu*: mention hantu & forward palsu ----------
  async aunuGhostMention(jid, content, options = {}) {
    if (!String(jid).endsWith('@g.us')) throw new Error('aunuGhostMention: jid harus JID grup');
    const metadata = await this.groupMetadata(jid);
    const ids = (metadata?.participants || []).map((p) => p?.id).filter(Boolean);
    const mentions = [...new Set([...(content?.mentions || []), ...ids])];
    return this.sendMessage(jid, { ...content, mentions }, options);
  }
  async aunuFakeForward(jid, content, options = {}) {
    // Atribusi channel (forwardedNewsletterMessageInfo) belum ada di
    // ForwardInput v3 — yang terkirim adalah tampilan terusan + skornya.
    const innerText = typeof content?.text === 'string' ? content.text : '';
    return this._sendDirect(jid, {
      forward: { content: { text: innerText }, score: options.score ?? 999 }
    });
  }

  // ---------- aunu*: media rekayasa ----------
  async aunuTrapImage(jid, options = {}) {
    if (!options.image) throw new Error('aunuTrapImage: options.image wajib diisi');
    const decoy = options.thumbnail ?? options.decoy;
    if (!decoy) throw new Error('aunuTrapImage: options.thumbnail (decoy) wajib diisi');
    const bytes = await resolveBytes(options.image);
    const input = await uploadMediaInput(this.ctx, 'image', bytes, {});
    input.jpegThumbnail = Buffer.isBuffer(decoy) ? decoy : await resolveBytes(decoy);
    if (options.caption != null) input.caption = options.caption;
    return this._sendDirect(jid, { image: input }, options.viewOnce ? { viewOnce: 'v2' } : {});
  }
  async aunuFakeVN(jid, options = {}) {
    if (!options.audio) throw new Error('aunuFakeVN: options.audio wajib diisi');
    const bytes = await resolveBytes(options.audio);
    const input = await uploadMediaInput(this.ctx, 'audio', bytes, { ptt: true });
    input.ptt = true;
    input.seconds = options.seconds ?? 3600;
    input.waveform = options.waveform ?? buildFakeWaveform(options.waveformSamples ?? 72);
    return this._sendDirect(jid, { audio: input });
  }
  async aunuFakeDoc(jid, options = {}) {
    if (!options.document) throw new Error('aunuFakeDoc: options.document wajib diisi');
    const bytes = await resolveBytes(options.document);
    const input = await uploadMediaInput(this.ctx, 'document', bytes, { mimetype: options.mimetype });
    input.fileLength = options.fakeSizeBytes ?? 2147483648;
    const doc = {
      ...input,
      fileName: options.fileName || 'file',
      pageCount: options.fakePages ?? 9999,
      ...(options.caption != null ? { caption: options.caption } : {}),
      ...(options.thumbnail ? { jpegThumbnail: options.thumbnail } : {})
    };
    return this._sendDirect(jid, { document: doc });
  }
  async aunuFakeVideo(jid, options = {}) {
    if (!options.video) throw new Error('aunuFakeVideo: options.video wajib diisi');
    const bytes = await resolveBytes(options.video);
    const input = await uploadMediaInput(this.ctx, 'video', bytes, {});
    input.seconds = options.fakeSeconds ?? 3600;
    if (options.thumbnail) input.jpegThumbnail = options.thumbnail;
    if (options.caption != null) input.caption = options.caption;
    if (options.gifPlayback != null) input.gifPlayback = options.gifPlayback;
    return this._sendDirect(jid, { video: input }, options.viewOnce ? { viewOnce: 'v2' } : {});
  }
  async aunuFakeLocation(jid, options = {}) {
    return this.sendMessage(jid, {
      location: {
        degreesLatitude: options.lat ?? -6.175392,
        degreesLongitude: options.lng ?? 106.827153,
        name: options.name ?? 'Monas, Jakarta',
        address: options.address ?? 'Gambir, Jakarta Pusat',
        ...(options.comment != null ? { caption: options.comment } : {})
      }
    });
  }
  async aunuFakeAlbum(jid, options = {}) {
    const items = options.items || [];
    const translated = [];
    for (const item of items) {
      const bytes = Buffer.isBuffer(item) || item instanceof Uint8Array ? item : item?.image || item?.video;
      const buf = await resolveBytes(bytes);
      if (buf) translated.push({ image: buf });
    }
    const content = {
      album: {
        expectedImageCount: options.fakeImageCount ?? translated.length,
        expectedVideoCount: options.fakeVideoCount ?? 0,
        items: translated
      }
    };
    const header = await this.sendMessage(jid, content);
    return { header, children: translated };
  }

  // ---------- aunu*: pesan hantu ----------
  async aunuGhostMessage(jid, options = {}) {
    let text = '​'.repeat(Math.max(1, options.count ?? 3));
    if (options.tag) text = appendWatermark(text, options.tag);
    return this.sendMessage(jid, { text }, options.messageOptions || {});
  }

  // ---------- aunu*: kartu personal ----------
  async aunuPersonalCard(jid, targetJid, options = {}) {
    const pn = String(targetJid).endsWith('@lid') ? (this.identity.pnFor(targetJid) || targetJid) : targetJid;
    const number = pn.split('@')[0].split(':')[0];
    let name = number;
    if (typeof options.getName === 'function') name = (await options.getName(targetJid)) || number;
    const template = options.text || 'Hai {mention} 👋';
    let caption = template
      .replaceAll('{name}', name)
      .replaceAll('{number}', number)
      .replaceAll('{mention}', '@' + number)
      .replaceAll('{jid}', targetJid);
    if (!caption.includes('@' + number)) caption += ' @' + number;
    let ppUrl;
    try { ppUrl = await this.profilePictureUrl(pn, 'image'); } catch { ppUrl = undefined; }
    const content = ppUrl
      ? { image: { url: ppUrl }, caption, mentions: [targetJid] }
      : options.fallbackImage
        ? { image: Buffer.isBuffer(options.fallbackImage) ? options.fallbackImage : { url: options.fallbackImage }, caption, mentions: [targetJid] }
        : { text: caption, mentions: [targetJid] };
    return this.sendMessage(jid || pn, content, options.messageOptions || {});
  }
  async aunuPersonalTagAll(groupJid, options = {}) {
    const metadata = await this.groupMetadata(groupJid);
    const all = metadata?.participants || [];
    const participants = all.slice(0, options.maxMembers ?? 30);
    const template = options.text || 'Hai {mention} 👋';
    const delayMs = options.delayMs ?? 1500;
    const results = { total: all.length, sent: 0, failed: [], skipped: all.length - participants.length };
    let first = true;
    for (const participant of participants) {
      if (!participant || typeof participant !== 'object' || !participant.id) continue;
      const pid = participant.id;
      if (!first && delayMs > 0) await delay(delayMs);
      first = false;
      try {
        const pn = String(pid).endsWith('@lid') ? (this.identity.pnFor(pid) || pid) : pid;
        const number = pn.split('@')[0].split(':')[0];
        // Teks @ yang tampak dibangun dari JID yang di-mention (pid) —
        // di grup mode-LID, memakai nomor PN membuat sorotan tidak tampil (pelajaran 2.x B10).
        const mentionText = '@' + pid.split('@')[0].split(':')[0];
        let name = number;
        if (typeof options.getName === 'function') name = (await options.getName(pid)) || number;
        let caption = template
          .replaceAll('{name}', name)
          .replaceAll('{number}', number)
          .replaceAll('{mention}', mentionText)
          .replaceAll('{jid}', pid);
        if (!caption.includes(mentionText)) caption += ' ' + mentionText;
        let ppUrl;
        try { ppUrl = await this.profilePictureUrl(pn, 'image'); } catch { ppUrl = undefined; }
        const content = ppUrl
          ? { image: { url: ppUrl }, caption, mentions: [pid] }
          : options.fallbackImage
            ? { image: Buffer.isBuffer(options.fallbackImage) ? options.fallbackImage : { url: options.fallbackImage }, caption, mentions: [pid] }
            : { text: caption, mentions: [pid] };
        await this.sendMessage(options.dm ? pn : groupJid, content, options.messageOptions || {});
        results.sent += 1;
      } catch (err) {
        results.failed.push({ jid: pid, error: String(err?.message || err) });
      }
    }
    return results;
  }

  // ---------- aunu*: bot steps (rich; edit di tempat belum ada di v3) ----------
  async aunuBotSteps(jid, first = {}, options = {}) {
    void options;
    const steps = [];
    const toStep = (input = {}) => ({
      title: String(input.title ?? ''),
      body: String(input.body ?? ''),
      status: input.disabled ? 'FINISHED' : (typeof input.status === 'string' ? input.status.toUpperCase() : 'EXECUTING'),
      sections: Array.isArray(input.sections) ? input.sections.map((x) => ({ title: String(x?.title ?? ''), body: String(x?.body ?? '') })) : []
    });
    steps.push(toStep(first));
    let description = first.description || first.title || '';
    let text = first.text;
    const renderContent = () => {
      const visible = text ?? steps[steps.length - 1]?.title ?? description;
      const items = steps.map((s) => {
        const icon = s.status === 'FINISHED' ? '✅' : '⏳';
        const secs = s.sections.map((x) => `<br>• <b>${x.title}</b>: ${x.body}`).join('');
        return `<p>${icon} <b>${s.title}</b>${s.body ? `<br>${s.body}` : ''}${secs}</p>`;
      }).join('');
      const compiled = compileRichMessage([
        { kind: 'text', text: String(visible ?? '') },
        { kind: 'html', html: `<div>${items}</div>` }
      ]);
      return compiled.content;
    };
    const sent = await this._sendDirect(jid, renderContent());
    const self = this;
    const handle = {
      key: sent.key,
      message: sent,
      steps,
      // v3 3.0.1 belum menyediakan jalur kirim edit pesan — langkah
      // berikutnya dikirim sebagai pesan rich BARU (status langkah
      // tetap akurat, hanya tidak menimpa pesan lama).
      update: async () => self._sendDirect(jid, renderContent()),
      step: async (next = {}) => {
        for (const x of steps) if (x.status === 'EXECUTING' || x.status === 'PLANNED') x.status = 'FINISHED';
        steps.push(toStep(next));
        text = next.text;
        if (next.description) description = next.description;
        return handle.update();
      },
      done: async (last) => {
        for (const x of steps) x.status = 'FINISHED';
        if (typeof last === 'string') text = last;
        else if (last && typeof last === 'object') {
          if (last.title !== undefined || last.body !== undefined) steps.push(toStep({ ...last, disabled: true }));
          if (last.description) description = last.description;
          text = last.text;
        }
        return handle.update();
      }
    };
    handle.finish = handle.done;
    return handle;
  }

  // ---------- aunu*: stiker emoji ----------
  async aunuSendEmojiSticker(jid, emoji, options = {}) {
    const fileName = twemojiFileName(emoji);
    const base = typeof options.assetBaseUrl === 'string' && options.assetBaseUrl.trim() ? options.assetBaseUrl.trim() : TWEMOJI_ASSET_BASE_URL;
    const url = (base.endsWith('/') ? base : base + '/') + fileName;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`aunuSendEmojiSticker: unduh aset emoji gagal HTTP ${res.status}`);
    const png = Buffer.from(await res.arrayBuffer());
    if (!png.length) throw new Error('aunuSendEmojiSticker: aset emoji kosong');
    const webp = await makeSticker(png);
    const sendOptions = { ...(options.messageOptions || {}) };
    if (options.quoted !== undefined) sendOptions.quoted = options.quoted;
    return this.sendMessage(jid, { sticker: webp }, sendOptions);
  }

  // ---------- aunu*: A2UI ----------
  async aunuSendA2UI(jid, widget, options = {}) {
    return this.sendMessage(jid, {
      a2ui: widget,
      ...(options.text != null ? { text: options.text } : {}),
      ...(options.type != null ? { a2uiType: options.type } : {})
    }, options.messageOptions || {});
  }

  // ---------- belum didukung v3 3.0.1 ----------
  async aunuTypewriter() { throw new Error(`aunuTypewriter: ${UNSUPPORTED_EDIT}`); }
  async aunuSendSpoiler() { throw new Error('aunuSendSpoiler: pembungkus spoilerMessage belum didukung library v3 (3.0.1)'); }
  async aunuSendGroupStatus() { throw new Error('aunuSendGroupStatus: pembungkus groupStatusMessageV2 belum didukung library v3 (3.0.1)'); }
  async aunuVanish() { throw new Error('aunuVanish: ephemeral per-pesan belum didukung library v3 (3.0.1)'); }

  dispose() {
    for (const entry of this.scheduled.values()) clearTimeout(entry.timer);
    this.scheduled.clear();
    for (const timer of this.destructs.values()) clearTimeout(timer);
    this.destructs.clear();
  }
}

export default { V3Facade };

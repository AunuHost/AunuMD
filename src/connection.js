// AunuMD • koneksi WhatsApp v3: createClient + layanan domain di atas
// store berkas persisten, dengan konversi sesi format lama secara
// otomatis pada boot pertama (converter bawaan library — sesi yang
// sehat berpindah TANPA pairing ulang).
//
// Pairing TIDAK PERNAH boleh membunuh proses: koneksi dijalankan lewat
// client v3 (reconnect internal library), dan jalur pairing hanya
// menjadi cadangan bila tidak ada sesi yang bisa dikonversi.
import { existsSync, cpSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createClient,
  EngineSignalProvider,
  TypedBus,
  ServiceHost,
  services,
  convertLegacyAuthState,
  applyMigration
} from '@aunucore/baileys';
import config from '../config.js';
import { handleMessage, handleParticipants, effectiveConfig } from './handler.js';
import { FileCredsStore, FileSignalStore } from './v3/stores.js';
import { V3Facade } from './v3/facade.js';

const {
  MessagesService,
  MemoryMessageStore,
  GroupsService,
  NewsletterService,
  ContactsService,
  PresenceService,
  PrivacyService,
  BusinessService,
  ChatsService,
  MediaService,
  ClientEventBridge
} = services;

const WA_URL = 'wss://web.whatsapp.com/ws/chat';
let active = null;

// --- Salinan sesi lama ternormalisasi (cadangan konversi bad-creds) ---
// Mengubah rekursif setiap {type:'Buffer', data:'<base64>'} menjadi
// {type:'Buffer', data:[<byte>, ...]} di semua berkas .json pada salinan
// folder sesi. Bentuk array byte adalah salah satu bentuk yang diterima
// converter v3; bentuk string base64 (tulisan store 2.x) tidak.
const normalizeBufferJson = (value) => {
  if (Array.isArray(value)) return value.map(normalizeBufferJson);
  if (value && typeof value === 'object') {
    if (value.type === 'Buffer' && typeof value.data === 'string') {
      return { type: 'Buffer', data: [...Buffer.from(value.data, 'base64')] };
    }
    for (const k of Object.keys(value)) value[k] = normalizeBufferJson(value[k]);
    return value;
  }
  return value;
};

export const buildNormalizedLegacyCopy = (legacyDir, normDir) => {
  rmSync(normDir, { recursive: true, force: true });
  cpSync(legacyDir, normDir, { recursive: true });
  for (const f of readdirSync(normDir)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(normDir, f);
    try {
      const obj = JSON.parse(readFileSync(p, 'utf8'));
      writeFileSync(p, JSON.stringify(normalizeBufferJson(obj)));
    } catch { /* berkas non-JSON murni: biarkan apa adanya */ }
  }
};

// --- Workaround HB-608 (LOW-MEDIUM, terverifikasi run heartbeat 1490) ---
// Converter migrasi v3 (3.0.1) menyimpan signed pre-key hasil konversi
// dalam bentuk 32-byte mentah, padahal provider menuntut public key
// 33-byte ber-prefix 0x05. Akibatnya ownPreKeyBundle selalu melempar
// `signal/corrupt-signed-pre-key` pada store hasil migrasi — klien mencapai
// `registered`, tapi upload/rotasi signed pre-key gagal permanen di setiap
// pass (hanya dilaporkan lewat event `prekeys.upload` failed, tidak throw).
// Peer baru hanya bisa menghubungi bot selama server masih memegang bundle
// lama pendahulu. Workaround terverifikasi: generate ulang signed pre-key
// (provider menstempelnya dalam bentuk yang benar + menyimpannya) sebelum
// upload pertama. Fix permanen (prefix 0x05 di applyMigration converter)
// mengantre batch fix library berikutnya — BUKAN di batch yang sedang
// berjalan; jangan menunggu itu. Pemeriksaan ini idempotent dan berjalan
// di setiap boot, jadi store yang sudah terlanjur terkonversi oleh build
// sebelum fix ini pun ikut sembuh.
export async function repairConvertedSignedPreKey(signalProvider, signalStore, log) {
  let current;
  try {
    current = await signalStore.loadSignedPreKey();
  } catch {
    return;
  }
  if (!current) return; // belum ada record: ensureIdentity akan bootstrap sendiri
  const pub = current.keyPair?.publicKey;
  const ok = pub instanceof Uint8Array && pub.byteLength === 33 && pub[0] === 0x05;
  if (ok) return;
  const keyId = Number.isInteger(current.keyId) ? current.keyId : 1;
  try {
    const fresh = await signalProvider.generateSignedPreKey(keyId);
    if (typeof signalStore.flushNow === 'function') signalStore.flushNow();
    log.success(`HB-608: signed pre-key hasil konversi digenerate ulang (keyId ${fresh.keyId}, public key ${fresh.keyPair.publicKey.byteLength} byte) — bundle siap di-upload.`);
  } catch (e) {
    log.error(`HB-608: generate ulang signed pre-key GAGAL (${e.code || e.message}) — upload bundle akan gagal sampai library diperbaiki; sesi tetap terdaftar.`);
  }
}

// --- Pairing segar (jalur pemulihan resmi, panduan migrasi Bagian 5) ---
// Dipakai hanya bila tidak ada sesi yang bisa dikonversi (store v3 kosong
// dan tidak ada sesi lama): klien dengan store kosong + connect() masuk
// keadaan 'awaiting-code', lalu kode diminta SEKALI lewat
// client.requestPairingCode. Penjaga ganda: flag modul ini + guard
// 'pending' bawaan PairingCodeManager — dua permintaan bersamaan akan
// membuat kode pertama yatim (HB-628), jadi jangan pernah memanggilnya
// dari dua tempat. Kegagalan TIDAK diulang otomatis: server menerapkan
// rate-limit pairing dan library pun tidak me-retry lapisan ini.
let pairingRequested = false;
async function requestPairingCodeOnce(client, log) {
  if (pairingRequested) return;
  pairingRequested = true;
  try {
    const code = await client.requestPairingCode(config.botNumber, config.pairingCode || undefined);
    log.success('==============================================');
    log.success(`KODE PAIRING: ${code}`);
    log.success('Masukkan di WhatsApp nomor bot: Setelan > Perangkat tertaut > Tautkan dengan nomor telepon.');
    log.success('==============================================');
  } catch (e) {
    const pending = e?.name === 'PairingConflictError' || e?.details?.reason === 'pending' || /already pending/i.test(e?.message || '');
    if (pending) {
      log.info('Permintaan kode pairing sudah tertunda — pakai kode yang sudah diterbitkan server.');
    } else {
      pairingRequested = false; // kegagalan sebelum pending terbentuk: restart proses boleh mencoba lagi
      log.error(`Minta kode pairing GAGAL (${e?.code || e?.message}). Tidak diulang otomatis (rate-limit server); perbaiki penyebabnya lalu restart proses.`);
    }
  }
}

export async function startConnection(log) {
  if (active) {
    try { active.facade.dispose(); } catch {}
    try { await active.client.end(); } catch {}
    active = null;
  }

  const legacyDir = path.resolve(config.sessionName);
  const v3Dir = path.resolve(config.sessionV3Name || 'session-v3');
  const credsStore = new FileCredsStore(v3Dir);
  const signalStore = new FileSignalStore(v3Dir);
  const signalProvider = new EngineSignalProvider(signalStore);
  const client = createClient({
    url: WA_URL,
    credsStore,
    signalProvider,
    pairingMode: 'code',
    reconnect: { enabled: true }
  });

  // --- Konversi sesi lama (sekali saja, sebelum connect) ---
  const existing = await credsStore.load();
  if (!existing && existsSync(path.join(legacyDir, 'creds.json'))) {
    try {
      log.info('Sesi format lama ditemukan — menjalankan konversi ke format v3…');
      let result;
      try {
        result = await convertLegacyAuthState(legacyDir);
      } catch (e) {
        // Workaround celah converter 3.0.1 (terverifikasi live 29 Nov 2026
        // di VPS hermes-wb): bytesFromJsonValue converter hanya menerima
        // Buffer-JSON dengan `data` berupa array byte, sedangkan store
        // berkas 2.x (enkoding BufferJSON upstream) menulis `data` sebagai
        // STRING base64 — konversi sesi ASLI mana pun gagal bad-creds pada
        // field pertama (signedIdentityKey). Obat sisi bot: buat salinan
        // folder sesi dengan enkoding dinormalisasi ke array byte, lalu
        // konversi dari salinan itu. Folder sesi asli TIDAK disentuh.
        if (e?.code !== 'migration/bad-creds') throw e;
        log.warn('Converter menolak enkoding sesi lama (bad-creds) — menyiapkan salinan ternormalisasi (Buffer-JSON base64 → array byte)…');
        const normDir = `${legacyDir}-normalized`;
        buildNormalizedLegacyCopy(legacyDir, normDir);
        result = await convertLegacyAuthState(normDir);
        log.info('Konversi dari salinan ternormalisasi diterima converter.');
      }
      for (const entry of result.report) {
        if (entry.status !== 'moved') {
          log.warn(`  konversi ${entry.component}: ${entry.status}${entry.detail ? ` — ${entry.detail}` : ''}`);
        }
      }
      const summary = await applyMigration(result, {
        credsStore,
        signalStore,
        identityMap: client.session.identity
      });
      signalStore.flushNow();
      log.success(`Konversi sesi selesai: ${JSON.stringify(summary)}`);
    } catch (e) {
      log.error(`Konversi sesi GAGAL (${e.code || e.message}). Bot lanjut dengan store v3 kosong — pairing baru mungkin diperlukan. Folder sesi lama TIDAK dihapus.`);
    }
  }

  // --- Layanan domain ---
  const serviceBus = new TypedBus();
  const msgBus = new TypedBus();
  const messageStore = new MemoryMessageStore();
  const svc = {
    messages: new MessagesService(client.session, msgBus, { store: messageStore }),
    groups: new GroupsService(client.session, serviceBus),
    newsletter: new NewsletterService(client.session, serviceBus),
    contacts: new ContactsService(client.session, serviceBus),
    presence: new PresenceService(client.session, serviceBus),
    privacy: new PrivacyService(client.session, serviceBus),
    business: new BusinessService(client.session, serviceBus),
    chats: new ChatsService(client.session, serviceBus),
    media: new MediaService(client.session, serviceBus)
  };
  const facade = new V3Facade({ client, services: svc, messageStore, config, log });

  const host = new ServiceHost();
  host.register(new ClientEventBridge(client.events, serviceBus));
  for (const s of Object.values(svc)) host.register(s);
  const faults = await host.startAll();
  for (const f of faults) {
    log.error(`Layanan ${f.service} gagal start (${f.phase}): ${f.error?.message || f.error}`);
  }

  // --- Peristiwa ---
  client.events.on('connection', ({ state, reason }) => {
    facade.connectionState = state;
    if (state === 'open') {
      log.success(`Terhubung sebagai ${facade.user?.id || ''} — ${effectiveConfig().botName} siap.`);
    } else if (state === 'closed') {
      log.warn(`Koneksi tertutup${reason ? `: ${reason}` : ''}.`);
    } else {
      log.info(`Koneksi: ${state}${reason ? ` (${reason})` : ''}`);
    }
  });
  client.events.on('pairingState', ({ from, to }) => log.info(`Pairing: ${from} -> ${to}`));
  client.events.on('pairingCode', ({ code }) => {
    log.success(`Kode pairing: ${code}`);
    log.info('Hubungkan lewat WhatsApp di HP bot: Setelan > Perangkat tertaut > Tautkan dengan nomor telepon.');
  });
  client.events.on('qr', () => {
    log.info('Tantangan QR pairing diterbitkan server — bot ini memakai jalur kode; kode tampil di log begitu diterbitkan.');
  });

  msgBus.on('messages.upsert', ({ message }) => {
    if (!message) return;
    if (config.debug && message.fromMe) {
      try { log.info(`[debug][upsert] id=${message.id} kind=${Object.keys(message.content || {})[0] || '?'}`); } catch {}
    }
    handleMessage(facade, message, log).catch((e) => log.error(`handler: ${e.message}`));
  });
  msgBus.on('messages.decrypt-failure', ({ chatId, id, code }) => {
    log.warn(`Decrypt failure [${code || 'unknown'}] dari ${chatId || '?'} (pesan ${id || '?'})`);
  });
  serviceBus.on('group-participants.update', (event) => {
    handleParticipants(facade, event, log).catch(() => {});
  });

  // Perbaiki signed pre-key hasil konversi (HB-608) sebelum connect —
  // upload bundle pertama terjadi setelah connect, dan record mentah
  // 32-byte dari converter akan menggagalkannya secara permanen.
  await repairConvertedSignedPreKey(signalProvider, signalStore, log);

  await client.connect();

  const state = client.session.state();
  if (state !== 'registered') {
    if (config.botNumber) {
      log.warn(`Sesi belum terdaftar (state: ${state}) — tidak ada sesi lama yang dikonversi; meminta kode pairing untuk ${config.botNumber}…`);
      await requestPairingCodeOnce(client, log);
    } else {
      log.warn(`Sesi belum terdaftar (state: ${state}) dan config.botNumber kosong — pairing tidak dapat diminta. Isi botNumber di config untuk pairing segar, atau sediakan sesi lama untuk dikonversi.`);
    }
  }

  active = { client, facade, host };
  return facade;
}

export default { startConnection };

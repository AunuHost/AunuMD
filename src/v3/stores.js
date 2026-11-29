// AunuMD • store persisten v3: FileCredsStore + FileSignalStore.
//
// Library v3 (@aunucore/baileys 3.x) hanya membawa store in-memory —
// persistensi adalah tanggung jawab host. File ini mengimplementasikan
// kontrak CredsStore (+ PairingWindowStore) dan SignalStore di atas
// berkas JSON dengan penulisan atomik (tmp + rename), supaya sesi hasil
// konversi dari format lama bertahan lintas restart TANPA pairing ulang.
//
// Codec JSON: Uint8Array/Buffer <-> { $u8: '<base64>' } secara rekursif.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function encodeValue(value) {
  if (value instanceof Uint8Array) return { $u8: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeValue(v);
    return out;
  }
  return value;
}

export function decodeValue(value) {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value.$u8 === 'string') return Buffer.from(value.$u8, 'base64');
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeValue(v);
    return out;
  }
  return value;
}

function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(encodeValue(data)));
  renameSync(tmp, file);
}

function readJson(file) {
  if (!existsSync(file)) return undefined;
  try {
    return decodeValue(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

export class FileCredsStore {
  constructor(dir) {
    this.credsFile = path.join(dir, 'creds.json');
    this.windowFile = path.join(dir, 'pairing-window.json');
    this.cached = undefined;
    this.loaded = false;
  }

  async load() {
    if (!this.loaded) {
      this.cached = readJson(this.credsFile);
      this.loaded = true;
    }
    return this.cached;
  }

  async save(creds) {
    this.cached = creds;
    this.loaded = true;
    writeJsonAtomic(this.credsFile, creds);
  }

  async clear() {
    this.cached = undefined;
    this.loaded = true;
    try { rmSync(this.credsFile, { force: true }); } catch {}
  }

  async loadPairingWindow() {
    return readJson(this.windowFile);
  }

  async savePairingWindow(window) {
    writeJsonAtomic(this.windowFile, window);
  }

  async clearPairingWindow() {
    try { rmSync(this.windowFile, { force: true }); } catch {}
  }
}

// SignalStore v3: koleksi per entitas disimpan sebagai satu berkas JSON.
// Status dimuat malas ke memori; setiap mutasi menjadwalkan flush
// (debounce 200ms) — cukup untuk laju pesan bot personal, dan sesi
// Signal punya toleransi pemulihan lewat retry receipt bila proses mati
// di tengah jeda flush.
export class FileSignalStore {
  constructor(dir) {
    this.file = path.join(dir, 'signal.json');
    this.data = undefined;
    this.dirty = false;
    this.flushTimer = null;
  }

  ensureLoaded() {
    if (this.data === undefined) {
      this.data = readJson(this.file) || {};
      for (const k of ['preKeys', 'signedPreKeys', 'sessions', 'peerIdentities', 'senderKeyStates']) {
        if (!this.data[k] || typeof this.data[k] !== 'object') this.data[k] = {};
      }
    }
    return this.data;
  }

  scheduleFlush() {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.dirty) {
        this.dirty = false;
        try { writeJsonAtomic(this.file, this.ensureLoaded()); } catch {}
      }
    }, 200);
    this.flushTimer.unref?.();
  }

  flushNow() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.dirty) {
      this.dirty = false;
      try { writeJsonAtomic(this.file, this.ensureLoaded()); } catch {}
    }
  }

  async loadIdentity() { return this.ensureLoaded().identity; }
  async saveIdentity(identity) { this.ensureLoaded().identity = identity; this.scheduleFlush(); }
  async loadRegistrationId() { return this.ensureLoaded().registrationId; }
  async saveRegistrationId(id) { this.ensureLoaded().registrationId = id; this.scheduleFlush(); }

  async loadPreKey(keyId) { return this.ensureLoaded().preKeys[String(keyId)]; }
  async savePreKey(record) { this.ensureLoaded().preKeys[String(record.keyId)] = record; this.scheduleFlush(); }
  async removePreKey(keyId) { delete this.ensureLoaded().preKeys[String(keyId)]; this.scheduleFlush(); }
  async preKeyIds() { return Object.keys(this.ensureLoaded().preKeys).map(Number); }

  async loadSignedPreKey(keyId) {
    const all = this.ensureLoaded().signedPreKeys;
    if (keyId !== undefined) return all[String(keyId)];
    const ids = Object.keys(all).map(Number);
    if (!ids.length) return undefined;
    return all[String(Math.max(...ids))];
  }
  async saveSignedPreKey(record) { this.ensureLoaded().signedPreKeys[String(record.keyId)] = record; this.scheduleFlush(); }

  async loadSession(address) { return this.ensureLoaded().sessions[address]; }
  async saveSession(address, serialized) { this.ensureLoaded().sessions[address] = serialized; this.scheduleFlush(); }

  async loadPeerIdentity(identifier) { return this.ensureLoaded().peerIdentities[identifier]; }
  async savePeerIdentity(identifier, key) { this.ensureLoaded().peerIdentities[identifier] = key; this.scheduleFlush(); }

  async loadSenderKeyState(stateKey) { return this.ensureLoaded().senderKeyStates[stateKey]; }
  async saveSenderKeyState(stateKey, state) { this.ensureLoaded().senderKeyStates[stateKey] = state; this.scheduleFlush(); }
}

export default { FileCredsStore, FileSignalStore, encodeValue, decodeValue };

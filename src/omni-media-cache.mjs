import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const OMNI_MEDIA_DIR = path.join(os.homedir(), '.antigravity-gateway', 'omni-media');

export function getOmniMediaDir() {
  return process.env.ANTIGRAVITY_OMNI_CACHE_DIR
    ? path.resolve(process.env.ANTIGRAVITY_OMNI_CACHE_DIR)
    : OMNI_MEDIA_DIR;
}

const OMNI_MEDIA_ID_RE = /^omni_[a-f0-9]{16}$/;
const ENTRY_FILE_RE = /^(omni_[a-f0-9]{16})\.(json|bin)$/;
const PRUNE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function ensureCacheDir() {
  const dir = getOmniMediaDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore chmod failures on restricted filesystems
  }
  return dir;
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function getEntryAgeTimestampMs(dir, id) {
  const jsonPath = path.join(dir, `${id}.json`);
  const binPath = path.join(dir, `${id}.bin`);
  if (fs.existsSync(jsonPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      const createdMs = parseTimestampMs(meta?.createdAt);
      if (createdMs !== null) return createdMs;
    } catch {
      // Fall back to file mtime
    }
    try {
      return fs.statSync(jsonPath).mtimeMs;
    } catch {
      // Fall back to .bin mtime
    }
  }
  if (fs.existsSync(binPath)) {
    try {
      return fs.statSync(binPath).mtimeMs;
    } catch {
      return null;
    }
  }
  return null;
}

function pruneExpiredEntries(dir, now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }

  const ids = new Set();
  for (const name of entries) {
    const match = name.match(ENTRY_FILE_RE);
    if (match) ids.add(match[1]);
  }

  for (const id of ids) {
    try {
      const ts = getEntryAgeTimestampMs(dir, id);
      if (ts !== null && now - ts > PRUNE_MAX_AGE_MS) {
        safeUnlink(path.join(dir, `${id}.bin`));
        safeUnlink(path.join(dir, `${id}.json`));
      }
    } catch {
      // Ignore individual entry prune errors
    }
  }
}

function markJsonUnloadedIfExists(jsonPath, fallbackId) {
  let raw;
  try {
    raw = fs.readFileSync(jsonPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { existed: false, wasUnloaded: false };
    }
    throw err;
  }

  let meta = { id: fallbackId };
  let wasUnloaded = false;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      meta = parsed;
      wasUnloaded = parsed.unloaded === true;
    }
  } catch {
    // Rewrite corrupt metadata as unloaded
  }

  fs.writeFileSync(jsonPath, JSON.stringify({ ...meta, unloaded: true }, null, 2), { mode: 0o600 });
  return { existed: true, wasUnloaded };
}

export function saveOmniMedia({ base64, buffer, mimeType, filename }) {
  const dir = ensureCacheDir();
  const now = Date.now();
  pruneExpiredEntries(dir, now);

  let rawBuffer;
  if (Buffer.isBuffer(buffer)) {
    rawBuffer = buffer;
  } else if (buffer instanceof Uint8Array) {
    rawBuffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else if (typeof base64 === 'string' && base64.length > 0) {
    rawBuffer = Buffer.from(base64, 'base64');
  } else {
    throw new Error('saveOmniMedia requires a non-empty buffer or base64 payload.');
  }

  const cleanMimeType = String(mimeType || '').trim();
  if (!cleanMimeType) {
    throw new Error('saveOmniMedia requires a valid mimeType.');
  }

  const cleanFilename = path.basename(String(filename || 'media').trim() || 'media');
  const id = `omni_${crypto.randomBytes(8).toString('hex')}`;
  const binPath = path.join(dir, `${id}.bin`);
  const jsonPath = path.join(dir, `${id}.json`);
  const metadata = {
    id,
    mimeType: cleanMimeType,
    filename: cleanFilename,
    bytes: rawBuffer.length,
    createdAt: now
  };

  fs.writeFileSync(binPath, rawBuffer, { mode: 0o600 });
  try {
    fs.writeFileSync(jsonPath, JSON.stringify({ ...metadata, unloaded: false }, null, 2), { mode: 0o600 });
  } catch (err) {
    try { safeUnlink(binPath); } catch { /* ignore cleanup failure */ }
    throw err;
  }

  return metadata;
}

export function unloadOmniMedia({ mediaId, all = false } = {}) {
  const dir = getOmniMediaDir();
  if (!fs.existsSync(dir)) {
    return { unloadedIds: [] };
  }

  if (all) {
    const entries = fs.readdirSync(dir);
    const ids = new Set();
    for (const name of entries) {
      const match = name.match(ENTRY_FILE_RE);
      if (match) ids.add(match[1]);
    }

    const unloadedIds = [];
    for (const id of ids) {
      const binPath = path.join(dir, `${id}.bin`);
      const jsonPath = path.join(dir, `${id}.json`);
      const binDeleted = safeUnlink(binPath);
      const { existed, wasUnloaded } = markJsonUnloadedIfExists(jsonPath, id);
      if (binDeleted || (existed && !wasUnloaded)) {
        unloadedIds.push(id);
      }
    }
    return { unloadedIds };
  }

  if (typeof mediaId !== 'string' || !OMNI_MEDIA_ID_RE.test(mediaId)) {
    throw new Error(`Invalid mediaId "${mediaId}". Expected format omni_<16 hex chars> or set all: true.`);
  }

  const binPath = path.join(dir, `${mediaId}.bin`);
  const jsonPath = path.join(dir, `${mediaId}.json`);
  const binDeleted = safeUnlink(binPath);
  const { existed } = markJsonUnloadedIfExists(jsonPath, mediaId);

  return { unloadedIds: binDeleted || existed ? [mediaId] : [] };
}

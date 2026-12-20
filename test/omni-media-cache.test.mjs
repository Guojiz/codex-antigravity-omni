import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  OMNI_MEDIA_DIR,
  getOmniMediaDir,
  saveOmniMedia,
  unloadOmniMedia
} from '../src/omni-media-cache.mjs';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

describe('omni-media-cache', () => {
  let tmpDir;
  let prevCacheDir;

  beforeEach(() => {
    prevCacheDir = process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-cache-test-'));
    process.env.ANTIGRAVITY_OMNI_CACHE_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevCacheDir === undefined) {
      delete process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    } else {
      process.env.ANTIGRAVITY_OMNI_CACHE_DIR = prevCacheDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves ANTIGRAVITY_OMNI_CACHE_DIR and falls back to OMNI_MEDIA_DIR', () => {
    assert.equal(getOmniMediaDir(), path.resolve(tmpDir));
    delete process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    assert.equal(getOmniMediaDir(), OMNI_MEDIA_DIR);
  });

  it('saves buffer payload with sanitized filename and secure permissions', () => {
    const cacheDir = path.join(tmpDir, 'nested-cache');
    process.env.ANTIGRAVITY_OMNI_CACHE_DIR = cacheDir;
    const payload = Buffer.from('hello omni buffer');

    const meta = saveOmniMedia({
      buffer: payload,
      mimeType: ' video/mp4 ',
      filename: '../../etc/passwd/clip.mp4'
    });

    assert.match(meta.id, /^omni_[a-f0-9]{16}$/);
    assert.equal(meta.mimeType, 'video/mp4');
    assert.equal(meta.filename, 'clip.mp4');
    assert.equal(meta.bytes, payload.length);
    assert.equal(typeof meta.createdAt, 'number');

    const binPath = path.join(cacheDir, `${meta.id}.bin`);
    const jsonPath = path.join(cacheDir, `${meta.id}.json`);
    assert.deepEqual(fs.readFileSync(binPath), payload);

    const storedMeta = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(storedMeta.id, meta.id);
    assert.equal(storedMeta.unloaded, false);
    assert.equal(storedMeta.filename, 'clip.mp4');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(binPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(jsonPath).mode & 0o777, 0o600);
    }
  });

  it('saves Uint8Array subarray respecting byteOffset and byteLength', () => {
    const backing = Buffer.from('XXslice-onlyXX');
    const slice = new Uint8Array(backing.buffer, backing.byteOffset + 2, 10);

    const meta = saveOmniMedia({
      buffer: slice,
      mimeType: 'application/pdf',
      filename: '   '
    });

    assert.equal(meta.filename, 'media');
    assert.equal(meta.bytes, 10);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, `${meta.id}.bin`), 'utf8'),
      'slice-only'
    );
  });

  it('saves base64 payload accurately', () => {
    const raw = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
    const meta = saveOmniMedia({
      base64: raw.toString('base64'),
      mimeType: 'audio/mpeg',
      filename: 'voice.mp3'
    });

    assert.equal(meta.bytes, raw.length);
    assert.deepEqual(fs.readFileSync(path.join(tmpDir, `${meta.id}.bin`)), raw);
  });

  it('rejects missing/empty payloads and blank mimeType', () => {
    assert.throws(
      () => saveOmniMedia({ mimeType: 'video/mp4', filename: 'a.mp4' }),
      /non-empty buffer or base64/i
    );
    assert.throws(
      () => saveOmniMedia({ base64: '', mimeType: 'video/mp4', filename: 'a.mp4' }),
      /non-empty buffer or base64/i
    );
    assert.throws(
      () => saveOmniMedia({ buffer: Buffer.from('ok'), mimeType: '   ', filename: 'a.mp4' }),
      /valid mimeType/i
    );
    assert.throws(
      () => saveOmniMedia({ buffer: Buffer.from('ok'), filename: 'a.mp4' }),
      /valid mimeType/i
    );
  });

  it('unloads single entry by id and rejects invalid ids', () => {
    const first = saveOmniMedia({
      buffer: Buffer.from('first'),
      mimeType: 'video/mp4',
      filename: 'first.mp4'
    });
    const second = saveOmniMedia({
      buffer: Buffer.from('second'),
      mimeType: 'application/pdf',
      filename: 'second.pdf'
    });

    const res = unloadOmniMedia({ mediaId: first.id });
    assert.deepEqual(res.unloadedIds, [first.id]);
    assert.equal(fs.existsSync(path.join(tmpDir, `${first.id}.bin`)), false);
    const firstMeta = JSON.parse(fs.readFileSync(path.join(tmpDir, `${first.id}.json`), 'utf8'));
    assert.equal(firstMeta.unloaded, true);

    // Unrelated entry stays untouched.
    assert.equal(fs.existsSync(path.join(tmpDir, `${second.id}.bin`)), true);

    // Valid but non-existent ID returns empty list.
    assert.deepEqual(unloadOmniMedia({ mediaId: 'omni_0123456789abcdef' }).unloadedIds, []);

    for (const badId of [undefined, '', 'omni_1234', 'omni_GGGGGGGGGGGGGGGG', '../omni_0123456789abcdef']) {
      assert.throws(() => unloadOmniMedia({ mediaId: badId }), /Invalid mediaId/i);
    }
  });

  it('unloads all active entries and skips already-unloaded entries on repeat call', () => {
    const a = saveOmniMedia({ buffer: Buffer.from('aaa'), mimeType: 'video/mp4', filename: 'a.mp4' });
    const b = saveOmniMedia({ buffer: Buffer.from('bbb'), mimeType: 'application/pdf', filename: 'b.pdf' });

    // Unload a first so it is already marked unloaded.
    unloadOmniMedia({ mediaId: a.id });

    const allRes = unloadOmniMedia({ all: true });
    assert.deepEqual(allRes.unloadedIds, [b.id]);
    assert.equal(fs.existsSync(path.join(tmpDir, `${b.id}.bin`)), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, `${b.id}.json`), 'utf8')).unloaded, true);

    const repeat = unloadOmniMedia({ all: true });
    assert.deepEqual(repeat.unloadedIds, []);
  });

  it('handles missing cache directory idempotently on unload', () => {
    process.env.ANTIGRAVITY_OMNI_CACHE_DIR = path.join(tmpDir, 'does-not-exist');
    assert.deepEqual(unloadOmniMedia({ all: true }), { unloadedIds: [] });
    assert.deepEqual(unloadOmniMedia({ mediaId: 'omni_0123456789abcdef' }), { unloadedIds: [] });
  });

  it('prunes entries older than 24h TTL while retaining fresh entries', () => {
    const expiredId = 'omni_aaaaaaaaaaaaaaaa';
    const orphanId = 'omni_bbbbbbbbbbbbbbbb';
    const freshId = 'omni_cccccccccccccccc';
    const now = Date.now();

    fs.writeFileSync(path.join(tmpDir, `${expiredId}.bin`), Buffer.from('old'));
    fs.writeFileSync(
      path.join(tmpDir, `${expiredId}.json`),
      JSON.stringify({
        id: expiredId,
        mimeType: 'video/mp4',
        filename: 'old.mp4',
        bytes: 3,
        createdAt: now - ONE_DAY_MS - 60_000,
        unloaded: false
      })
    );

    const orphanBin = path.join(tmpDir, `${orphanId}.bin`);
    fs.writeFileSync(orphanBin, Buffer.from('orphan'));
    const oldDate = new Date(now - ONE_DAY_MS - 120_000);
    fs.utimesSync(orphanBin, oldDate, oldDate);

    fs.writeFileSync(path.join(tmpDir, `${freshId}.bin`), Buffer.from('fresh'));
    fs.writeFileSync(
      path.join(tmpDir, `${freshId}.json`),
      JSON.stringify({
        id: freshId,
        mimeType: 'application/pdf',
        filename: 'fresh.pdf',
        bytes: 5,
        createdAt: now - 60_000,
        unloaded: false
      })
    );

    // Trigger pruning via saveOmniMedia.
    const added = saveOmniMedia({
      buffer: Buffer.from('new'),
      mimeType: 'video/mp4',
      filename: 'new.mp4'
    });

    assert.equal(fs.existsSync(path.join(tmpDir, `${expiredId}.bin`)), false);
    assert.equal(fs.existsSync(path.join(tmpDir, `${expiredId}.json`)), false);
    assert.equal(fs.existsSync(orphanBin), false);
    assert.equal(fs.existsSync(path.join(tmpDir, `${freshId}.bin`)), true);
    assert.equal(fs.existsSync(path.join(tmpDir, `${freshId}.json`)), true);
    assert.equal(fs.existsSync(path.join(tmpDir, `${added.id}.bin`)), true);
  });
});

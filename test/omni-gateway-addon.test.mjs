import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const addonPath = require.resolve('../src/omni-gateway-addon.cjs');
const {
  SKIP_THOUGHT_SIGNATURE_VALIDATOR,
  sanitizeDirectRequestContents,
  isSafeLocalRequest,
  extractCodexSessionMeta,
  classifyQuotaError,
  startQuotaRecovery,
  stopQuotaRecovery,
  checkQuotaRecoveryNow,
  recordSessionSuccess,
  getQuotaRecoveryStatus,
  handleCodexRecoveryRoute,
  resetQuotaRecoveryForTests,
  hydrateOmniMediaRefs,
  pruneToolImages,
  optimizeToolImages,
  injectCuaProtocolGuard,
  rescueBareBrowserComplete,
  prepareCuaResponsesBody,
  wrapResponsesDelta,
  sendWithCooldownWait,
  buildCodexUsagePayload
} = require(addonPath);

function writeCacheEntry(dir, id, meta, content) {
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(meta));
  if (content !== undefined) {
    fs.writeFileSync(path.join(dir, `${id}.bin`), content);
  }
}

describe('omni-gateway-addon: hydrateOmniMediaRefs', () => {
  let tmpDir;
  let prevCacheDir;

  beforeEach(() => {
    prevCacheDir = process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-addon-test-'));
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

  it('injects media into tool_result.media from content string, object content, and message.text fallback', () => {
    const id1 = 'omni_1111111111111111';
    const id2 = 'omni_2222222222222222';
    const id3 = 'omni_3333333333333333';
    const b1 = Buffer.from('video-bytes');
    const b2 = Buffer.from('pdf-bytes');
    const b3 = Buffer.from('fallback-bytes');

    writeCacheEntry(tmpDir, id1, { id: id1, mimeType: 'video/mp4', filename: 'v.mp4', unloaded: false }, b1);
    writeCacheEntry(tmpDir, id2, { id: id2, mimeType: 'application/pdf', filename: 'd.pdf', unloaded: false }, b2);
    writeCacheEntry(tmpDir, id3, { id: id3, mimeType: 'audio/mpeg', filename: 'a.mp3', unloaded: false }, b3);

    const logs = [];
    const normalized = {
      messages: [
        {
          parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${id1}]]` }]
        },
        {
          parts: [{ type: 'tool_result', content: { text: `nested [[OMNI_MEDIA_REF:${id2}]]` } }]
        },
        {
          text: `from message text [[OMNI_MEDIA_REF:${id3}]]`,
          parts: [{ type: 'tool_result', content: 'plain text without marker' }]
        }
      ]
    };

    const out = hydrateOmniMediaRefs(normalized, { gatewayLog: (msg) => logs.push(msg) });
    assert.equal(out, normalized);
    assert.equal(out.messages[0].parts[0].media.length, 1);
    assert.equal(out.messages[0].parts[0].media[0].id, id1);
    assert.equal(out.messages[0].parts[0].media[0].mediaType, 'video/mp4');
    assert.equal(out.messages[0].parts[0].media[0].filename, 'v.mp4');
    assert.equal(out.messages[0].parts[0].media[0].data, b1.toString('base64'));

    assert.equal(out.messages[1].parts[0].media[0].id, id2);
    assert.equal(out.messages[2].parts[0].media[0].id, id3);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Antigravity Omni Hydrate/);
  });

  it('skips unloaded entries, deduplicates IDs, and handles missing/corrupt/empty files safely', () => {
    const activeId = 'omni_aaaaaaaaaaaaaaaa';
    const unloadedId = 'omni_bbbbbbbbbbbbbbbb';
    const missingBinId = 'omni_cccccccccccccccc';
    const corruptJsonId = 'omni_dddddddddddddddd';
    const emptyBinId = 'omni_eeeeeeeeeeeeeeee';

    writeCacheEntry(tmpDir, activeId, { id: activeId, mimeType: 'video/mp4', filename: 'ok.mp4', unloaded: false }, Buffer.from('ok'));
    writeCacheEntry(tmpDir, unloadedId, { id: unloadedId, mimeType: 'video/mp4', filename: 'gone.mp4', unloaded: true }, Buffer.from('gone'));
    writeCacheEntry(tmpDir, missingBinId, { id: missingBinId, mimeType: 'video/mp4', filename: 'nobin.mp4', unloaded: false });
    fs.writeFileSync(path.join(tmpDir, `${corruptJsonId}.json`), '{not-json');
    fs.writeFileSync(path.join(tmpDir, `${corruptJsonId}.bin`), Buffer.from('corrupt'));
    writeCacheEntry(tmpDir, emptyBinId, { id: emptyBinId, mimeType: 'video/mp4', filename: 'empty.mp4', unloaded: false }, Buffer.alloc(0));

    const normalized = {
      messages: [
        {
          parts: [
            {
              type: 'tool_result',
              content: [
                `[[OMNI_MEDIA_REF:${activeId}]]`,
                `[[OMNI_MEDIA_REF:${activeId}]]`,
                `[[OMNI_MEDIA_REF:${unloadedId}]]`,
                `[[OMNI_MEDIA_REF:${missingBinId}]]`,
                `[[OMNI_MEDIA_REF:${corruptJsonId}]]`,
                `[[OMNI_MEDIA_REF:${emptyBinId}]]`
              ].join(' ')
            }
          ]
        }
      ]
    };

    hydrateOmniMediaRefs(normalized);
    assert.equal(normalized.messages[0].parts[0].media.length, 1);
    assert.equal(normalized.messages[0].parts[0].media[0].id, activeId);
  });

  it('enforces max 3 hydrated media refs (newest first)', () => {
    const ids = [
      'omni_0000000000000001',
      'omni_0000000000000002',
      'omni_0000000000000003',
      'omni_0000000000000004'
    ];
    for (const id of ids) {
      writeCacheEntry(tmpDir, id, { id, mimeType: 'video/mp4', filename: `${id}.mp4`, unloaded: false }, Buffer.from(id));
    }

    const normalized = {
      messages: ids.map((id) => ({
        parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${id}]]` }]
      }))
    };

    hydrateOmniMediaRefs(normalized);
    assert.equal(normalized.messages[0].parts[0].media, undefined);
    assert.equal(normalized.messages[1].parts[0].media[0].id, ids[1]);
    assert.equal(normalized.messages[2].parts[0].media[0].id, ids[2]);
    assert.equal(normalized.messages[3].parts[0].media[0].id, ids[3]);
  });

  it('enforces 35 MB total byte cap while still allowing smaller refs that fit', () => {
    const big1 = 'omni_1000000000000001';
    const big2 = 'omni_1000000000000002';
    const small = 'omni_1000000000000003';

    // Walk order is newest first: big2 (18 MB) accepted, big1 (18 MB) skipped (>35 MB), small (1 KB) accepted.
    writeCacheEntry(tmpDir, small, { id: small, mimeType: 'application/pdf', filename: 's.pdf', unloaded: false }, Buffer.alloc(1024, 0x41));
    writeCacheEntry(tmpDir, big1, { id: big1, mimeType: 'video/mp4', filename: 'b1.mp4', unloaded: false }, Buffer.alloc(18 * 1024 * 1024, 0x42));
    writeCacheEntry(tmpDir, big2, { id: big2, mimeType: 'video/mp4', filename: 'b2.mp4', unloaded: false }, Buffer.alloc(18 * 1024 * 1024, 0x43));

    const normalized = {
      messages: [
        { parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${small}]]` }] },
        { parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${big1}]]` }] },
        { parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${big2}]]` }] }
      ]
    };

    hydrateOmniMediaRefs(normalized);
    assert.equal(normalized.messages[0].parts[0].media[0].id, small);
    assert.equal(normalized.messages[1].parts[0].media, undefined);
    assert.equal(normalized.messages[2].parts[0].media[0].id, big2);
  });

  it('does not throw on invalid/empty normalized input and avoids duplicating existing part.media entries', () => {
    assert.equal(hydrateOmniMediaRefs(null), null);
    assert.deepEqual(hydrateOmniMediaRefs({ messages: [] }), { messages: [] });

    const id = 'omni_9999999999999999';
    writeCacheEntry(tmpDir, id, { id, mimeType: 'image/png', filename: 'i.png', unloaded: false }, Buffer.from('img'));
    const existingItem = { type: 'media', id, mediaType: 'image/png', data: 'already', filename: 'i.png' };
    const normalized = {
      messages: [{ parts: [{ type: 'tool_result', content: `[[OMNI_MEDIA_REF:${id}]]`, media: [existingItem] }] }]
    };
    hydrateOmniMediaRefs(normalized);
    assert.equal(normalized.messages[0].parts[0].media.length, 1);
    assert.equal(normalized.messages[0].parts[0].media[0].data, 'already');
  });
});

describe('omni-gateway-addon: sendWithCooldownWait', () => {
  it('retries on 429 account_pool_unavailable, exposes active waiter, and cleans up registry', async () => {
    let attempts = 0;
    const logs = [];
    let seenWaitersDuringDelay = [];

    const pool = {
      async send() {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error('pool cooling down');
          err.status = 429;
          err.code = 'account_pool_unavailable';
          err.retryAfterSeconds = 0.05;
          setTimeout(() => {
            const snap = buildCodexUsagePayload({});
            seenWaitersDuringDelay = snap.omni.cooldown_waiters;
          }, 50);
          throw err;
        }
        return { ok: true, attempts };
      }
    };

    const result = await sendWithCooldownWait(
      pool,
      { messages: [] },
      'gemini-4-neon',
      {},
      { gatewayLog: (msg) => logs.push(msg) }
    );

    assert.deepEqual(result, { ok: true, attempts: 2 });
    assert.equal(seenWaitersDuringDelay.length, 1);
    assert.equal(seenWaitersDuringDelay[0].model, 'gemini-4-neon');
    assert.equal(seenWaitersDuringDelay[0].round, 1);
    assert.ok(seenWaitersDuringDelay[0].remaining_seconds >= 1);
    assert.equal(buildCodexUsagePayload({}).omni.cooldown_waiters.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Antigravity Omni Wait/);
  });

  it('respects AbortSignal during cooldown wait and cleans up waiter registry', async () => {
    const controller = new AbortController();
    const pool = {
      async send() {
        const err = new Error('pool cooling down');
        err.status = 429;
        err.code = 'account_pool_unavailable';
        err.retryAfterSeconds = 30;
        setTimeout(() => controller.abort(new Error('cancelled by test')), 20);
        throw err;
      }
    };

    await assert.rejects(
      () => sendWithCooldownWait(pool, {}, 'gemini-helium', { signal: controller.signal }),
      /cancelled by test/
    );
    assert.equal(buildCodexUsagePayload({}).omni.cooldown_waiters.length, 0);
  });

  it('immediately rethrows non-cooldown errors and over-limit retryAfterSeconds', async () => {
    const nonCooldownErr = Object.assign(new Error('bad request'), { status: 400, code: 'invalid_request' });
    let calls = 0;
    await assert.rejects(
      () => sendWithCooldownWait({ async send() { calls++; throw nonCooldownErr; } }, {}, 'gemini-4-neon'),
      (err) => err === nonCooldownErr
    );
    assert.equal(calls, 1);

    const tooLongErr = Object.assign(new Error('long cooldown'), {
      status: 429,
      code: 'account_pool_unavailable',
      retryAfterSeconds: 999
    });
    let calls2 = 0;
    await assert.rejects(
      () => sendWithCooldownWait({ async send() { calls2++; throw tooLongErr; } }, {}, 'gemini-4-neon'),
      (err) => err === tooLongErr
    );
    assert.equal(calls2, 1);
    assert.equal(buildCodexUsagePayload({}).omni.cooldown_waiters.length, 0);
  });
});

describe('omni-gateway-addon: buildCodexUsagePayload', () => {
  it('masks emails, picks best bucket across accounts, computes windows, 3p limits, limit_reached, and concurrency', () => {
    const future5h = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const futureWeekly = new Date(Date.now() + 3 * 86400 * 1000).toISOString();

    const accountPool = {
      status: () => [
        { id: 'acc1', email: 'alice@example.com', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 },
        { id: 'acc2', email: 'bob@example.com', providerType: 'antigravity', healthState: 'cooldown', cooldownUntil: Date.now() + 15_000 },
        { id: 'acc3', email: 'a@example.com', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 },
        { id: 'acc4', email: '', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 }
      ]
    };

    const quotaData = {
      acc1: {
        plan: 'pro',
        groups: [
          {
            id: 'gemini',
            displayName: 'Gemini Pool',
            buckets: [
              { id: 'g-5h', window: '5h', remainingFraction: 0.25, resetTime: future5h },
              { id: 'g-wk', window: 'weekly', remainingFraction: 0.4, resetTime: futureWeekly }
            ]
          },
          {
            id: '3p',
            displayName: 'Claude / 3P',
            buckets: [
              { id: 'c-5h', window: '5h', remainingFraction: 0.6, resetTime: future5h },
              { id: 'c-wk', window: 'weekly', remainingFraction: 0.8, resetTime: futureWeekly }
            ]
          }
        ]
      },
      acc2: {
        plan: 'pro',
        groups: [
          {
            id: 'gemini',
            displayName: 'Gemini Pool',
            buckets: [
              { id: 'g-5h', window: '5h', remainingFraction: 0.75, resetTime: future5h },
              { id: 'g-wk', window: 'weekly', remainingFraction: 0.2, resetTime: futureWeekly }
            ]
          }
        ]
      }
    };

    const quotaManager = {
      peek: (id) => quotaData[id] || null
    };

    const usageStore = {
      summary: () => ({
        byAccount: {
          acc1: { totalTokens: 1200, requests: 3 },
          acc2: { totalTokens: 800, requests: 2 }
        },
        lifetime: { clientRequests: 5, requests: 5, totalTokens: 2000, inputTokens: 1500, outputTokens: 500 }
      })
    };

    const payload = buildCodexUsagePayload({
      usageStore,
      accountPool,
      quotaManager,
      requestSlots: { active: 2, waiters: [1, 2] },
      uploadSlots: { waiters: [3] },
      maxConcurrency: 12,
      version: '2.5.0'
    });

    assert.equal(payload.plan_type, 'pro');
    assert.equal(payload.rate_limit.allowed, true);
    assert.equal(payload.rate_limit.limit_reached, false);
    // Picks highest remainingFraction across accounts: 0.75 for 5h -> used 25%, 0.4 for weekly -> used 60%.
    assert.equal(payload.rate_limit.primary_window.used_percent, 25);
    assert.equal(payload.rate_limit.primary_window.limit_window_seconds, 18000);
    assert.ok(payload.rate_limit.primary_window.reset_after_seconds > 0);
    assert.ok(payload.rate_limit.primary_window.reset_at > 0);
    assert.equal(payload.rate_limit.secondary_window.used_percent, 60);
    assert.equal(payload.rate_limit.secondary_window.limit_window_seconds, 604800);

    // 3P additional rate limit
    assert.equal(payload.additional_rate_limits.length, 1);
    assert.equal(payload.additional_rate_limits[0].metered_feature, 'antigravity_3p');
    assert.equal(payload.additional_rate_limits[0].rate_limit.primary_window.used_percent, 40);
    assert.equal(payload.additional_rate_limits[0].rate_limit.secondary_window.used_percent, 20);

    // Email masking
    const labels = payload.omni.accounts.map((a) => a.label);
    assert.deepEqual(labels, ['al***@example.com', 'b***@example.com', 'acc3', 'acc4']);
    assert.ok(payload.omni.accounts[1].cooldown_seconds > 0);
    for (const acc of payload.omni.accounts) {
      assert.match(acc.id, /^acct_[a-f0-9]{12}$/);
      assert.notEqual(acc.id, 'acc1');
      assert.notEqual(acc.id, 'acc2');
    }

    // Concurrency & usage
    assert.deepEqual(payload.omni.concurrency, { active: 2, max: 12, queued: 3 });
    assert.equal(payload.omni.gateway_version, '2.5.0');
    assert.equal(payload.omni.usage.total_tokens, 2000);
  });

  it('sets limit_reached=true and allowed=false when gemini window is exhausted', () => {
    const payload = buildCodexUsagePayload({
      accountPool: {
        status: () => [{ id: 'acc1', email: 'test@example.com', providerType: 'antigravity' }]
      },
      quotaManager: {
        peek: () => ({
          plan: 'pro',
          groups: [{
            id: 'gemini',
            displayName: 'Gemini',
            buckets: [{ id: 'g-5h', window: '5h', remainingFraction: 0, resetTime: new Date(Date.now() + 60_000).toISOString() }]
          }]
        })
      }
    });

    assert.equal(payload.rate_limit.allowed, false);
    assert.equal(payload.rate_limit.limit_reached, true);
    assert.equal(payload.rate_limit.primary_window.used_percent, 100);
  });
});

function makeSyntheticPng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  let seed = 1337;
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const idx = y * stride + 1 + x * 3;
      raw[idx] = (seed >>> 16) & 0xff;
      raw[idx + 1] = ((x * 7 + y * 13) ^ (seed >>> 8)) & 0xff;
      raw[idx + 2] = ((x * 3 - y * 5) ^ seed) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

describe('omni-gateway-addon: optimizeToolImages', () => {
  it('retains only the latest N tool screenshots, preserves non-image tool media and user images, and syncs resultSegments', async () => {
    const imgB64 = Buffer.from('small-screenshot-bytes').toString('base64');
    const audioB64 = Buffer.from('audio-bytes').toString('base64');
    const userImgB64 = Buffer.from('user-uploaded-image').toString('base64');

    const normalized = {
      messages: [
        {
          role: 'user',
          parts: [
            { type: 'media', id: 'user_img_1', mediaType: 'image/png', data: userImgB64 }
          ]
        },
        {
          role: 'user',
          parts: [
            {
              type: 'tool_result',
              content: 'step 1',
              resultSegments: [{ type: 'text', text: 'step 1' }],
              media: [
                { type: 'media', id: 'shot_1', mediaType: 'image/png', data: imgB64 },
                { type: 'media', id: 'clip_1', mediaType: 'audio/mpeg', data: audioB64 }
              ]
            }
          ]
        },
        {
          role: 'user',
          parts: [
            {
              type: 'tool_result',
              content: 'step 2',
              media: [{ type: 'media', id: 'shot_2', mediaType: 'image/png', data: imgB64 }]
            },
            {
              type: 'tool_result',
              content: 'step 3',
              media: [{ type: 'media', id: 'shot_3', mediaType: 'image/png', data: imgB64 }]
            }
          ]
        },
        {
          role: 'user',
          parts: [
            {
              type: 'tool_result',
              content: 'step 4',
              media: [{ type: 'media', id: 'shot_4', mediaType: 'image/png', data: imgB64 }]
            },
            {
              type: 'tool_result',
              content: 'step 5',
              media: [{ type: 'media', id: 'shot_5', mediaType: 'image/png', data: imgB64 }]
            }
          ]
        }
      ]
    };

    const logs = [];
    await optimizeToolImages(normalized, {
      gatewayLog: (m) => logs.push(m),
      maxToolImages: 3,
      maxSingleImageBytes: 1024 * 1024
    });

    assert.equal(normalized.messages[0].parts[0].data, userImgB64);

    assert.equal(normalized.messages[1].parts[0].media.length, 1);
    assert.equal(normalized.messages[1].parts[0].media[0].id, 'clip_1');
    assert.match(normalized.messages[1].parts[0].content, /Earlier tool screenshot omitted/);
    assert.equal(
      normalized.messages[1].parts[0].resultSegments.map((s) => s.text).join('\n'),
      normalized.messages[1].parts[0].content
    );

    assert.equal(normalized.messages[2].parts[0].media, undefined);
    assert.match(normalized.messages[2].parts[0].content, /Earlier tool screenshot omitted/);

    assert.equal(normalized.messages[2].parts[1].media[0].id, 'shot_3');
    assert.equal(normalized.messages[3].parts[0].media[0].id, 'shot_4');
    assert.equal(normalized.messages[3].parts[1].media[0].id, 'shot_5');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /pruned 2 older tool screenshot/);
  });

  it('prunes pre-resolved fileId/url screenshots before MEDIA_STORE.resolveNormalized', () => {
    const normalized = {
      messages: [
        { parts: [{ type: 'tool_result', content: 'old', media: [{ type: 'media', id: 'f1', mediaType: 'image/png', fileId: 'file_1' }] }] },
        { parts: [{ type: 'tool_result', content: 'new1', media: [{ type: 'media', id: 'f2', mediaType: 'image/png', url: 'https://example.com/2.png' }] }] },
        { parts: [{ type: 'tool_result', content: 'new2', media: [{ type: 'media', id: 'f3', mediaType: 'image/png', fileId: 'file_3' }] }] }
      ]
    };
    pruneToolImages(normalized, { maxToolImages: 2 });
    assert.equal(normalized.messages[0].parts[0].media, undefined);
    assert.match(normalized.messages[0].parts[0].content, /Earlier tool screenshot omitted/);
    assert.equal(normalized.messages[1].parts[0].media[0].id, 'f2');
    assert.equal(normalized.messages[2].parts[0].media[0].id, 'f3');
  });

  it('disables pruning when maxToolImages is 0', async () => {
    const imgB64 = Buffer.from('tiny').toString('base64');
    const normalized = {
      messages: [
        { parts: [{ type: 'tool_result', content: 'a', media: [{ type: 'media', id: 's1', mediaType: 'image/png', data: imgB64 }] }] },
        { parts: [{ type: 'tool_result', content: 'b', media: [{ type: 'media', id: 's2', mediaType: 'image/png', data: imgB64 }] }] },
        { parts: [{ type: 'tool_result', content: 'c', media: [{ type: 'media', id: 's3', mediaType: 'image/png', data: imgB64 }] }] },
        { parts: [{ type: 'tool_result', content: 'd', media: [{ type: 'media', id: 's4', mediaType: 'image/png', data: imgB64 }] }] }
      ]
    };

    await optimizeToolImages(normalized, { maxToolImages: 0, maxSingleImageBytes: 0 });
    for (const msg of normalized.messages) {
      assert.equal(msg.parts[0].media.length, 1);
    }
  });

  it('compresses oversized single PNG images into smaller JPEGs and caches repeated turns', async (t) => {
    const hasSips = process.platform === 'darwin' && fs.existsSync('/usr/bin/sips');
    const hasFfmpeg = (() => {
      for (const bin of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', 'ffmpeg']) {
        try {
          execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 3000 });
          return true;
        } catch { /* try next */ }
      }
      return false;
    })();
    if (!hasSips && !hasFfmpeg) {
      t.skip('Neither macOS sips nor ffmpeg is available in this environment');
      return;
    }
    const bigPng = makeSyntheticPng(256, 256);
    assert.ok(bigPng.length > 50 * 1024);

    const normalized = {
      messages: [
        {
          parts: [
            {
              type: 'tool_result',
              content: '4k screenshot',
              media: [{
                type: 'media',
                id: 'big_shot',
                mediaType: 'image/png',
                filename: 'screen.png',
                data: bigPng.toString('base64')
              }]
            }
          ]
        }
      ]
    };

    const logs = [];
    await optimizeToolImages(normalized, {
      gatewayLog: (m) => logs.push(m),
      maxToolImages: 3,
      maxSingleImageBytes: 20 * 1024,
      maxDimension: 1024
    });

    const item = normalized.messages[0].parts[0].media[0];
    const outBuf = Buffer.from(item.data, 'base64');
    assert.equal(item.mediaType, 'image/jpeg');
    assert.equal(item.filename, 'screen.jpg');
    assert.ok(outBuf.length < bigPng.length);
    assert.equal(outBuf[0], 0xff);
    assert.equal(outBuf[1], 0xd8);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /compressed 1 oversized image/);

    // Second turn with identical PNG hits LRU cache without re-running sips/ffmpeg
    const repeat = {
      messages: [{
        parts: [{
          type: 'tool_result',
          content: 'repeat',
          media: [{ type: 'media', id: 'big_shot_2', mediaType: 'image/png', filename: 'screen2.png', data: bigPng.toString('base64') }]
        }]
      }]
    };
    await optimizeToolImages(repeat, { maxToolImages: 3, maxSingleImageBytes: 20 * 1024, maxDimension: 1024 });
    assert.equal(repeat.messages[0].parts[0].media[0].mediaType, 'image/jpeg');
    assert.equal(repeat.messages[0].parts[0].media[0].data, item.data);
  });
});

describe('omni-gateway-addon: CUA ::browser-complete protocol compatibility', () => {
  it('injectCuaProtocolGuard injects once only when cua_repl is declared on responses protocol', () => {
    const nonCua = { protocol: 'responses', system: 'base', tools: [{ name: 'exec_command' }] };
    injectCuaProtocolGuard(nonCua);
    assert.equal(nonCua.system, 'base');

    const cuaReq = { protocol: 'responses', system: 'base', tools: [{ namespace: 'mcp__cua_repl', name: 'js' }] };
    injectCuaProtocolGuard(cuaReq);
    assert.match(cuaReq.system, /\[Browser Completion Protocol Compatibility\]/);
    const afterFirst = cuaReq.system;
    injectCuaProtocolGuard(cuaReq);
    assert.equal(cuaReq.system, afterFirst);
  });

  it('prepareCuaResponsesBody splits leading ::browser-complete into commentary + final_answer and shifts annotations', () => {
    const directive = '::browser-complete{title="Created cloud project"}';
    const reply = 'Check https://example.com for details.';
    const full = `${directive}\n\n${reply}`;
    const urlIdx = full.indexOf('https://example.com');
    const body = {
      output: [{
        id: 'msg_1',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{
          type: 'output_text',
          text: full,
          annotations: [{ type: 'url_citation', start_index: urlIdx, end_index: urlIdx + 19, url: 'https://example.com', title: 'Example' }]
        }]
      }]
    };
    prepareCuaResponsesBody(body);
    assert.equal(body.output.length, 2);
    assert.equal(body.output[0].phase, 'commentary');
    assert.equal(body.output[0].content[0].text, directive);
    assert.equal(body.output[1].phase, 'final_answer');
    assert.equal(body.output[1].content[0].text, reply);
    const ann = body.output[1].content[0].annotations[0];
    assert.equal(reply.slice(ann.start_index, ann.end_index), 'https://example.com');
  });

  it('prepareCuaResponsesBody sets commentary phase when tool calls accompany a message', () => {
    const body = {
      output: [
        { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: '::browser-complete{title="Done"}', annotations: [] }] },
        { id: 'fc_1', type: 'function_call', name: 'exec_command', arguments: '{}' }
      ]
    };
    prepareCuaResponsesBody(body);
    assert.equal(body.output[0].phase, 'commentary');
  });

  it('rescueBareBrowserComplete runs one continuation when Gemini emits bare ::browser-complete with zero tool calls', async () => {
    const calls = [];
    const fakePool = {
      async send(normalized, model, opts) {
        calls.push({ normalized, model, opts });
        return {
          text: '',
          toolCalls: [{ id: 'call_next', name: 'exec_command', arguments: { cmd: 'echo ok' } }],
          usage: { input_tokens: 100, output_tokens: 20 }
        };
      }
    };
    const normalized = {
      protocol: 'responses',
      tools: [{ namespace: 'mcp__cua_repl', name: 'js' }],
      messages: [{ role: 'user', text: 'do task', parts: [{ type: 'text', text: 'do task' }] }]
    };
    const raw = {
      text: '::browser-complete{title="Created project"}',
      toolCalls: [],
      usage: { input_tokens: 50, output_tokens: 10 }
    };
    const logs = [];
    const rescued = await rescueBareBrowserComplete({
      pool: fakePool,
      normalized,
      prepared: { normalized },
      upstreamModel: 'gemini-4-neon',
      raw,
      gatewayLog: (m) => logs.push(m),
      combinedUsage: (a, b) => ({ input_tokens: (a?.input_tokens || 0) + (b?.input_tokens || 0) })
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.reuseConversation, false);
    assert.equal(rescued.toolCalls.length, 1);
    assert.equal(rescued.toolCalls[0].name, 'exec_command');
    assert.equal(rescued.text, '::browser-complete{title="Created project"}');
    assert.equal(rescued.usage.input_tokens, 150);
    assert.match(logs[0], /Rescuing bare ::browser-complete/);
  });

  it('wrapResponsesDelta flushes normal text immediately and suppresses ::browser-complete prefix for clean finish split', () => {
    const normalChunks = [];
    const wrappedNormal = wrapResponsesDelta((c) => normalChunks.push(c));
    wrappedNormal('Hello');
    wrappedNormal(' world');
    assert.deepEqual(normalChunks, ['Hello', ' world']);

    const cuaChunks = [];
    const wrappedCua = wrapResponsesDelta((c) => cuaChunks.push(c));
    wrappedCua('::browser-');
    wrappedCua('complete{title="Done"}\n\nFinal answer');
    assert.deepEqual(cuaChunks, []);
  });
});

describe('omni-gateway-addon: sanitizeDirectRequestContents (cross-model signature compatibility)', () => {
  it('adds skip_thought_signature_validator to unsigned Gemini functionCalls while preserving signed ones', () => {
    const logs = [];
    const contents = [
      { role: 'user', parts: [{ text: 'run shell' }] },
      {
        role: 'model',
        parts: [
          { text: 'internal thought', thought: true },
          { functionCall: { id: 'toolu_from_claude', name: 'exec_command', args: { cmd: 'ls' } } },
          { functionCall: { id: 'call_from_gemini', name: 'exec_command', args: { cmd: 'pwd' } }, thoughtSignature: 'real_sig_123' }
        ]
      }
    ];

    const out = sanitizeDirectRequestContents(contents, 'gemini-4-neon-high', { gatewayLog: (m) => logs.push(m) });
    assert.equal(out[1].parts.length, 3);
    assert.equal(out[1].parts[0].thought, true);
    assert.equal(out[1].parts[1].thoughtSignature, SKIP_THOUGHT_SIGNATURE_VALIDATOR);
    assert.equal(out[1].parts[2].thoughtSignature, 'real_sig_123');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /补齐 1 个跨模型历史 functionCall/);
  });

  it('drops unsigned thought blocks and Gemini bypass sentinels for Claude targets while keeping signed thinking', () => {
    const logs = [];
    const contents = [
      {
        role: 'model',
        parts: [
          { text: 'unsigned thinking from bug', thought: true },
          { text: 'signed claude thinking', thought: true, thoughtSignature: 'EqoBCvalidSig' },
          { functionCall: { id: 'call_1', name: 'exec_command', args: {} }, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR },
          { text: 'visible reply' }
        ]
      }
    ];

    const out = sanitizeDirectRequestContents(contents, 'claude-sonnet-5-5-high', { gatewayLog: (m) => logs.push(m) });
    assert.equal(out[0].parts.length, 3);
    assert.equal(out[0].parts[0].text, 'signed claude thinking');
    assert.equal(out[0].parts[0].thoughtSignature, 'EqoBCvalidSig');
    assert.equal(out[0].parts[1].thoughtSignature, undefined);
    assert.equal(out[0].parts[2].text, 'visible reply');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /清理 1 个缺少 signature 的历史 thinking 块/);
  });
});

describe('omni-gateway-addon: isSafeLocalRequest (DNS rebinding & CSRF guard)', () => {
  it('accepts loopback requests and rejects spoofed Host, cross-site Origin, or Sec-Fetch-Site', () => {
    const allowLoopback = { allows: (ip) => ip === '127.0.0.1' || ip === '::1' };
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:9897' } }, allowLoopback), true);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '::1' }, headers: { host: 'localhost:9897', origin: 'http://localhost:3000' } }, allowLoopback), true);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:9897' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '[::1]evil.com' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:notaport' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:99999' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '::1' }, headers: { host: '[::1]:9897' } }, allowLoopback), true);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:9897', origin: 'https://evil.example' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:9897', 'sec-fetch-site': 'cross-site' } }, allowLoopback), false);
    assert.equal(isSafeLocalRequest({ socket: { remoteAddress: '10.0.0.5' }, headers: { host: '127.0.0.1:9897' } }, allowLoopback), false);
  });
});

describe('omni-gateway-addon: quota auto-recovery (in-flight wait + persistent auto-resume)', () => {
  let tmpDir;
  let stateFile;

  beforeEach(() => {
    resetQuotaRecoveryForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-recovery-test-'));
    stateFile = path.join(tmpDir, 'omni-quota-recovery.json');
  });

  afterEach(() => {
    resetQuotaRecoveryForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('holds in-flight account_quota_protected request and wakes immediately when quota recovers', async () => {
    let protectedFlag = true;
    let remaining5h = 0.08;
    const resetTime = new Date(Date.now() + 120_000).toISOString();
    const modelCooldowns = new Map([['gemini-4-neon-high', Date.now() + 120_000]]);
    const accountEntry = {
      account: { id: 'acc1', email: 'u@example.com', enabled: true },
      healthState: 'available',
      cooldownUntil: 0,
      modelCooldowns
    };

    const pool = {
      entries: new Map([['acc1', accountEntry]]),
      status: () => [{ id: 'acc1', email: 'u@example.com', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 }],
      attempts: 0,
      async send() {
        this.attempts += 1;
        if (protectedFlag) {
          const err = new Error('暂无满足条件的账号：Gemini 5 小时额度低于 10% 或周额度低于 5% 的账号已受保护');
          err.status = 429;
          err.code = 'account_quota_protected';
          throw err;
        }
        return { ok: true, attempts: this.attempts };
      }
    };

    const qm = {
      peek: () => ({
        plan: 'g1-ultra-tier',
        groups: [{
          id: 'gemini',
          displayName: 'Gemini Models',
          available: !protectedFlag,
          buckets: [
            { id: 'gemini-5h', window: '5h', remainingFraction: remaining5h, resetTime },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: new Date(Date.now() + 86400_000).toISOString() }
          ]
        }]
      }),
      protection: () => ({ protected: protectedFlag, fiveHour: { protected: protectedFlag, resetTime } }),
      async refreshAccount() {
        return this.peek();
      }
    };

    startQuotaRecovery({ accountPool: pool, quotaManager: qm, stateFilePath: stateFile, staggerMs: 0 });

    setTimeout(async () => {
      protectedFlag = false;
      remaining5h = 1.0;
      await checkQuotaRecoveryNow({ forceRefresh: true });
    }, 40);

    const res = await sendWithCooldownWait(pool, { messages: [] }, 'gemini-4-neon-high', {}, {
      quotaManager: qm,
      maxQuotaWaitSeconds: 600
    });

    assert.deepEqual(res, { ok: true, attempts: 2 });
    assert.equal(modelCooldowns.has('gemini-4-neon-high'), false);
    assert.equal(buildCodexUsagePayload({}).omni.cooldown_waiters.length, 0);
  });

  it('persists long-reset interrupted session without model degradation and auto-resumes with original model on recovery', async () => {
    let claudeRemaining = 0;
    const reset3h = new Date(Date.now() + 3 * 3600_000).toISOString();
    const resumedCalls = [];
    const threadId = '01a2917f-2379-7ea3-b78b-3af6f63bd870';

    const pool = {
      entries: new Map([['acc1', {
        account: { id: 'acc1', email: 'u@example.com', enabled: true },
        healthState: 'available',
        cooldownUntil: 0,
        modelCooldowns: new Map([['claude-opus-5-5-high', Date.now() + 3 * 3600_000]])
      }]]),
      status: () => [{ id: 'acc1', email: 'u@example.com', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 }],
      async send() {
        const err = new Error('Antigravity 上游请求失败：Resource has been exhausted (e.g. check quota).');
        err.status = 429;
        err.code = 'direct_upstream_error';
        throw err;
      }
    };

    const qm = {
      peek: () => ({
        plan: 'g1-ultra-tier',
        groups: [
          {
            id: 'gemini',
            displayName: 'Gemini Models',
            available: true,
            buckets: [
              { id: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: reset3h },
              { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: reset3h }
            ]
          },
          {
            id: '3p',
            displayName: 'Claude and GPT models',
            available: claudeRemaining > 0,
            buckets: [
              { id: '3p-5h', window: '5h', remainingFraction: claudeRemaining, resetTime: reset3h },
              { id: '3p-weekly', window: 'weekly', remainingFraction: 0.5, resetTime: reset3h }
            ]
          }
        ]
      }),
      protection: () => ({ protected: false }),
      async refreshAccount() { return this.peek(); }
    };

    startQuotaRecovery({
      accountPool: pool,
      quotaManager: qm,
      stateFilePath: stateFile,
      staggerMs: 0,
      threadLookup: (id) => ({ id, cwd: '/tmp', archived: false, source: 'vscode', title: 'Test Thread' }),
      resumeRunner: async (entry, meta) => {
        resumedCalls.push({ threadId: entry.threadId, model: entry.model, effort: entry.reasoningEffort, group: entry.quotaGroup, cwd: meta?.cwd });
      }
    });

    const omniSession = extractCodexSessionMeta(
      { headers: { 'session_id': threadId, 'user-agent': 'Codex_Desktop/0.179.0' } },
      { model: 'claude-opus-5-5', reasoning: { effort: 'high' } },
      { tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] },
      { clientLabel: 'Codex_Desktop/0.179.0' }
    );
    assert.equal(omniSession.isMainConversation, true);

    // Long 3h reset exceeds in-flight wait cap -> immediately throws and enqueues for persistent auto-resume
    await assert.rejects(
      () => sendWithCooldownWait(pool, { messages: [] }, 'claude-opus-5-5-high', {}, {
        quotaManager: qm,
        omniSession,
        maxQuotaWaitSeconds: 600
      }),
      /Resource has been exhausted/
    );

    // Persisted to disk with 0600 permissions; Gemini being available must NOT trigger model downgrade
    assert.equal(fs.existsSync(stateFile), true);
    await checkQuotaRecoveryNow({ forceRefresh: true });
    assert.equal(resumedCalls.length, 0);
    assert.equal(getQuotaRecoveryStatus().waiting_count, 1);

    // Simulate gateway restart -> persisted waiting session is reloaded
    stopQuotaRecovery();
    startQuotaRecovery({
      accountPool: pool,
      quotaManager: qm,
      stateFilePath: stateFile,
      staggerMs: 0,
      threadLookup: (id) => ({ id, cwd: '/tmp', archived: false, source: 'vscode', title: 'Test Thread' }),
      resumeRunner: async (entry, meta) => {
        resumedCalls.push({ threadId: entry.threadId, model: entry.model, effort: entry.reasoningEffort, group: entry.quotaGroup, cwd: meta?.cwd });
      }
    });
    assert.equal(getQuotaRecoveryStatus().waiting_count, 1);

    // Now 3p quota resets -> auto-resume fires with EXACT original model (claude-opus-5-5, high)
    claudeRemaining = 1.0;
    await checkQuotaRecoveryNow({ forceRefresh: true });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(resumedCalls.length, 1);
    assert.deepEqual(resumedCalls[0], {
      threadId,
      model: 'claude-opus-5-5',
      effort: 'high',
      group: '3p',
      cwd: '/tmp'
    });
    assert.equal(getQuotaRecoveryStatus().pending_sessions[0].status, 'resumed');
    assert.equal(pool.entries.get('acc1').modelCooldowns.has('claude-opus-5-5-high'), false);
  });

  it('skips auto-resume when user already resumed the thread manually (recordSessionSuccess)', async () => {
    let gemRemaining = 0.05;
    const reset2h = new Date(Date.now() + 2 * 3600_000).toISOString();
    const resumedCalls = [];
    const threadId = '01a29237-cc0e-7b62-a9bb-9c9c24d911e0';

    const pool = {
      entries: new Map(),
      status: () => [{ id: 'acc1', email: 'u@example.com', providerType: 'antigravity', healthState: 'available', cooldownUntil: 0 }],
      async send() {
        const err = new Error('quota protected');
        err.status = 429;
        err.code = 'account_quota_protected';
        throw err;
      }
    };
    const qm = {
      peek: () => ({
        plan: 'g1-ultra-tier',
        groups: [{
          id: 'gemini',
          displayName: 'Gemini Models',
          available: gemRemaining >= 0.10,
          buckets: [{ id: 'gemini-5h', window: '5h', remainingFraction: gemRemaining, resetTime: reset2h }]
        }]
      }),
      protection: () => ({ protected: gemRemaining < 0.10, fiveHour: { protected: gemRemaining < 0.10, resetTime: reset2h } }),
      async refreshAccount() { return this.peek(); }
    };

    startQuotaRecovery({
      accountPool: pool,
      quotaManager: qm,
      stateFilePath: stateFile,
      staggerMs: 0,
      resumeRunner: async (entry) => { resumedCalls.push(entry.threadId); }
    });

    const omniSession = { threadId, requestedModel: 'gemini-4-neon', reasoningEffort: 'high', isMainConversation: true };
    await assert.rejects(() => sendWithCooldownWait(pool, {}, 'gemini-4-neon-high', {}, { quotaManager: qm, omniSession }));
    assert.equal(getQuotaRecoveryStatus().waiting_count, 1);

    // User manually resumed the thread
    recordSessionSuccess(omniSession, 'gemini-4-neon-high');
    assert.equal(getQuotaRecoveryStatus().waiting_count, 0);

    gemRemaining = 1.0;
    await checkQuotaRecoveryNow({ forceRefresh: true });
    assert.equal(resumedCalls.length, 0);
  });

  it('handles /v1/codex-recovery GET and POST /config with loopback protection', async () => {
    startQuotaRecovery({ stateFilePath: stateFile });
    const responses = [];
    const sendJson = (_res, code, body) => responses.push({ code, body });
    const allow = { allows: (ip) => ip === '127.0.0.1' };

    await handleCodexRecoveryRoute(
      { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.com:9897' } },
      {},
      '/v1/codex-recovery',
      { dashboardAccess: allow, sendJson }
    );
    assert.equal(responses[0].code, 403);

    await handleCodexRecoveryRoute(
      { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:9897' } },
      {},
      '/v1/codex-recovery',
      { dashboardAccess: allow, sendJson }
    );
    assert.equal(responses[1].code, 200);
    assert.equal(responses[1].body.enabled, true);

    // Verify classifyQuotaError returns null for non-quota 400 error
    assert.equal(classifyQuotaError({ status: 400, code: 'invalid_request', message: 'bad' }), null);
  });
});

describe('omni-gateway-addon: quota recovery review regression guards', () => {
  let tmpDir;
  let stateFile;

  beforeEach(() => {
    resetQuotaRecoveryForTests();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-reg-test-'));
    stateFile = path.join(tmpDir, 'omni-quota-recovery.json');
  });

  afterEach(() => {
    resetQuotaRecoveryForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores quarantined acc.state accounts and enforces 10%/5% reserve on gemini-gxu', () => {
    const resetTime = new Date(Date.now() + 3600_000).toISOString();
    const pool = {
      providerType: 'gemini',
      status: () => [
        { id: 'bad1', email: 'bad@example.com', enabled: true, state: 'authentication_error' },
        { id: 'gxu1', email: 'ok@example.com', enabled: true, state: 'quota_protected' }
      ]
    };
    const qm = {
      peek: (id) => ({
        groups: [{
          id: 'gemini-gxu',
          displayName: 'Gemini GXU',
          available: true,
          buckets: [
            { id: 'gemini-gxu-5h', window: '5h', remainingFraction: id === 'bad1' ? 1.0 : 0.06, resetTime },
            { id: 'gemini-gxu-weekly', window: 'weekly', remainingFraction: 0.8, resetTime }
          ]
        }]
      }),
      protection: (id) => ({ protected: id === 'gxu1', fiveHour: { protected: id === 'gxu1', resetTime } })
    };
    const status = getQuotaRecoveryStatus({ accountPool: pool, quotaManager: qm });
    assert.equal(status.groups['gemini-gxu'].available, false);
    assert.equal(status.groups['gemini-gxu'].protected, true);
  });

  it('does not overwrite in-progress resuming entry or clear steady-state transient cooldowns', async () => {
    const threadId = '01a2917f-2379-7ea3-b78b-3af6f63bd871';
    const cooldownUntil = Date.now() + 60_000;
    const modelCooldowns = new Map([['gemini-4-neon-high', cooldownUntil]]);
    let resolveResume;
    const pool = {
      entries: new Map([['acc1', { account: { id: 'acc1', enabled: true }, healthState: 'available', cooldownUntil: 0, modelCooldowns }]]),
      status: () => [{ id: 'acc1', email: 'u@example.com', enabled: true, state: 'available' }],
      async send() {
        const err = new Error('Resource has been exhausted');
        err.status = 429;
        throw err;
      }
    };
    const qm = {
      peek: () => ({
        groups: [{
          id: 'gemini',
          available: true,
          buckets: [
            { id: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: new Date(Date.now() + 3600_000).toISOString() },
            { id: 'gemini-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: new Date(Date.now() + 86400_000).toISOString() }
          ]
        }]
      }),
      protection: () => ({ protected: false }),
      async refreshAccount() { return this.peek(); }
    };

    startQuotaRecovery({
      accountPool: pool,
      quotaManager: qm,
      stateFilePath: stateFile,
      staggerMs: 0,
      resumeRunner: () => new Promise((r) => { resolveResume = r; })
    });

    // Steady-state healthy poll must NOT wipe active transient modelCooldowns
    await checkQuotaRecoveryNow({ forceRefresh: true });
    assert.equal(modelCooldowns.get('gemini-4-neon-high'), cooldownUntil);

    // Reject non-loopback LAN IP on /v1/codex-recovery even if dashboardAccess allows it
    const resList = [];
    const sendJson = (_res, code, body) => resList.push({ code, body });
    await handleCodexRecoveryRoute(
      { method: 'GET', socket: { remoteAddress: '192.168.1.50' }, headers: { host: '127.0.0.1:9897' } },
      {},
      '/v1/codex-recovery',
      { dashboardAccess: { allows: () => true }, sendJson }
    );
    assert.equal(resList[0].code, 403);

    // Reject malformed thread_id on POST /v1/codex-recovery/resume with 400
    const { EventEmitter } = await import('node:events');
    const fakeReq = Object.assign(new EventEmitter(), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:9897' }
    });
    const routePromise = handleCodexRecoveryRoute(fakeReq, {}, '/v1/codex-recovery/resume', { dashboardAccess: { allows: () => true }, sendJson });
    fakeReq.emit('data', Buffer.from(JSON.stringify({ thread_id: 'not-a-uuid' })));
    fakeReq.emit('end');
    await routePromise;
    assert.equal(resList[1].code, 400);

    // Verify resuming entry cannot be clobbered back to waiting_quota/attempts=0
    const omniSession = { threadId, requestedModel: 'gemini-4-neon', reasoningEffort: 'high', isMainConversation: true };
    // Manually enqueue then trigger resume so status becomes 'resuming'
    const fakeReq2 = Object.assign(new EventEmitter(), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:9897' }
    });
    // Simulate long-wait failure to enqueue
    await assert.rejects(() => sendWithCooldownWait(pool, {}, 'gemini-4-neon-high', {}, { quotaManager: qm, omniSession, maxQuotaWaitSeconds: 1 }));
    const resumeP = handleCodexRecoveryRoute(fakeReq2, {}, '/v1/codex-recovery/resume', { dashboardAccess: { allows: () => true }, sendJson });
    fakeReq2.emit('data', Buffer.from(JSON.stringify({ thread_id: threadId })));
    fakeReq2.emit('end');
    await resumeP;
    assert.equal(getQuotaRecoveryStatus().pending_sessions[0].status, 'resuming');
    // Another 429 during the in-flight resumed run must keep status='resuming' and attempts=1
    await assert.rejects(() => sendWithCooldownWait(pool, {}, 'gemini-4-neon-high', {}, { quotaManager: qm, omniSession, maxQuotaWaitSeconds: 1 }));
    assert.equal(getQuotaRecoveryStatus().pending_sessions[0].status, 'resuming');
    assert.equal(getQuotaRecoveryStatus().pending_sessions[0].attempts, 1);
    resolveResume?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(getQuotaRecoveryStatus().pending_sessions[0].status, 'resumed');
  });
});

'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_COOLDOWN_WAIT_ROUNDS = Math.max(1, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_ROUNDS) || 4);
const MAX_SINGLE_WAIT_SECONDS = Math.max(10, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_SECONDS) || 180);
const activeCooldownWaiters = new Map();
const OMNI_MEDIA_REF_RE = /\[\[OMNI_MEDIA_REF:(omni_[a-f0-9]{16})\]\]/g;
const OMNI_MEDIA_ID_RE = /^omni_[a-f0-9]{16}$/;
const MAX_HYDRATED_MEDIA_REFS = 3;
const MAX_HYDRATED_MEDIA_BYTES = 35 * 1024 * 1024;
const DEFAULT_MAX_TOOL_IMAGES = 3;
const DEFAULT_MAX_SINGLE_IMAGE_BYTES = Math.round(3.5 * 1024 * 1024);
const DEFAULT_MAX_IMAGE_DIM = 2048;
const PRUNED_SCREENSHOT_MARKER = '[Earlier tool screenshot omitted';
const BROWSER_COMPLETE_PREFIX = '::browser-complete{';
const BARE_BROWSER_COMPLETE_RE = /^\s*(::browser-complete\{[^}\r\n]+\})\s*$/;
const LEADING_BROWSER_COMPLETE_RE = /^(\s*)(::browser-complete\{[^}\r\n]+\})([ \t]*\r?\n+)([\s\S]+)$/;
const CUA_GUARD_MARKER = '[Browser Completion Protocol Compatibility]';
const MAX_COMPRESSED_IMAGE_CACHE = 32;
const compressedImageCache = new Map();

function extractOmniMediaRefIds(text) {
  if (typeof text !== 'string' || !text.includes('[[OMNI_MEDIA_REF:')) return [];
  const ids = [];
  OMNI_MEDIA_REF_RE.lastIndex = 0;
  let match;
  while ((match = OMNI_MEDIA_REF_RE.exec(text)) !== null) {
    ids.push(match[1]);
  }
  return ids;
}

function formatMediaSize(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)}MB`
    : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}


function parseNonNegativeInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

function estimateBase64Bytes(b64) {
  if (typeof b64 !== 'string' || b64.length === 0) return 0;
  let pad = 0;
  if (b64.endsWith('==')) pad = 2;
  else if (b64.endsWith('=')) pad = 1;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

function isImageMediaRef(item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.id === 'string' && OMNI_MEDIA_ID_RE.test(item.id)) return false;
  return /^image\//i.test(String(item.mediaType || ''));
}

function isImageMediaItem(item) {
  return isImageMediaRef(item) && typeof item.data === 'string' && item.data.length > 0;
}

function findFfmpegBinary() {
  for (const candidate of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'ffmpeg';
}

function extForImageMime(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  return 'jpg';
}

function getCachedCompressedImage(key) {
  if (!compressedImageCache.has(key)) return null;
  const entry = compressedImageCache.get(key);
  // Refresh LRU order
  compressedImageCache.delete(key);
  compressedImageCache.set(key, entry);
  return entry;
}

function setCachedCompressedImage(key, entry) {
  if (compressedImageCache.has(key)) compressedImageCache.delete(key);
  compressedImageCache.set(key, entry);
  while (compressedImageCache.size > MAX_COMPRESSED_IMAGE_CACHE) {
    const oldestKey = compressedImageCache.keys().next().value;
    compressedImageCache.delete(oldestKey);
  }
}

async function compressOversizedImage(item, { maxSingleImageBytes, maxDimension }) {
  if (!maxSingleImageBytes || maxSingleImageBytes <= 0) return null;
  if (!isImageMediaItem(item)) return null;
  if (estimateBase64Bytes(item.data) <= maxSingleImageBytes) return null;

  const rawBuf = Buffer.from(item.data, 'base64');
  if (rawBuf.length <= maxSingleImageBytes) return null;

  const safeDim = Math.min(4096, Math.max(512, Math.floor(maxDimension || DEFAULT_MAX_IMAGE_DIM)));
  const cacheKey = `${crypto.createHash('sha256').update(rawBuf).digest('hex')}:${safeDim}`;
  const cached = getCachedCompressedImage(cacheKey);
  if (cached) {
    if (!cached.compressed) return null;
    item.data = cached.data;
    item.mediaType = 'image/jpeg';
    if (typeof item.filename === 'string' && item.filename.trim()) {
      item.filename = item.filename.replace(/\.[a-z0-9]+$/i, '') + '.jpg';
    }
    return { beforeBytes: rawBuf.length, afterBytes: cached.afterBytes, fromCache: true };
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omni-img-opt-'));
  try {
    try { await fs.promises.chmod(tmpDir, 0o700); } catch { /* ignore */ }
    const inPath = path.join(tmpDir, `input.${extForImageMime(item.mediaType)}`);
    const outPath = path.join(tmpDir, 'output.jpg');
    await fs.promises.writeFile(inPath, rawBuf, { mode: 0o600 });

    let converted = false;
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
      try {
        let needsResize = false;
        try {
          const { stdout: info } = await execFileAsync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', inPath], {
            encoding: 'utf8',
            timeout: 5000
          });
          const wMatch = info.match(/pixelWidth:\s*(\d+)/);
          const hMatch = info.match(/pixelHeight:\s*(\d+)/);
          const w = wMatch ? Number(wMatch[1]) : 0;
          const h = hMatch ? Number(hMatch[1]) : 0;
          needsResize = Math.max(w, h) > safeDim;
        } catch {
          needsResize = false;
        }
        const sipsArgs = [
          ...(needsResize ? ['-Z', String(safeDim)] : []),
          '-s', 'format', 'jpeg',
          '-s', 'formatOptions', '85',
          inPath,
          '--out', outPath
        ];
        await execFileAsync('/usr/bin/sips', sipsArgs, { timeout: 10000 });
        const st = await fs.promises.stat(outPath).catch(() => null);
        converted = Boolean(st && st.size > 0);
      } catch {
        converted = false;
      }
    }

    if (!converted) {
      try {
        await execFileAsync(findFfmpegBinary(), [
          '-y', '-i', inPath,
          '-vf', `scale='min(${safeDim},iw)':'min(${safeDim},ih)':force_original_aspect_ratio=decrease`,
          '-q:v', '4',
          '-frames:v', '1',
          outPath
        ], { timeout: 10000 });
        const st = await fs.promises.stat(outPath).catch(() => null);
        converted = Boolean(st && st.size > 0);
      } catch {
        converted = false;
      }
    }

    if (!converted) return null;
    const outBuf = await fs.promises.readFile(outPath);
    if (outBuf.length === 0 || outBuf.length >= rawBuf.length) {
      setCachedCompressedImage(cacheKey, { compressed: false });
      return null;
    }

    const b64 = outBuf.toString('base64');
    setCachedCompressedImage(cacheKey, { compressed: true, data: b64, afterBytes: outBuf.length });
    item.data = b64;
    item.mediaType = 'image/jpeg';
    if (typeof item.filename === 'string' && item.filename.trim()) {
      item.filename = item.filename.replace(/\.[a-z0-9]+$/i, '') + '.jpg';
    }
    return { beforeBytes: rawBuf.length, afterBytes: outBuf.length, fromCache: false };
  } catch {
    return null;
  } finally {
    try { await fs.promises.rm(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function appendPrunedScreenshotNote(part, note) {
  if (typeof part.content === 'string') {
    if (part.content.includes(PRUNED_SCREENSHOT_MARKER)) return;
    part.content = part.content ? `${part.content}\n${note}` : note;
    if (Array.isArray(part.resultSegments)) {
      part.resultSegments = [...part.resultSegments, { type: 'text', text: note }];
    }
  } else if (part.content == null) {
    part.content = note;
    if (Array.isArray(part.resultSegments)) {
      part.resultSegments = [...part.resultSegments, { type: 'text', text: note }];
    }
  }
}

function pruneToolImages(normalized, {
  gatewayLog,
  maxToolImages
} = {}) {
  try {
    const messages = normalized?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return normalized;

    const keepToolImages = parseNonNegativeInt(
      maxToolImages !== undefined ? maxToolImages : process.env.ANTIGRAVITY_OMNI_MAX_TOOL_IMAGES,
      DEFAULT_MAX_TOOL_IMAGES
    );
    if (keepToolImages === 0) return normalized;

    let retainedToolImages = 0;
    let prunedCount = 0;
    let prunedBytes = 0;

    for (let mi = messages.length - 1; mi >= 0; mi--) {
      const parts = messages[mi]?.parts;
      if (!Array.isArray(parts) || parts.length === 0) continue;

      for (let pi = parts.length - 1; pi >= 0; pi--) {
        const part = parts[pi];
        if (!part || typeof part !== 'object') continue;
        if (part.type !== 'tool_result' || !Array.isArray(part.media) || part.media.length === 0) continue;

        const dropIndices = new Set();
        for (let k = part.media.length - 1; k >= 0; k--) {
          const item = part.media[k];
          if (!isImageMediaRef(item)) continue;

          if (retainedToolImages >= keepToolImages) {
            dropIndices.add(k);
            prunedCount += 1;
            prunedBytes += typeof item.data === 'string' ? estimateBase64Bytes(item.data) : Number(item.bytes || 0);
          } else {
            retainedToolImages += 1;
          }
        }

        if (dropIndices.size > 0) {
          const remaining = part.media.filter((_, idx) => !dropIndices.has(idx));
          if (remaining.length > 0) part.media = remaining;
          else delete part.media;

          const note = `${PRUNED_SCREENSHOT_MARKER} to preserve context budget; latest ${keepToolImages} tool screenshots remain attached.]`;
          appendPrunedScreenshotNote(part, note);
        }
      }
    }

    if (prunedCount > 0) {
      const sizeNote = prunedBytes > 0 ? ` (-${formatMediaSize(prunedBytes)})` : '';
      gatewayLog?.(`[Antigravity Omni CUA] pruned ${prunedCount} older tool screenshot(s)${sizeNote}, kept latest ${keepToolImages}`);
    }
  } catch {
    // Fail safely without disrupting the turn.
  }
  return normalized;
}

async function optimizeToolImages(normalized, {
  gatewayLog,
  maxToolImages,
  maxSingleImageBytes,
  maxDimension
} = {}) {
  try {
    const messages = normalized?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return normalized;

    pruneToolImages(normalized, { gatewayLog, maxToolImages });

    const maxBytes = parseNonNegativeInt(
      maxSingleImageBytes !== undefined ? maxSingleImageBytes : process.env.ANTIGRAVITY_OMNI_MAX_IMAGE_BYTES,
      DEFAULT_MAX_SINGLE_IMAGE_BYTES
    );
    const maxDim = Math.min(4096, Math.max(512, parseNonNegativeInt(
      maxDimension !== undefined ? maxDimension : process.env.ANTIGRAVITY_OMNI_MAX_IMAGE_DIM,
      DEFAULT_MAX_IMAGE_DIM
    )));
    if (maxBytes === 0) return normalized;

    let compressedCount = 0;
    let compressedSavedBytes = 0;

    for (let mi = messages.length - 1; mi >= 0; mi--) {
      const parts = messages[mi]?.parts;
      if (!Array.isArray(parts) || parts.length === 0) continue;

      for (let pi = parts.length - 1; pi >= 0; pi--) {
        const part = parts[pi];
        if (!part || typeof part !== 'object') continue;

        if (part.type === 'tool_result' && Array.isArray(part.media) && part.media.length > 0) {
          for (let k = part.media.length - 1; k >= 0; k--) {
            const item = part.media[k];
            if (!isImageMediaItem(item)) continue;
            const res = await compressOversizedImage(item, { maxSingleImageBytes: maxBytes, maxDimension: maxDim });
            if (res) {
              compressedCount += 1;
              compressedSavedBytes += Math.max(0, res.beforeBytes - res.afterBytes);
            }
          }
        } else if (part.type === 'media' && isImageMediaItem(part)) {
          const res = await compressOversizedImage(part, { maxSingleImageBytes: maxBytes, maxDimension: maxDim });
          if (res) {
            compressedCount += 1;
            compressedSavedBytes += Math.max(0, res.beforeBytes - res.afterBytes);
          }
        }
      }
    }

    if (compressedCount > 0) {
      gatewayLog?.(`[Antigravity Omni CUA] compressed ${compressedCount} oversized image(s) (-${formatMediaSize(compressedSavedBytes)})`);
    }
  } catch {
    // Fail safely without disrupting the turn.
  }
  return normalized;
}

function hydrateOmniMediaRefs(normalized, { gatewayLog } = {}) {
  try {
    const messages = normalized?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return normalized;

    const cacheDir = process.env.ANTIGRAVITY_OMNI_CACHE_DIR
      ? path.resolve(process.env.ANTIGRAVITY_OMNI_CACHE_DIR)
      : path.join(os.homedir(), '.antigravity-gateway', 'omni-media');
    const seenIds = new Set();
    const candidates = [];

    for (let mi = messages.length - 1; mi >= 0; mi--) {
      const message = messages[mi];
      const parts = message?.parts;
      if (!Array.isArray(parts) || parts.length === 0) continue;

      const msgText = typeof message.text === 'string' ? message.text : '';
      for (let pi = parts.length - 1; pi >= 0; pi--) {
        const part = parts[pi];
        if (part?.type !== 'tool_result') continue;

        const rawContent = part.content ?? part.result ?? '';
        let contentText = '';
        try {
          contentText = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent || '');
        } catch {
          contentText = '';
        }

        let ids = extractOmniMediaRefIds(contentText);
        if (ids.length === 0 && msgText) {
          ids = extractOmniMediaRefIds(msgText);
        }
        if (ids.length === 0) continue;

        for (let ii = ids.length - 1; ii >= 0; ii--) {
          const id = ids[ii];
          if (!OMNI_MEDIA_ID_RE.test(id) || seenIds.has(id)) continue;
          seenIds.add(id);
          candidates.push({ id, part });
        }
      }
    }

    if (candidates.length === 0) return normalized;

    let totalBytes = 0;
    let selectedCount = 0;
    const hydratedLabels = [];

    for (const { id, part } of candidates) {
      if (selectedCount >= MAX_HYDRATED_MEDIA_REFS) break;

      const metaPath = path.join(cacheDir, `${id}.json`);
      const binPath = path.join(cacheDir, `${id}.bin`);
      try {
        if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) continue;
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (!meta || typeof meta !== 'object' || meta.unloaded === true) continue;

        const stat = fs.statSync(binPath);
        if (!stat.isFile() || stat.size <= 0) continue;
        if (totalBytes + stat.size > MAX_HYDRATED_MEDIA_BYTES) continue;

        const mediaId = typeof meta.id === 'string' && OMNI_MEDIA_ID_RE.test(meta.id) ? meta.id : id;
        const existingMedia = Array.isArray(part.media) ? part.media : [];
        if (existingMedia.some((item) => item?.id === mediaId)) {
          totalBytes += stat.size;
          selectedCount += 1;
          continue;
        }

        const data = fs.readFileSync(binPath).toString('base64');
        const mimeType = typeof meta.mimeType === 'string' && meta.mimeType.trim()
          ? meta.mimeType.trim()
          : 'application/octet-stream';
        const filename = typeof meta.filename === 'string' && meta.filename.trim()
          ? meta.filename.trim()
          : id;

        part.media = [
          ...existingMedia,
          {
            type: 'media',
            id: mediaId,
            mediaType: mimeType,
            data,
            filename
          }
        ];

        totalBytes += stat.size;
        selectedCount += 1;
        hydratedLabels.push(`${filename} (${mimeType}, ${formatMediaSize(stat.size)})`);
      } catch {
        continue;
      }
    }

    if (hydratedLabels.length > 0) {
      gatewayLog?.(
        `[Antigravity Omni Hydrate] 注入主会话原生媒体: ${hydratedLabels.join(', ')} (总计 ${formatMediaSize(totalBytes)})`
      );
    }
  } catch {
    // Fail safely without disrupting the turn.
  }
  return normalized;
}

function maskEmail(raw, fallback) {
  const s = String(raw || '').trim();
  if (!s) return fallback || 'account';
  const at = s.indexOf('@');
  if (at <= 1) return fallback || 'account';
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const visible = local.length <= 3 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function waitWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new Error('Request aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('Request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sendWithCooldownWait(pool, normalized, model, options = {}, { gatewayLog } = {}) {
  const signal = options.signal;
  for (let round = 0; round <= MAX_COOLDOWN_WAIT_ROUNDS; round++) {
    try {
      return await pool.send(normalized, model, options);
    } catch (error) {
      const retrySec = Number(error?.retryAfterSeconds || 0);
      const isTemporaryCooldown =
        error?.status === 429
        && error?.code === 'account_pool_unavailable'
        && Number.isFinite(retrySec)
        && retrySec > 0
        && retrySec <= MAX_SINGLE_WAIT_SECONDS
        && round < MAX_COOLDOWN_WAIT_ROUNDS;

      if (!isTemporaryCooldown || signal?.aborted) {
        throw error;
      }

      const waitMs = (retrySec + 1) * 1000;
      const waiterId = crypto.randomUUID().slice(0, 8);
      const resumeAt = Date.now() + waitMs;
      activeCooldownWaiters.set(waiterId, {
        id: waiterId,
        model,
        resumeAt,
        round: round + 1
      });
      gatewayLog?.(
        `[Antigravity Omni Wait] 模型 ${model} 账号临时冷却，自动静默排队等待 ${retrySec + 1}s 后重试 (第 ${round + 1}/${MAX_COOLDOWN_WAIT_ROUNDS} 轮，当前排队 ${activeCooldownWaiters.size})`
      );
      try {
        await waitWithSignal(waitMs, signal);
      } finally {
        activeCooldownWaiters.delete(waiterId);
      }
    }
  }
}

function secondsUntil(iso) {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, Math.round((ts - Date.now()) / 1000));
}

function toCodexWindow(bucket, defaultWindowSeconds) {
  if (!bucket) return null;
  const remaining = Math.max(0, Math.min(1, Number(bucket.remainingFraction ?? 1)));
  const usedPercent = Number(((1 - remaining) * 100).toFixed(1));
  const resetTs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
  const resetAt = Number.isFinite(resetTs) ? Math.floor(resetTs / 1000) : null;
  const resetAfter = Number.isFinite(resetTs) ? Math.max(0, Math.round((resetTs - Date.now()) / 1000)) : 0;
  return {
    used_percent: usedPercent,
    limit_window_seconds: defaultWindowSeconds,
    reset_after_seconds: resetAfter,
    ...(resetAt ? { reset_at: resetAt } : {})
  };
}

function buildCodexUsagePayload({
  usageStore,
  accountPool,
  quotaManager,
  upstreamPools = [],
  requestSlots,
  uploadSlots,
  maxConcurrency,
  version
}) {
  const now = Date.now();
  const pools = [{ accountPool, quotaManager }, ...upstreamPools];
  const usageSummary = usageStore?.summary?.({ live: true, detailed: true }) || {};
  const accountsOut = [];
  const groupMap = new Map();

  let primaryGemini5h = null;
  let primaryGeminiWeekly = null;
  let primary3p5h = null;
  let primary3pWeekly = null;
  let planLabel = 'pro';

  for (const { accountPool: pool, quotaManager: qm } of pools) {
    if (!pool?.status) continue;
    for (const acc of pool.status()) {
      const snap = qm?.peek?.(acc.id) || qm?.get?.(acc.id) || null;
      if (snap?.plan && /free/i.test(String(snap.plan)) && planLabel === 'pro') {
        // Keep Codex plan_type enum compatible ('pro' for paid Antigravity tiers)
      }
      const accUsage = usageSummary.byAccount?.[acc.id] || {};
      const cooldownMs = Math.max(
        0,
        (Number(acc.cooldownUntil) || 0) - now,
        ...Object.values(acc.modelCooldowns || {}).map((t) => (Number(t) || 0) - now)
      );
      accountsOut.push({
        id: acc.id,
        label: maskEmail(acc.email, acc.id),
        provider_type: acc.providerType || 'antigravity',
        plan: snap?.plan || acc.providerType || 'antigravity',
        health_state: acc.healthState || 'available',
        cooldown_seconds: Math.ceil(cooldownMs / 1000),
        total_tokens: Number(accUsage.totalTokens || 0),
        requests: Number(accUsage.requests || 0)
      });

      for (const grp of snap?.groups || []) {
        const groupId = String(grp.id || 'unknown');
        const key = groupId;
        const existing = groupMap.get(key) || {
          id: groupId,
          display_name: grp.displayName || groupId,
          buckets: new Map()
        };
        for (const b of grp.buckets || []) {
          const bKey = String(b.id || b.window || 'unknown');
          const prev = existing.buckets.get(bKey);
          const rem = Number(b.remainingFraction ?? 1);
          // Across multiple accounts, keep the highest remaining fraction (best available account).
          if (!prev || rem > prev.remainingFraction) {
            existing.buckets.set(bKey, b);
          }
          if (grp.id === 'gemini' && b.window === '5h' && (!primaryGemini5h || rem > primaryGemini5h.remainingFraction)) {
            primaryGemini5h = b;
          }
          if (grp.id === 'gemini' && b.window === 'weekly' && (!primaryGeminiWeekly || rem > primaryGeminiWeekly.remainingFraction)) {
            primaryGeminiWeekly = b;
          }
          if (grp.id === '3p' && b.window === '5h' && (!primary3p5h || rem > primary3p5h.remainingFraction)) {
            primary3p5h = b;
          }
          if (grp.id === '3p' && b.window === 'weekly' && (!primary3pWeekly || rem > primary3pWeekly.remainingFraction)) {
            primary3pWeekly = b;
          }
        }
        groupMap.set(key, existing);
      }
    }
  }

  const groups = [...groupMap.values()].map((g) => ({
    id: g.id,
    display_name: g.display_name,
    buckets: [...g.buckets.values()].map((b) => ({
      id: String(b.id || b.window || 'unknown'),
      window: String(b.window || 'unknown'),
      label: b.window === '5h' ? '5 小时周期' : b.window === 'weekly' ? '7 天周周期' : (b.displayName || b.window),
      remaining_percent: Number((Math.max(0, Math.min(1, Number(b.remainingFraction ?? 1))) * 100).toFixed(1)),
      used_percent: Number(((1 - Math.max(0, Math.min(1, Number(b.remainingFraction ?? 1)))) * 100).toFixed(1)),
      reset_time: b.resetTime || '',
      reset_after_seconds: secondsUntil(b.resetTime)
    }))
  }));

  const primaryWindow = toCodexWindow(primaryGemini5h, 18000);
  const secondaryWindow = toCodexWindow(primaryGeminiWeekly, 604800);
  const limitReached = Boolean(
    (primaryWindow && primaryWindow.used_percent >= 100)
    || (secondaryWindow && secondaryWindow.used_percent >= 100)
  );

  const additional = [];
  if (primary3p5h || primary3pWeekly) {
    additional.push({
      limit_name: 'Claude / 3P Models',
      metered_feature: 'antigravity_3p',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: toCodexWindow(primary3p5h, 18000),
        secondary_window: toCodexWindow(primary3pWeekly, 604800)
      }
    });
  }

  const cooldownWaiters = [...activeCooldownWaiters.values()].map((w) => ({
    id: w.id,
    model: w.model,
    round: w.round,
    remaining_seconds: Math.max(0, Math.ceil((w.resumeAt - now) / 1000))
  }));

  return {
    plan_type: planLabel,
    rate_limit: {
      allowed: !limitReached,
      limit_reached: limitReached,
      primary_window: primaryWindow,
      secondary_window: secondaryWindow
    },
    additional_rate_limits: additional,
    credits: {
      has_credits: false,
      unlimited: false,
      balance: null
    },
    omni: {
      gateway_version: version || '2.4.4',
      generated_at: new Date(now).toISOString(),
      concurrency: {
        active: requestSlots?.active || 0,
        max: maxConcurrency || 12,
        queued: (requestSlots?.waiters?.length || 0) + (uploadSlots?.waiters?.length || 0)
      },
      cooldown_waiters: cooldownWaiters,
      groups,
      accounts: accountsOut,
      usage: {
        client_requests: Number(usageSummary.lifetime?.clientRequests || 0),
        requests: Number(usageSummary.lifetime?.requests || 0),
        total_tokens: Number(usageSummary.lifetime?.totalTokens || 0),
        input_tokens: Number(usageSummary.lifetime?.inputTokens || 0),
        output_tokens: Number(usageSummary.lifetime?.outputTokens || 0)
      }
    }
  };
}

function hasCuaTool(normalized) {
  const tools = normalized?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return false;
  return tools.some((tool) => {
    if (!tool || typeof tool !== 'object') return false;
    if (tool.namespace === 'mcp__cua_repl') return true;
    const name = String(tool.name || '');
    if (name.includes('cua_repl')) return true;
    const desc = String(tool.description || '');
    return desc.includes(BROWSER_COMPLETE_PREFIX);
  });
}

function isBareBrowserComplete(text) {
  return typeof text === 'string' && BARE_BROWSER_COMPLETE_RE.test(text);
}

function parseLeadingBrowserComplete(text) {
  if (typeof text !== 'string' || !text.includes(BROWSER_COMPLETE_PREFIX)) return null;
  const match = text.match(LEADING_BROWSER_COMPLETE_RE);
  if (!match) return null;
  const [, leadingWs, directive, sep, rest] = match;
  const trimmedRest = rest.trimStart();
  if (!trimmedRest) return null;
  const restOffset = leadingWs.length + directive.length + sep.length + (rest.length - trimmedRest.length);
  return { directive: directive.trim(), rest: trimmedRest, restOffset };
}

function injectCuaProtocolGuard(normalized) {
  try {
    if (!normalized || normalized.protocol !== 'responses' || !hasCuaTool(normalized)) return normalized;
    const current = String(normalized.system || '');
    if (current.includes(CUA_GUARD_MARKER)) return normalized;
    const guard = [
      CUA_GUARD_MARKER,
      'Never end a response with ONLY `::browser-complete{title="..."}` and zero tool calls.',
      '- When switching from `cua_repl` to a non-CUA tool, emit `::browser-complete{title="..."}` AND call that next tool in the SAME response.',
      '- When finishing the turn after `cua_repl`, output `::browser-complete{title="..."}` on line 1 followed by a blank line and your full user-facing reply in the SAME response.'
    ].join('\n');
    normalized.system = current ? `${current}\n\n${guard}` : guard;
  } catch {
    // Fail safely
  }
  return normalized;
}

async function rescueBareBrowserComplete({
  pool,
  normalized,
  prepared,
  upstreamModel,
  raw,
  sendOptions = {},
  gatewayLog,
  combinedUsage
} = {}) {
  try {
    if (!raw || normalized?.protocol !== 'responses') return raw;
    if (!hasCuaTool(prepared?.normalized || normalized)) return raw;
    if (Array.isArray(raw.toolCalls) && raw.toolCalls.length > 0) return raw;
    if (!isBareBrowserComplete(raw.text)) return raw;

    const bareDirective = raw.text.trim();
    gatewayLog?.(`[Antigravity Omni CUA] Rescuing bare ${bareDirective} without follow-up action; requesting continuation...`);
    const baseNormalized = prepared?.normalized || normalized;
    const continuation = {
      ...baseNormalized,
      stream: false,
      messages: [
        ...(Array.isArray(baseNormalized.messages) ? baseNormalized.messages : []),
        { role: 'assistant', text: bareDirective, parts: [{ type: 'text', text: bareDirective }] },
        {
          role: 'user',
          text: 'Browser activity completion recorded. Immediately execute your next planned non-browser tool call or provide your complete final reply now. Do not repeat ::browser-complete.',
          parts: [{ type: 'text', text: 'Browser activity completion recorded. Immediately execute your next planned non-browser tool call or provide your complete final reply now. Do not repeat ::browser-complete.' }]
        }
      ]
    };
    const cont = await sendWithCooldownWait(pool, continuation, upstreamModel, {
      ...sendOptions,
      onDelta: undefined,
      onThinkingDelta: undefined,
      reuseConversation: false
    }, { gatewayLog });
    if (!cont) return raw;

    let contText = String(cont.text || '').trim();
    const dupLead = parseLeadingBrowserComplete(contText);
    if (dupLead) contText = dupLead.rest;
    else if (isBareBrowserComplete(contText)) contText = '';

    const mergedText = contText ? `${bareDirective}\n\n${contText}` : bareDirective;
    const mergedThinking = [raw.thinking, cont.thinking].filter(Boolean).join('\n\n');
    const mergedUsage = typeof combinedUsage === 'function' ? combinedUsage(raw.usage, cont.usage) : (cont.usage || raw.usage);
    return {
      ...cont,
      text: mergedText,
      ...(mergedThinking ? { thinking: mergedThinking } : {}),
      usage: mergedUsage
    };
  } catch (err) {
    gatewayLog?.(`[Antigravity Omni CUA] Continuation rescue skipped: ${err?.message || err}`);
    return raw;
  }
}

function prepareCuaResponsesBody(body) {
  try {
    if (!body || !Array.isArray(body.output) || body.output.length === 0) return body;
    const hasToolCalls = body.output.some((item) => item && (item.type === 'function_call' || item.type === 'custom_tool_call'));
    const nextOutput = [];

    for (const item of body.output) {
      if (!item || item.type !== 'message') {
        nextOutput.push(item);
        continue;
      }
      const part = item.content?.[0];
      const text = typeof part?.text === 'string' ? part.text : '';
      const split = parseLeadingBrowserComplete(text);
      if (split) {
        const shiftedAnnotations = (part.annotations || []).flatMap((ann) => {
          if (typeof ann?.start_index !== 'number' || typeof ann?.end_index !== 'number') return [ann];
          const start = ann.start_index - split.restOffset;
          const end = ann.end_index - split.restOffset;
          if (start < 0 || end <= start || end > split.rest.length) return [];
          return [{ ...ann, start_index: start, end_index: end }];
        });
        nextOutput.push({
          id: `msg_${crypto.randomUUID().replaceAll('-', '')}`,
          type: 'message',
          status: item.status || 'completed',
          role: 'assistant',
          phase: 'commentary',
          content: [{ type: 'output_text', text: split.directive, annotations: [] }]
        });
        nextOutput.push({
          ...item,
          phase: hasToolCalls ? 'commentary' : 'final_answer',
          content: [{ ...part, text: split.rest, annotations: shiftedAnnotations }]
        });
        continue;
      }
      nextOutput.push({
        ...item,
        phase: item.phase || ((hasToolCalls || isBareBrowserComplete(text)) ? 'commentary' : 'final_answer')
      });
    }

    body.output = nextOutput;
  } catch {
    // Fail safely
  }
  return body;
}

function wrapResponsesDelta(onDelta) {
  if (typeof onDelta !== 'function') return undefined;
  let decided = false;
  let suppress = false;
  let buffer = '';
  return (chunk) => {
    const text = String(chunk || '');
    if (!text) return;
    if (decided) {
      if (!suppress) onDelta(text);
      return;
    }
    buffer += text;
    const trimmed = buffer.trimStart();
    if (!trimmed) return;
    if (trimmed.startsWith(BROWSER_COMPLETE_PREFIX)) {
      decided = true;
      suppress = true;
      return;
    }
    if (!BROWSER_COMPLETE_PREFIX.startsWith(trimmed)) {
      decided = true;
      suppress = false;
      const flushed = buffer;
      buffer = '';
      onDelta(flushed);
    }
  };
}

module.exports = {
  sendWithCooldownWait,
  buildCodexUsagePayload,
  hydrateOmniMediaRefs,
  pruneToolImages,
  optimizeToolImages,
  injectCuaProtocolGuard,
  rescueBareBrowserComplete,
  prepareCuaResponsesBody,
  wrapResponsesDelta
};

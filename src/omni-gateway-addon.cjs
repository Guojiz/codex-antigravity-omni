'use strict';

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const MAX_COOLDOWN_WAIT_ROUNDS = Math.max(1, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_ROUNDS) || 4);
const MAX_SINGLE_WAIT_SECONDS = Math.max(10, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_SECONDS) || 180);
const MAX_QUOTA_WAIT_SECONDS = Math.max(30, Number(process.env.ANTIGRAVITY_OMNI_MAX_QUOTA_WAIT_SECONDS) || 600);
const AUTO_RESUME_ENABLED_DEFAULT = process.env.ANTIGRAVITY_OMNI_AUTO_RESUME !== '0';
const AUTO_RESUME_MAX_CONCURRENT = Math.max(1, Math.min(4, Number(process.env.ANTIGRAVITY_OMNI_AUTO_RESUME_CONCURRENCY) || 2));
const AUTO_RESUME_STAGGER_MS = Math.max(0, Number(process.env.ANTIGRAVITY_OMNI_AUTO_RESUME_STAGGER_MS) || 3000);
const RECOVERY_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;
const RECOVERY_REFRESH_MIN_INTERVAL_MS = 30 * 1000;
const RECOVERY_ACTIVE_POLL_MS = 60 * 1000;
const RECOVERY_IDLE_POLL_MS = 5 * 60 * 1000;
const GEMINI_FIVE_HOUR_RESERVE = 0.10;
const GEMINI_WEEKLY_RESERVE = 0.05;
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MODEL_RE = /^[a-zA-Z0-9._:/-]{1,120}$/;
const SAFE_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

const activeCooldownWaiters = new Map();
const recoveryListeners = new Set();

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
const MAX_RECENT_RECOVERY_EVENTS = 20;
const MAX_PENDING_RECOVERY_ENTRIES = 64;

const recoveryRuntime = {
  started: false,
  enabled: AUTO_RESUME_ENABLED_DEFAULT,
  configDir: path.join(os.homedir(), '.antigravity-gateway'),
  stateFilePath: '',
  accountPool: null,
  quotaManager: null,
  upstreamPools: [],
  gatewayLog: null,
  now: () => Date.now(),
  resumeRunner: null,
  threadLookup: null,
  timer: null,
  nextCheckAt: 0,
  checking: false,
  lastAccountRefreshAt: new Map(),
  lastGroupAvailable: new Map(),
  lastThreadSuccessAt: new Map(),
  pending: new Map(),
  recentEvents: [],
  activeResumes: 0,
  staggerMs: AUTO_RESUME_STAGGER_MS,
  maxConcurrentResumes: AUTO_RESUME_MAX_CONCURRENT
};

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
          '-nostdin', '-y', '-protocol_whitelist', 'file', '-i', inPath,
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

/**
 * Cross-model signature sanitizer for DirectAntigravityProvider request.contents:
 * 1. Gemini targets strictly require `thoughtSignature` on historical `functionCall` parts.
 *    When a thread previously used Claude or switched Gemini reasoning levels, historical
 *    functionCalls may lack a Gemini thoughtSignature; attach Google's documented
 *    `skip_thought_signature_validator` sentinel so Gemini accepts the history cleanly.
 * 2. Claude targets strictly require `signature` on every `thinking` (`thought: true`) block.
 *    Drop unsigned `thought: true` parts (and strip any Gemini validator sentinel) so
 *    Anthropic never rejects with `messages.N.content.0.thinking.signature: Field required`.
 */
function sanitizeDirectRequestContents(contents, model = '', { gatewayLog } = {}) {
  try {
    if (!Array.isArray(contents) || contents.length === 0) return contents;
    const target = String(model || '').replace(/^models\//, '').toLowerCase();
    const isGemini = /^gemini(?:-|\/|$)/.test(target);
    const isClaude = /claude/.test(target);
    if (!isGemini && !isClaude) return contents;

    let patchedCalls = 0;
    let droppedUnsignedThoughts = 0;
    let changed = false;

    const sanitized = contents.map((content) => {
      if (!content || content.role !== 'model' || !Array.isArray(content.parts) || content.parts.length === 0) {
        return content;
      }
      let contentChanged = false;
      const nextParts = [];

      for (const part of content.parts) {
        if (!part || typeof part !== 'object') {
          nextParts.push(part);
          continue;
        }

        if (isClaude) {
          if (part.thought === true && (!part.thoughtSignature || typeof part.thoughtSignature !== 'string' || !part.thoughtSignature.trim())) {
            droppedUnsignedThoughts += 1;
            contentChanged = true;
            continue;
          }
          if (part.thoughtSignature === SKIP_THOUGHT_SIGNATURE_VALIDATOR) {
            const { thoughtSignature: _drop, ...rest } = part;
            nextParts.push(rest);
            contentChanged = true;
            continue;
          }
          nextParts.push(part);
          continue;
        }

        if (isGemini) {
          if (part.functionCall && (!part.thoughtSignature || typeof part.thoughtSignature !== 'string' || !part.thoughtSignature.trim())) {
            nextParts.push({ ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR });
            patchedCalls += 1;
            contentChanged = true;
            continue;
          }
          nextParts.push(part);
        }
      }

      if (!contentChanged) return content;
      changed = true;
      if (nextParts.length === 0) {
        return { ...content, parts: [{ text: '' }] };
      }
      return { ...content, parts: nextParts };
    });

    if (changed) {
      if (patchedCalls > 0) {
        gatewayLog?.(`[Antigravity Omni Compat] 为 ${model} 补齐 ${patchedCalls} 个跨模型历史 functionCall 的 thoughtSignature 兼容标记`);
      }
      if (droppedUnsignedThoughts > 0) {
        gatewayLog?.(`[Antigravity Omni Compat] 为 ${model} 清理 ${droppedUnsignedThoughts} 个缺少 signature 的历史 thinking 块`);
      }
      return sanitized;
    }
  } catch {
    // Fail safely without disrupting the turn.
  }
  return contents;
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

function opaqueAccountId(rawId, providerType = 'antigravity') {
  const digest = crypto.createHash('sha256').update(`${providerType}:${String(rawId || '')}`).digest('hex').slice(0, 12);
  return `acct_${digest}`;
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return true;
  let hostname = raw;
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    if (end < 0) return false;
    hostname = hostname.slice(1, end);
  } else {
    const colon = hostname.lastIndexOf(':');
    if (colon > -1 && hostname.indexOf(':') === colon) {
      hostname = hostname.slice(0, colon);
    }
  }
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function isLoopbackAddress(addr) {
  const s = String(addr || '').trim().toLowerCase();
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1';
}

function isSafeLocalRequest(req, dashboardAccess, { strictLoopback = false } = {}) {
  const remoteAddr = req?.socket?.remoteAddress || '';
  const allowedByIp = strictLoopback
    ? isLoopbackAddress(remoteAddr)
    : (dashboardAccess?.allows ? dashboardAccess.allows(remoteAddr) : isLoopbackAddress(remoteAddr));
  if (!allowedByIp) return false;

  const headers = req?.headers || {};
  if (strictLoopback && !String(headers.host || '').trim()) return false;
  if (headers.host && !isLoopbackHostHeader(headers.host)) return false;

  const secFetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'none' && secFetchSite !== 'same-origin') return false;

  const origin = String(headers.origin || '').trim();
  if (origin) {
    try {
      const u = new URL(origin);
      if (!isLoopbackHostHeader(u.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function quotaGroupForModel(model, pool = null) {
  if (pool?.providerType === 'gemini') return 'gemini-gxu';
  const m = String(model || '').replace(/^models\//, '').trim().toLowerCase();
  if (/^(?:claude|gpt|o1|o3|o4|chatgpt)(?:-|\/|$)/.test(m)) return '3p';
  if (/^gemini(?:-|\/|$)/.test(m)) return 'gemini';
  return 'gemini';
}

function groupDisplayLabel(groupId) {
  if (groupId === 'gemini') return 'Gemini';
  if (groupId === '3p') return 'Claude / 3P';
  if (groupId === 'gemini-gxu') return 'Gemini GXU';
  return groupId || 'Antigravity';
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function reqHeader(req, name) {
  const val = req?.headers?.[name];
  return Array.isArray(val) ? val[0] : val;
}

function extractCodexSessionMeta(req, payload = {}, normalized = {}, identity = {}) {
  const rawSession = firstNonEmpty(
    reqHeader(req, 'x-codex-session-id'),
    reqHeader(req, 'session_id'),
    reqHeader(req, 'session-id'),
    reqHeader(req, 'x-session-id'),
    reqHeader(req, 'x-thread-id'),
    reqHeader(req, 'conversation-id'),
    reqHeader(req, 'x-conversation-id'),
    payload?.prompt_cache_key,
    payload?.metadata?.session_id,
    payload?.metadata?.thread_id
  );
  const threadId = UUID_RE.test(rawSession) ? rawSession.toLowerCase() : '';
  const requestedModel = firstNonEmpty(payload?.model, normalized?.model);
  const rawEffort = String(payload?.reasoning?.effort ?? payload?.reasoning_effort ?? '').trim().toLowerCase();
  const reasoningEffort = SAFE_EFFORTS.has(rawEffort) ? rawEffort : '';
  const toolCount = Array.isArray(normalized?.tools) ? normalized.tools.length : 0;
  const clientLabel = String(identity?.clientLabel || reqHeader(req, 'user-agent') || '');
  const isCodexClient = /codex/i.test(clientLabel) || Boolean(threadId);
  // Exclude auxiliary / title / guardian micro-tasks (typically <= 3 tools or explicit auxiliaryScope)
  const isMainConversation = Boolean(
    threadId
    && isCodexClient
    && !identity?.auxiliaryScope
    && toolCount > 3
  );
  return {
    threadId,
    requestedModel: SAFE_MODEL_RE.test(requestedModel) ? requestedModel : '',
    reasoningEffort,
    clientLabel: clientLabel.slice(0, 64),
    toolCount,
    isMainConversation
  };
}

function allConfiguredPools(extraPool = null, extraQuotaManager = null) {
  const pairs = [];
  const seen = new Set();
  const add = (accountPool, quotaManager) => {
    if (!accountPool || seen.has(accountPool)) return;
    seen.add(accountPool);
    pairs.push({ accountPool, quotaManager: quotaManager || accountPool.quotaManager || null });
  };
  add(extraPool, extraQuotaManager);
  add(recoveryRuntime.accountPool, recoveryRuntime.quotaManager);
  for (const item of recoveryRuntime.upstreamPools || []) {
    add(item?.accountPool, item?.quotaManager);
  }
  return pairs;
}

const USABLE_ACCOUNT_STATES = new Set(['available', 'cooldown', 'quota_protected']);

function isUsableAccountStatus(acc) {
  if (!acc || acc.enabled === false) return false;
  if (acc.state && !USABLE_ACCOUNT_STATES.has(String(acc.state))) return false;
  if (acc.healthState && acc.healthState !== 'available') return false;
  return true;
}

function inspectQuotaGroups(pools, now = recoveryRuntime.now()) {
  const groupStates = new Map();

  const ensureGroup = (groupId) => {
    let g = groupStates.get(groupId);
    if (!g) {
      g = {
        id: groupId,
        available: false,
        known: false,
        protected: false,
        earliestResetAt: 0,
        blockingResetTime: '',
        accounts: [],
        recoveredAccounts: []
      };
      groupStates.set(groupId, g);
    }
    return g;
  };

  for (const { accountPool, quotaManager } of pools) {
    if (!accountPool?.status) continue;
    const statuses = accountPool.status();
    for (const acc of statuses) {
      if (!isUsableAccountStatus(acc)) continue;
      const snap = quotaManager?.peek?.(acc.id) || quotaManager?.get?.(acc.id) || null;
      const protection = quotaManager?.protection?.(acc.id) || null;
      if (!snap || !Array.isArray(snap.groups)) continue;

      for (const grp of snap.groups) {
        const groupId = String(grp.id || '').trim();
        if (!groupId) continue;
        const state = ensureGroup(groupId);
        state.known = true;

        const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
        const b5h = buckets.find((b) => String(b.window || '').toLowerCase() === '5h' || String(b.id || '').toLowerCase().endsWith('-5h'));
        const bWeekly = buckets.find((b) => String(b.window || '').toLowerCase() === 'weekly' || String(b.id || '').toLowerCase().endsWith('-weekly'));
        const rem5h = b5h && b5h.remainingFraction != null ? Number(b5h.remainingFraction) : null;
        const remWeekly = bWeekly && bWeekly.remainingFraction != null ? Number(bWeekly.remainingFraction) : null;

        let accAvailable = true;
        let accProtected = false;
        let blockingResetIso = '';

        if (groupId === 'gemini' || groupId === 'gemini-gxu') {
          const p5h = protection?.fiveHour?.protected === true || (rem5h !== null && rem5h + 1e-9 < GEMINI_FIVE_HOUR_RESERVE);
          const pWeekly = protection?.weekly?.protected === true || (remWeekly !== null && remWeekly + 1e-9 < GEMINI_WEEKLY_RESERVE);
          accProtected = Boolean(protection?.protected || p5h || pWeekly);
          accAvailable = !accProtected && grp.available !== false;
          if (p5h) blockingResetIso = b5h?.resetTime || protection?.fiveHour?.resetTime || '';
          else if (pWeekly) blockingResetIso = bWeekly?.resetTime || protection?.weekly?.resetTime || '';
        } else {
          const empty5h = rem5h !== null && rem5h <= 0;
          const emptyWeekly = remWeekly !== null && remWeekly <= 0;
          accAvailable = !empty5h && !emptyWeekly && grp.available !== false;
          if (empty5h) blockingResetIso = b5h?.resetTime || '';
          else if (emptyWeekly) blockingResetIso = bWeekly?.resetTime || '';
        }

        state.accounts.push({
          accountId: acc.id,
          accountPool,
          quotaManager,
          available: accAvailable,
          protected: accProtected,
          blockingResetIso
        });

        if (accAvailable) {
          state.available = true;
          state.recoveredAccounts.push({ accountId: acc.id, accountPool });
        } else {
          if (accProtected) state.protected = true;
          const ts = blockingResetIso ? Date.parse(blockingResetIso) : NaN;
          if (Number.isFinite(ts) && (state.earliestResetAt === 0 || ts < state.earliestResetAt)) {
            state.earliestResetAt = ts;
            state.blockingResetTime = blockingResetIso;
          }
        }
      }
    }
  }

  // If at least one account is available, group is not blocked
  for (const state of groupStates.values()) {
    if (state.available) {
      state.protected = false;
    }
  }
  return groupStates;
}

function clearStaleCooldownsForGroup(groupId, recoveredAccounts, { gatewayLog, allGroups = null } = {}) {
  const now = recoveryRuntime.now();
  let cleared = 0;
  for (const { accountId, accountPool } of recoveredAccounts || []) {
    const entry = accountPool?.entries?.get?.(accountId);
    if (!entry) continue;
    if (entry.modelCooldowns instanceof Map) {
      for (const [m, until] of [...entry.modelCooldowns.entries()]) {
        if (until > now && quotaGroupForModel(m, accountPool) === groupId) {
          entry.modelCooldowns.delete(m);
          cleared += 1;
        }
      }
    }
    const hasOtherBlockedGroup = allGroups
      ? [...allGroups.values()].some((g) => g.id !== groupId && g.accounts.some((a) => a.accountId === accountId && !a.available))
      : false;
    if (!hasOtherBlockedGroup && entry.cooldownUntil > now && (entry.healthState === 'available' || !entry.healthState)) {
      entry.cooldownUntil = 0;
      cleared += 1;
    }
  }
  if (cleared > 0) {
    gatewayLog?.(`[Antigravity Omni Recovery] 额度组 ${groupId} 已确认恢复，已自动清理 ${cleared} 项过期冷却锁定`);
  }
  return cleared;
}

function emitQuotaRecovered(groupId) {
  for (const listener of [...recoveryListeners]) {
    try {
      listener(groupId);
    } catch { /* ignore */ }
  }
}

function waitForGroupRecoveryOrTimeout(ms, { group, signal, wakeOnRecovery = true } = {}) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || new Error('Request aborted'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      recoveryListeners.delete(onRecovered);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason || new Error('Request aborted'));
    };
    const onRecovered = (recoveredGroup) => {
      if (settled) return;
      if (!group || recoveredGroup === group) {
        settled = true;
        cleanup();
        resolve({ reason: 'quota_recovered', group: recoveredGroup });
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ reason: 'timeout' });
    }, ms);
    timer.unref?.();
    if (wakeOnRecovery) recoveryListeners.add(onRecovered);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function poolModelCooldownSeconds(pool, model, now) {
  if (!pool?.entries || typeof pool.entries.values !== 'function') return 0;
  let earliest = 0;
  for (const entry of pool.entries.values()) {
    if (!entry || entry.account?.enabled === false) continue;
    if (entry.healthState && entry.healthState !== 'available') continue;
    const until = Math.max(
      Number(entry.modelCooldowns?.get?.(model) || 0),
      Number(entry.cooldownUntil || 0)
    );
    if (until > now && (earliest === 0 || until < earliest)) {
      earliest = until;
    }
  }
  return earliest > now ? Math.ceil((earliest - now) / 1000) : 0;
}

function isUpstreamQuotaError(error) {
  if (!error) return false;
  const status = Number(error.status || error.upstreamStatus || 0);
  const code = String(error.code || '').toLowerCase();
  const msg = `${error.message || ''} ${error.details || ''}`;
  if (code === 'account_quota_protected') return true;
  if (code === 'account_pool_unavailable') {
    if (/不支持该模型|model_unsupported|没有可用于模型/.test(msg) && !(Number(error.retryAfterSeconds) > 0)) {
      return false;
    }
    return status === 429 || Number(error.retryAfterSeconds) > 0;
  }
  if (status === 429) return true;
  if (/resource has been exhausted|quota.*exhausted|rate[\s_-]?limit|too many requests/i.test(msg)) return true;
  return false;
}

function classifyQuotaError(error, { pool = null, quotaManager = null, model = '', now = recoveryRuntime.now() } = {}) {
  if (!isUpstreamQuotaError(error)) return null;

  const group = quotaGroupForModel(model, pool);
  const code = String(error?.code || '').toLowerCase();
  const pairs = allConfiguredPools(pool, quotaManager);
  const groups = inspectQuotaGroups(pairs, now);
  const groupState = groups.get(group) || null;

  const explicitRetry = Number(error?.retryAfterSeconds || 0);
  const poolCooldownSec = poolModelCooldownSeconds(pool, model, now);
  const groupResetSec = groupState && !groupState.available && groupState.earliestResetAt > 0
    ? Math.max(3, Math.ceil((groupState.earliestResetAt - now) / 1000) + 3)
    : 0;
  const expectedResetAt = groupState?.blockingResetTime
    || (explicitRetry > 0 ? new Date(now + explicitRetry * 1000).toISOString() : '')
    || (poolCooldownSec > 0 ? new Date(now + poolCooldownSec * 1000).toISOString() : '');

  if (code === 'account_quota_protected') {
    return {
      kind: 'quota_protected',
      group,
      retrySeconds: groupResetSec > 0 ? groupResetSec : (groupState?.earliestResetAt > 0 ? 5 : 60),
      expectedResetAt,
      maxWaitSeconds: MAX_QUOTA_WAIT_SECONDS
    };
  }

  if (code === 'account_pool_unavailable' && Number.isFinite(explicitRetry) && explicitRetry > 0) {
    // If quotaManager already knows the bucket is depleted for a long window, trust the real reset time.
    if (groupState && !groupState.available && groupResetSec > explicitRetry) {
      return {
        kind: 'quota_reset',
        group,
        retrySeconds: groupResetSec,
        expectedResetAt,
        maxWaitSeconds: MAX_QUOTA_WAIT_SECONDS
      };
    }
    return {
      kind: 'cooldown',
      group,
      retrySeconds: explicitRetry,
      expectedResetAt,
      maxWaitSeconds: MAX_SINGLE_WAIT_SECONDS
    };
  }

  // Upstream 429 / Resource has been exhausted (first hit before pool cooldown error is synthesized)
  if (groupState && !groupState.available && groupResetSec > 0) {
    return {
      kind: 'upstream_quota_exhausted',
      group,
      retrySeconds: groupResetSec,
      expectedResetAt,
      maxWaitSeconds: MAX_QUOTA_WAIT_SECONDS
    };
  }

  const fallbackSec = explicitRetry > 0 ? explicitRetry : (poolCooldownSec > 0 ? poolCooldownSec : 0);
  return {
    kind: 'upstream_quota_exhausted',
    group,
    retrySeconds: fallbackSec > 0 ? fallbackSec : null,
    expectedResetAt,
    maxWaitSeconds: fallbackSec > 0 && fallbackSec <= MAX_SINGLE_WAIT_SECONDS ? MAX_SINGLE_WAIT_SECONDS : MAX_QUOTA_WAIT_SECONDS
  };
}

function resolveRecoveryStatePath() {
  if (recoveryRuntime.stateFilePath) return recoveryRuntime.stateFilePath;
  return path.join(recoveryRuntime.configDir, 'state', 'omni-quota-recovery.json');
}

function persistRecoveryState() {
  try {
    const filePath = resolveRecoveryStatePath();
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      version: 1,
      enabled: recoveryRuntime.enabled,
      updatedAt: new Date(recoveryRuntime.now()).toISOString(),
      pending: [...recoveryRuntime.pending.values()],
      recentEvents: recoveryRuntime.recentEvents.slice(-MAX_RECENT_RECOVERY_EVENTS)
    };
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    // Never crash gateway on persistence errors
  }
}

function loadRecoveryState() {
  try {
    const filePath = resolveRecoveryStatePath();
    if (!fs.existsSync(filePath)) return;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return;
    if (typeof parsed.enabled === 'boolean' && process.env.ANTIGRAVITY_OMNI_AUTO_RESUME === undefined) {
      recoveryRuntime.enabled = parsed.enabled;
    }
    const now = recoveryRuntime.now();
    recoveryRuntime.pending.clear();
    for (const item of Array.isArray(parsed.pending) ? parsed.pending : []) {
      if (!item || typeof item !== 'object' || !UUID_RE.test(String(item.threadId || ''))) continue;
      const failedTs = Date.parse(item.failedAt || '') || 0;
      if (failedTs > 0 && now - failedTs > RECOVERY_ENTRY_TTL_MS) continue;
      const normalizedItem = {
        ...item,
        threadId: String(item.threadId).toLowerCase(),
        // If gateway restarted mid-resume before attempt finished, return to waiting_quota if attempts == 0
        status: item.status === 'resuming' ? (Number(item.attempts || 0) > 0 ? 'resume_failed' : 'waiting_quota') : item.status
      };
      recoveryRuntime.pending.set(normalizedItem.threadId, normalizedItem);
    }
    if (Array.isArray(parsed.recentEvents)) {
      recoveryRuntime.recentEvents = parsed.recentEvents.slice(-MAX_RECENT_RECOVERY_EVENTS);
    }
  } catch {
    // Ignore corrupt state file
  }
}

function pushRecoveryEvent(event) {
  recoveryRuntime.recentEvents.push({
    at: new Date(recoveryRuntime.now()).toISOString(),
    ...event
  });
  if (recoveryRuntime.recentEvents.length > MAX_RECENT_RECOVERY_EVENTS) {
    recoveryRuntime.recentEvents = recoveryRuntime.recentEvents.slice(-MAX_RECENT_RECOVERY_EVENTS);
  }
}

function pruneRecoveryEntries() {
  const now = recoveryRuntime.now();
  for (const [id, item] of recoveryRuntime.pending.entries()) {
    const ts = Date.parse(item.updatedAt || item.failedAt || '') || 0;
    if (ts > 0 && now - ts > RECOVERY_ENTRY_TTL_MS) {
      recoveryRuntime.pending.delete(id);
    }
  }
  while (recoveryRuntime.pending.size > MAX_PENDING_RECOVERY_ENTRIES) {
    const oldestKey = recoveryRuntime.pending.keys().next().value;
    recoveryRuntime.pending.delete(oldestKey);
  }
}

function recordSessionSuccess(omniSession, resolvedModel = '') {
  if (!omniSession?.threadId || !UUID_RE.test(omniSession.threadId)) return;
  const now = recoveryRuntime.now();
  const tid = omniSession.threadId.toLowerCase();
  recoveryRuntime.lastThreadSuccessAt.set(tid, now);

  const existing = recoveryRuntime.pending.get(tid);
  if (existing && (existing.status === 'waiting_quota' || existing.status === 'resume_failed')) {
    existing.status = 'already_active';
    existing.updatedAt = new Date(now).toISOString();
    existing.resolvedModel = resolvedModel || existing.resolvedModel;
    persistRecoveryState();
  }
}

function recordQuotaInterruptedSession(omniSession, {
  resolvedModel = '',
  quotaGroup = 'gemini',
  reason = 'quota_exhausted',
  errorMessage = '',
  expectedResetAt = ''
} = {}) {
  if (!omniSession?.isMainConversation || !omniSession?.threadId || !UUID_RE.test(omniSession.threadId)) {
    return null;
  }
  const now = recoveryRuntime.now();
  const tid = omniSession.threadId.toLowerCase();
  // Strictly keep the exact model the user selected — never downgrade or switch models.
  const modelToResume = (omniSession.requestedModel && SAFE_MODEL_RE.test(omniSession.requestedModel))
    ? omniSession.requestedModel
    : (SAFE_MODEL_RE.test(resolvedModel) ? resolvedModel : '');
  if (!modelToResume) return null;

  const existing = recoveryRuntime.pending.get(tid);
  if (existing && existing.status === 'resuming') {
    existing.updatedAt = new Date(now).toISOString();
    existing.lastAttemptError = String(errorMessage || '').slice(0, 240);
    if (expectedResetAt) existing.expectedResetAt = expectedResetAt;
    persistRecoveryState();
    return existing;
  }
  if (
    existing
    && Number(existing.attempts || 0) >= 1
    && existing.quotaGroup === quotaGroup
    && ((expectedResetAt && existing.expectedResetAt === expectedResetAt) || (now - (Date.parse(existing.updatedAt || '') || 0) < 10 * 60 * 1000))
  ) {
    // Already attempted auto-resume for this outage; keep attempts >= 1 so watcher does not loop infinitely.
    existing.updatedAt = new Date(now).toISOString();
    existing.lastAttemptError = String(errorMessage || '').slice(0, 240);
    persistRecoveryState();
    return existing;
  }

  const entry = {
    threadId: tid,
    model: modelToResume,
    resolvedModel: SAFE_MODEL_RE.test(resolvedModel) ? resolvedModel : modelToResume,
    reasoningEffort: SAFE_EFFORTS.has(omniSession.reasoningEffort) ? omniSession.reasoningEffort : '',
    quotaGroup,
    reason,
    errorMessage: String(errorMessage || '').slice(0, 240),
    failedAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    expectedResetAt: expectedResetAt || '',
    status: 'waiting_quota',
    attempts: 0,
    lastAttemptError: ''
  };

  recoveryRuntime.pending.set(tid, entry);
  pruneRecoveryEntries();
  persistRecoveryState();
  recoveryRuntime.gatewayLog?.(
    `[Antigravity Omni Recovery] 已登记额度中断会话 ${tid.slice(0, 8)} (模型=${entry.model}, 额度组=${quotaGroup}${expectedResetAt ? `, 预计重置=${expectedResetAt}` : ''})，额度恢复后将自动续跑`
  );
  scheduleNextRecoveryCheck();
  return entry;
}

function discoverCodexBinary() {
  const candidates = [
    process.env.ANTIGRAVITY_OMNI_CODEX_BIN,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    path.join(os.homedir(), '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex'
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* ignore */ }
  }
  return 'codex';
}

function defaultLookupCodexThread(threadId) {
  if (!UUID_RE.test(threadId)) return null;
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT id, cwd, archived, source, title FROM threads WHERE id = ? LIMIT 1').get(threadId);
      if (!row) return null;
      return {
        id: String(row.id || ''),
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        archived: Number(row.archived || 0) === 1,
        source: typeof row.source === 'string' ? row.source : '',
        title: typeof row.title === 'string' ? row.title : ''
      };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function defaultResumeCodexThread(entry, threadMeta) {
  return new Promise((resolve, reject) => {
    if (!UUID_RE.test(entry.threadId)) {
      reject(new Error('Invalid thread UUID'));
      return;
    }
    if (!SAFE_MODEL_RE.test(entry.model)) {
      reject(new Error('Invalid model name'));
      return;
    }
    const codexBin = discoverCodexBinary();
    const spawnCwd = (threadMeta?.cwd && fs.existsSync(threadMeta.cwd)) ? threadMeta.cwd : os.homedir();
    const prompt = `[Antigravity Gateway 额度自动恢复] ${groupDisplayLabel(entry.quotaGroup)} 额度已恢复，已自动为你重新执行本会话（模型：${entry.model}）。请接着刚才因额度中断前的进度继续完成任务。`;
    const args = [
      'exec', 'resume',
      entry.threadId,
      '-m', entry.model,
      ...(entry.reasoningEffort && SAFE_EFFORTS.has(entry.reasoningEffort)
        ? ['-c', `model_reasoning_effort="${entry.reasoningEffort}"`]
        : []),
      '--skip-git-repo-check',
      prompt
    ];
    const child = spawn(codexBin, args, {
      cwd: spawnCwd,
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true, code });
      else reject(new Error(`codex exec resume exited with code ${code}${stderr ? `: ${stderr.trim().slice(0, 240)}` : ''}`));
    });
  });
}

async function resumePendingSessionsForGroup(groupId, { forceThreadId = '', modelOverride = '', effortOverride = '' } = {}) {
  const candidates = [];
  for (const entry of recoveryRuntime.pending.values()) {
    if (forceThreadId && entry.threadId !== forceThreadId.toLowerCase()) continue;
    if (forceThreadId) {
      if (entry.status !== 'waiting_quota' && entry.status !== 'resume_failed') continue;
    } else {
      if (entry.status !== 'waiting_quota') continue;
      if (Number(entry.attempts || 0) >= 1) continue;
    }
    if (groupId && entry.quotaGroup !== groupId) continue;
    candidates.push(entry);
  }
  if (candidates.length === 0) return { triggered: 0, skipped: 0 };

  let triggered = 0;
  let skipped = 0;
  const lookup = recoveryRuntime.threadLookup || defaultLookupCodexThread;
  const runner = recoveryRuntime.resumeRunner || defaultResumeCodexThread;

  for (const entry of candidates) {
    const failedTs = Date.parse(entry.failedAt || '') || 0;
    const lastOk = recoveryRuntime.lastThreadSuccessAt.get(entry.threadId) || 0;
    if (!forceThreadId && lastOk > failedTs) {
      entry.status = 'already_active';
      entry.updatedAt = new Date(recoveryRuntime.now()).toISOString();
      skipped += 1;
      continue;
    }

    const meta = lookup(entry.threadId);
    if (meta) {
      if (meta.archived) {
        entry.status = 'skipped_archived';
        entry.updatedAt = new Date(recoveryRuntime.now()).toISOString();
        skipped += 1;
        continue;
      }
      if (String(meta.source || '').includes('subagent') || meta.title === 'Guardian review') {
        entry.status = 'skipped_subagent';
        entry.updatedAt = new Date(recoveryRuntime.now()).toISOString();
        skipped += 1;
        continue;
      }
    }

    if (modelOverride && SAFE_MODEL_RE.test(modelOverride)) {
      entry.model = modelOverride;
    }
    if (effortOverride && SAFE_EFFORTS.has(effortOverride)) {
      entry.reasoningEffort = effortOverride;
    }

    while (recoveryRuntime.activeResumes >= recoveryRuntime.maxConcurrentResumes) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (triggered > 0 && recoveryRuntime.staggerMs > 0) {
      await new Promise((r) => setTimeout(r, recoveryRuntime.staggerMs));
    }

    entry.status = 'resuming';
    entry.attempts = Number(entry.attempts || 0) + 1;
    entry.updatedAt = new Date(recoveryRuntime.now()).toISOString();
    persistRecoveryState();

    triggered += 1;
    recoveryRuntime.activeResumes += 1;
    recoveryRuntime.gatewayLog?.(
      `[Antigravity Omni Recovery] 额度组 ${entry.quotaGroup} 已恢复，正在自动重启会话 ${entry.threadId.slice(0, 8)} (模型=${entry.model}${entry.reasoningEffort ? `, 思考=${entry.reasoningEffort}` : ''})`
    );

    // Run resume asynchronously without blocking the quota watcher loop
    void Promise.resolve()
      .then(() => runner(entry, meta))
      .then(() => {
        entry.status = 'resumed';
        entry.resumedAt = new Date(recoveryRuntime.now()).toISOString();
        entry.updatedAt = entry.resumedAt;
        entry.lastAttemptError = '';
        pushRecoveryEvent({
          type: 'session_resumed',
          thread_id: entry.threadId,
          model: entry.model,
          group: entry.quotaGroup
        });
        recoveryRuntime.gatewayLog?.(
          `[Antigravity Omni Recovery] 会话 ${entry.threadId.slice(0, 8)} 自动恢复执行完成`
        );
        persistRecoveryState();
      })
      .catch((err) => {
        entry.status = 'resume_failed';
        entry.updatedAt = new Date(recoveryRuntime.now()).toISOString();
        entry.lastAttemptError = String(err?.message || err).slice(0, 240);
        pushRecoveryEvent({
          type: 'session_resume_failed',
          thread_id: entry.threadId,
          model: entry.model,
          group: entry.quotaGroup,
          error: entry.lastAttemptError
        });
        recoveryRuntime.gatewayLog?.(
          `[Antigravity Omni Recovery] 会话 ${entry.threadId.slice(0, 8)} 自动恢复失败: ${entry.lastAttemptError}`
        );
        persistRecoveryState();
      })
      .finally(() => {
        recoveryRuntime.activeResumes = Math.max(0, recoveryRuntime.activeResumes - 1);
      });
  }

  persistRecoveryState();
  return { triggered, skipped };
}

async function refreshDepletedAccounts(pools, { force = false } = {}) {
  const now = recoveryRuntime.now();
  const jobs = [];
  for (const { accountPool, quotaManager } of pools) {
    if (!accountPool?.status || !quotaManager?.refreshAccount) continue;
    for (const acc of accountPool.status()) {
      if (!isUsableAccountStatus(acc)) continue;
      const lastAt = recoveryRuntime.lastAccountRefreshAt.get(acc.id) || 0;
      if (!force && now - lastAt < RECOVERY_REFRESH_MIN_INTERVAL_MS) continue;
      recoveryRuntime.lastAccountRefreshAt.set(acc.id, now);
      jobs.push(
        Promise.resolve()
          .then(() => quotaManager.refreshAccount(acc.id, { force: true, summaryOnly: true }))
          .catch(() => null)
      );
    }
  }
  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
}

async function checkQuotaRecoveryNow({ forceRefresh = false } = {}) {
  if (recoveryRuntime.checking) return getQuotaRecoveryStatus();
  recoveryRuntime.checking = true;
  try {
    const pools = allConfiguredPools();
    const now = recoveryRuntime.now();
    let groups = inspectQuotaGroups(pools, now);

    const hasWaitingSessions = [...recoveryRuntime.pending.values()].some((e) => e.status === 'waiting_quota');
    const hasInFlightWaiters = activeCooldownWaiters.size > 0;
    const hasBlockedOrOverdueGroup = [...groups.values()].some((g) => (
      !g.available || (g.earliestResetAt > 0 && g.earliestResetAt <= now + 5000)
    ));

    if (forceRefresh || hasWaitingSessions || hasInFlightWaiters || hasBlockedOrOverdueGroup) {
      await refreshDepletedAccounts(pools, { force: forceRefresh });
      groups = inspectQuotaGroups(pools, recoveryRuntime.now());
    }

    for (const [groupId, state] of groups.entries()) {
      const prevAvailable = recoveryRuntime.lastGroupAvailable.get(groupId);
      recoveryRuntime.lastGroupAvailable.set(groupId, state.available);

      if (state.available) {
        const transitioned = prevAvailable === false;
        const waitingForGroup = [...recoveryRuntime.pending.values()].some(
          (e) => e.status === 'waiting_quota' && e.quotaGroup === groupId
        );

        if (transitioned) {
          const cleared = clearStaleCooldownsForGroup(groupId, state.recoveredAccounts, {
            gatewayLog: recoveryRuntime.gatewayLog,
            allGroups: groups
          });
          emitQuotaRecovered(groupId);
          pushRecoveryEvent({ type: 'quota_recovered', group: groupId, cleared_cooldowns: cleared });
          recoveryRuntime.gatewayLog?.(
            `[Antigravity Omni Recovery] 额度组 ${groupId} 已重置恢复可用`
          );
        }
        if (waitingForGroup && recoveryRuntime.enabled) {
          if (!transitioned) {
            clearStaleCooldownsForGroup(groupId, state.recoveredAccounts, {
              gatewayLog: recoveryRuntime.gatewayLog,
              allGroups: groups
            });
          }
          await resumePendingSessionsForGroup(groupId);
        }
      }
    }
  } finally {
    recoveryRuntime.checking = false;
    scheduleNextRecoveryCheck();
  }
  return getQuotaRecoveryStatus();
}

function scheduleNextRecoveryCheck() {
  if (!recoveryRuntime.started) return;
  if (recoveryRuntime.timer) {
    clearTimeout(recoveryRuntime.timer);
    recoveryRuntime.timer = null;
  }
  const now = recoveryRuntime.now();
  const pools = allConfiguredPools();
  const groups = inspectQuotaGroups(pools, now);

  const hasWaiting = [...recoveryRuntime.pending.values()].some((e) => e.status === 'waiting_quota');
  const hasWaiters = activeCooldownWaiters.size > 0;
  let delayMs = (hasWaiting || hasWaiters) ? RECOVERY_ACTIVE_POLL_MS : RECOVERY_IDLE_POLL_MS;

  for (const state of groups.values()) {
    if (!state.available && state.earliestResetAt > 0) {
      const untilReset = Math.max(3000, (state.earliestResetAt - now) + 3000);
      delayMs = Math.min(delayMs, untilReset);
    }
  }
  for (const entry of recoveryRuntime.pending.values()) {
    if (entry.status === 'waiting_quota' && entry.expectedResetAt) {
      const ts = Date.parse(entry.expectedResetAt);
      if (Number.isFinite(ts)) {
        const untilReset = Math.max(3000, (ts - now) + 3000);
        delayMs = Math.min(delayMs, untilReset);
      }
    }
  }

  delayMs = Math.max(3000, Math.min(RECOVERY_IDLE_POLL_MS, delayMs));
  recoveryRuntime.nextCheckAt = now + delayMs;
  recoveryRuntime.timer = setTimeout(() => {
    recoveryRuntime.timer = null;
    void checkQuotaRecoveryNow({ forceRefresh: false }).catch(() => {});
  }, delayMs);
  recoveryRuntime.timer.unref?.();
}

function startQuotaRecovery({
  accountPool,
  quotaManager,
  upstreamPools = [],
  configDir,
  stateFilePath = '',
  gatewayLog,
  now,
  resumeRunner = null,
  threadLookup = null,
  staggerMs,
  maxConcurrentResumes
} = {}) {
  recoveryRuntime.accountPool = accountPool || null;
  recoveryRuntime.quotaManager = quotaManager || null;
  recoveryRuntime.upstreamPools = Array.isArray(upstreamPools) ? upstreamPools : [];
  if (configDir) recoveryRuntime.configDir = configDir;
  recoveryRuntime.stateFilePath = stateFilePath || '';
  recoveryRuntime.gatewayLog = gatewayLog || null;
  recoveryRuntime.now = typeof now === 'function' ? now : () => Date.now();
  recoveryRuntime.resumeRunner = typeof resumeRunner === 'function' ? resumeRunner : null;
  recoveryRuntime.threadLookup = typeof threadLookup === 'function' ? threadLookup : null;
  if (Number.isFinite(staggerMs)) recoveryRuntime.staggerMs = Math.max(0, staggerMs);
  if (Number.isFinite(maxConcurrentResumes)) recoveryRuntime.maxConcurrentResumes = Math.max(1, maxConcurrentResumes);
  recoveryRuntime.started = true;

  loadRecoveryState();
  // Seed initial availability map without triggering false transition events
  const initialGroups = inspectQuotaGroups(allConfiguredPools(), recoveryRuntime.now());
  for (const [gid, state] of initialGroups.entries()) {
    recoveryRuntime.lastGroupAvailable.set(gid, state.available);
  }
  scheduleNextRecoveryCheck();
  recoveryRuntime.gatewayLog?.(
    `[Antigravity Omni Recovery] 额度恢复自动续跑已启动 (enabled=${recoveryRuntime.enabled}, maxInFlightWait=${MAX_QUOTA_WAIT_SECONDS}s, pending=${recoveryRuntime.pending.size})`
  );
}

function stopQuotaRecovery() {
  recoveryRuntime.started = false;
  if (recoveryRuntime.timer) {
    clearTimeout(recoveryRuntime.timer);
    recoveryRuntime.timer = null;
  }
  recoveryRuntime.nextCheckAt = 0;
  persistRecoveryState();
}

function resetQuotaRecoveryForTests() {
  stopQuotaRecovery();
  recoveryRuntime.enabled = AUTO_RESUME_ENABLED_DEFAULT;
  recoveryRuntime.accountPool = null;
  recoveryRuntime.quotaManager = null;
  recoveryRuntime.upstreamPools = [];
  recoveryRuntime.stateFilePath = '';
  recoveryRuntime.gatewayLog = null;
  recoveryRuntime.now = () => Date.now();
  recoveryRuntime.resumeRunner = null;
  recoveryRuntime.threadLookup = null;
  recoveryRuntime.checking = false;
  recoveryRuntime.lastAccountRefreshAt.clear();
  recoveryRuntime.lastGroupAvailable.clear();
  recoveryRuntime.lastThreadSuccessAt.clear();
  recoveryRuntime.pending.clear();
  recoveryRuntime.recentEvents = [];
  recoveryRuntime.activeResumes = 0;
  recoveryRuntime.staggerMs = AUTO_RESUME_STAGGER_MS;
  recoveryRuntime.maxConcurrentResumes = AUTO_RESUME_MAX_CONCURRENT;
  activeCooldownWaiters.clear();
  recoveryListeners.clear();
}

function getQuotaRecoveryStatus({ accountPool = null, quotaManager = null, upstreamPools = null } = {}) {
  const now = recoveryRuntime.now();
  const pools = accountPool
    ? [{ accountPool, quotaManager }, ...(upstreamPools || [])]
    : allConfiguredPools();
  const groups = inspectQuotaGroups(pools, now);
  const groupsObj = {};
  for (const [gid, st] of groups.entries()) {
    groupsObj[gid] = {
      available: st.available,
      protected: st.protected,
      reset_time: st.blockingResetTime || '',
      reset_after_seconds: st.earliestResetAt > now ? Math.ceil((st.earliestResetAt - now) / 1000) : 0
    };
  }

  const pendingSessions = [...recoveryRuntime.pending.values()].map((e) => ({
    thread_id: e.threadId,
    model: e.model,
    reasoning_effort: e.reasoningEffort || '',
    quota_group: e.quotaGroup,
    reason: e.reason,
    status: e.status,
    attempts: Number(e.attempts || 0),
    failed_at: e.failedAt || '',
    expected_reset_at: e.expectedResetAt || '',
    ...(e.resumedAt ? { resumed_at: e.resumedAt } : {}),
    ...(e.lastAttemptError ? { last_error: e.lastAttemptError } : {})
  }));

  return {
    enabled: recoveryRuntime.enabled,
    max_inflight_wait_seconds: MAX_QUOTA_WAIT_SECONDS,
    watcher_active: recoveryRuntime.started,
    next_check_at: recoveryRuntime.nextCheckAt > now ? new Date(recoveryRuntime.nextCheckAt).toISOString() : '',
    waiting_count: pendingSessions.filter((s) => s.status === 'waiting_quota').length,
    groups: groupsObj,
    pending_sessions: pendingSessions,
    recent_events: recoveryRuntime.recentEvents.slice(-10)
  };
}

async function readSmallJsonBody(req, limitBytes = 32 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function handleCodexRecoveryRoute(req, res, route, { dashboardAccess, sendJson, gatewayLog } = {}) {
  if (!isSafeLocalRequest(req, dashboardAccess, { strictLoopback: true })) {
    sendJson(res, 403, { error: { type: 'dashboard_local_only', message: 'Recovery API 仅允许本机回环同源访问。' } });
    return true;
  }
  const noStore = { 'Cache-Control': 'no-store' };
  if (req.method === 'GET' && route === '/v1/codex-recovery') {
    sendJson(res, 200, getQuotaRecoveryStatus(), noStore);
    return true;
  }
  if (req.method === 'POST' && route === '/v1/codex-recovery/check') {
    const status = await checkQuotaRecoveryNow({ forceRefresh: true });
    sendJson(res, 200, status, noStore);
    return true;
  }
  if (req.method === 'POST' && route === '/v1/codex-recovery/config') {
    let body;
    try { body = await readSmallJsonBody(req); } catch (err) {
      sendJson(res, 400, { error: { type: 'invalid_request', message: err.message } }, noStore);
      return true;
    }
    if (typeof body.enabled === 'boolean') {
      recoveryRuntime.enabled = body.enabled;
      persistRecoveryState();
      gatewayLog?.(`[Antigravity Omni Recovery] 自动恢复开关已设置为 enabled=${recoveryRuntime.enabled}`);
      if (recoveryRuntime.enabled) scheduleNextRecoveryCheck();
    }
    sendJson(res, 200, getQuotaRecoveryStatus(), noStore);
    return true;
  }
  if (req.method === 'POST' && route === '/v1/codex-recovery/resume') {
    let body;
    try { body = await readSmallJsonBody(req); } catch (err) {
      sendJson(res, 400, { error: { type: 'invalid_request', message: err.message } }, noStore);
      return true;
    }
    let threadId = '';
    if (body.thread_id !== undefined && body.thread_id !== null && String(body.thread_id).trim() !== '') {
      const rawTid = String(body.thread_id).trim();
      if (!UUID_RE.test(rawTid)) {
        sendJson(res, 400, { error: { type: 'invalid_request', message: 'Invalid thread_id UUID.' } }, noStore);
        return true;
      }
      threadId = rawTid;
    }
    let modelOverride = '';
    if (body.model !== undefined && body.model !== null && String(body.model).trim() !== '') {
      const rawModel = String(body.model).trim();
      if (!SAFE_MODEL_RE.test(rawModel)) {
        sendJson(res, 400, { error: { type: 'invalid_request', message: 'Invalid model identifier.' } }, noStore);
        return true;
      }
      modelOverride = rawModel;
    }
    let effortOverride = '';
    if (body.reasoning_effort !== undefined && body.reasoning_effort !== null && String(body.reasoning_effort).trim() !== '') {
      const rawEffort = String(body.reasoning_effort).trim().toLowerCase();
      if (!SAFE_EFFORTS.has(rawEffort)) {
        sendJson(res, 400, { error: { type: 'invalid_request', message: 'Invalid reasoning_effort.' } }, noStore);
        return true;
      }
      effortOverride = rawEffort;
    }
    const groupFilter = typeof body.group === 'string' ? body.group.trim() : '';
    const result = await resumePendingSessionsForGroup(groupFilter, {
      forceThreadId: threadId,
      modelOverride,
      effortOverride
    });
    sendJson(res, 200, { ...result, status: getQuotaRecoveryStatus() }, noStore);
    return true;
  }
  if (req.method === 'POST' && route === '/v1/codex-recovery/clear') {
    let body;
    try { body = await readSmallJsonBody(req); } catch (err) {
      sendJson(res, 400, { error: { type: 'invalid_request', message: err.message } }, noStore);
      return true;
    }
    if (body.all === true) {
      recoveryRuntime.pending.clear();
    } else {
      for (const [id, item] of recoveryRuntime.pending.entries()) {
        if (item.status !== 'waiting_quota' && item.status !== 'resuming') {
          recoveryRuntime.pending.delete(id);
        }
      }
    }
    persistRecoveryState();
    sendJson(res, 200, getQuotaRecoveryStatus(), noStore);
    return true;
  }
  return false;
}

async function sendWithCooldownWait(pool, normalized, model, options = {}, {
  gatewayLog,
  quotaManager = null,
  omniSession = null,
  maxQuotaWaitSeconds,
  maxSingleWaitSeconds,
  maxWaitRounds
} = {}) {
  const signal = options.signal;
  const maxRounds = Math.max(1, Number(maxWaitRounds) || MAX_COOLDOWN_WAIT_ROUNDS);
  const singleCap = Math.max(1, Number(maxSingleWaitSeconds) || MAX_SINGLE_WAIT_SECONDS);
  const quotaCap = Math.max(1, Number(maxQuotaWaitSeconds) || MAX_QUOTA_WAIT_SECONDS);

  for (let round = 0; round <= maxRounds; round++) {
    try {
      const result = await pool.send(normalized, model, options);
      if (omniSession) recordSessionSuccess(omniSession, model);
      return result;
    } catch (error) {
      const classified = classifyQuotaError(error, {
        pool,
        quotaManager: quotaManager || pool?.quotaManager || null,
        model
      });

      if (!classified || signal?.aborted) {
        throw error;
      }

      const cap = classified.kind === 'cooldown' ? singleCap : quotaCap;
      const retrySec = Number(classified.retrySeconds || 0);
      const canWaitInFlight =
        Number.isFinite(retrySec)
        && retrySec > 0
        && retrySec <= cap
        && round < maxRounds;

      if (!canWaitInFlight) {
        recordQuotaInterruptedSession(omniSession, {
          resolvedModel: model,
          quotaGroup: classified.group,
          reason: classified.kind,
          errorMessage: error?.message || '',
          expectedResetAt: classified.expectedResetAt
        });
        throw error;
      }

      const waitMs = Math.max(50, Math.round((retrySec + (classified.kind === 'cooldown' ? 1 : 0)) * 1000));
      const waiterId = crypto.randomUUID().slice(0, 8);
      const resumeAt = recoveryRuntime.now() + waitMs;
      activeCooldownWaiters.set(waiterId, {
        id: waiterId,
        model,
        group: classified.group,
        kind: classified.kind,
        threadId: omniSession?.threadId || '',
        resumeAt,
        round: round + 1
      });
      scheduleNextRecoveryCheck();
      gatewayLog?.(
        `[Antigravity Omni Wait] 模型 ${model} (${classified.kind}) 自动静默保活等待 ${Math.ceil(waitMs / 1000)}s 或额度恢复即刻续跑 (第 ${round + 1}/${maxRounds} 轮，当前排队 ${activeCooldownWaiters.size})`
      );
      try {
        const outcome = await waitForGroupRecoveryOrTimeout(waitMs, {
          group: classified.group,
          signal,
          wakeOnRecovery: classified.kind !== 'cooldown'
        });
        if (outcome?.reason === 'quota_recovered') {
          gatewayLog?.(`[Antigravity Omni Wait] 额度组 ${classified.group} 已恢复，立即唤醒模型 ${model} 重试`);
        }
      } catch (waitErr) {
        // Client disconnected / timed out while waiting for quota: queue for auto-resume on recovery.
        recordQuotaInterruptedSession(omniSession, {
          resolvedModel: model,
          quotaGroup: classified.group,
          reason: `${classified.kind}_aborted`,
          errorMessage: error?.message || waitErr?.message || '',
          expectedResetAt: classified.expectedResetAt
        });
        throw waitErr;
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
  return Math.max(0, Math.round((ts - recoveryRuntime.now()) / 1000));
}

function toCodexWindow(bucket, defaultWindowSeconds) {
  if (!bucket) return null;
  const remaining = Math.max(0, Math.min(1, Number(bucket.remainingFraction ?? 1)));
  const usedPercent = Number(((1 - remaining) * 100).toFixed(1));
  const resetTs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
  const resetAt = Number.isFinite(resetTs) ? Math.floor(resetTs / 1000) : null;
  const resetAfter = Number.isFinite(resetTs) ? Math.max(0, Math.round((resetTs - recoveryRuntime.now()) / 1000)) : 0;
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
  const now = recoveryRuntime.now();
  const pools = [{ accountPool, quotaManager }, ...upstreamPools];
  const usageSummary = usageStore?.summary?.({ live: true, detailed: true }) || {};
  const accountsOut = [];
  const groupMap = new Map();

  let primaryGemini5h = null;
  let primaryGeminiWeekly = null;
  let primary3p5h = null;
  let primary3pWeekly = null;
  const planLabel = 'pro';

  for (const { accountPool: pool, quotaManager: qm } of pools) {
    if (!pool?.status) continue;
    for (const acc of pool.status()) {
      const snap = qm?.peek?.(acc.id) || qm?.get?.(acc.id) || null;
      const accUsage = usageSummary.byAccount?.[acc.id] || {};
      const cooldownMs = Math.max(
        0,
        (Number(acc.cooldownUntil) || 0) - now,
        ...Object.values(acc.modelCooldowns || {}).map((t) => (Number(t) || 0) - now)
      );
      accountsOut.push({
        id: opaqueAccountId(acc.id, acc.providerType || 'antigravity'),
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
        const existing = groupMap.get(groupId) || {
          id: groupId,
          display_name: grp.displayName || groupId,
          buckets: new Map()
        };
        for (const b of grp.buckets || []) {
          const bKey = String(b.id || b.window || 'unknown');
          const prev = existing.buckets.get(bKey);
          const rem = Number(b.remainingFraction ?? 1);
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
        groupMap.set(groupId, existing);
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
    const p3p = toCodexWindow(primary3p5h, 18000);
    const s3p = toCodexWindow(primary3pWeekly, 604800);
    const limitReached3p = Boolean((p3p && p3p.used_percent >= 100) || (s3p && s3p.used_percent >= 100));
    additional.push({
      limit_name: 'Claude / 3P Models',
      metered_feature: 'antigravity_3p',
      rate_limit: {
        allowed: !limitReached3p,
        limit_reached: limitReached3p,
        primary_window: p3p,
        secondary_window: s3p
      }
    });
  }

  const cooldownWaiters = [...activeCooldownWaiters.values()].map((w) => ({
    id: w.id,
    model: w.model,
    group: w.group || quotaGroupForModel(w.model),
    kind: w.kind || 'cooldown',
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
      quota_recovery: getQuotaRecoveryStatus({ accountPool, quotaManager, upstreamPools }),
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
  SKIP_THOUGHT_SIGNATURE_VALIDATOR,
  sanitizeDirectRequestContents,
  isSafeLocalRequest,
  quotaGroupForModel,
  extractCodexSessionMeta,
  classifyQuotaError,
  startQuotaRecovery,
  stopQuotaRecovery,
  checkQuotaRecoveryNow,
  recordSessionSuccess,
  recordQuotaInterruptedSession,
  getQuotaRecoveryStatus,
  handleCodexRecoveryRoute,
  resetQuotaRecoveryForTests,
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

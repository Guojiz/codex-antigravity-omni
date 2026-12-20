'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MAX_COOLDOWN_WAIT_ROUNDS = Math.max(1, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_ROUNDS) || 4);
const MAX_SINGLE_WAIT_SECONDS = Math.max(10, Number(process.env.ANTIGRAVITY_OMNI_MAX_WAIT_SECONDS) || 180);
const activeCooldownWaiters = new Map();
const OMNI_MEDIA_REF_RE = /\[\[OMNI_MEDIA_REF:(omni_[a-f0-9]{16})\]\]/g;
const OMNI_MEDIA_ID_RE = /^omni_[a-f0-9]{16}$/;
const MAX_HYDRATED_MEDIA_REFS = 3;
const MAX_HYDRATED_MEDIA_BYTES = 35 * 1024 * 1024;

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

module.exports = {
  sendWithCooldownWait,
  buildCodexUsagePayload,
  hydrateOmniMediaRefs
};

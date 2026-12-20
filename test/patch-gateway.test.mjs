import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MARKER,
  patchMultimedia,
  patchDirectProvider,
  patchGatewayEntry
} from '../scripts/patch-gateway.mjs';

const MULTIMEDIA_FIXTURE = `function normalizeBlock(block, audio, canonicalMedia) {
  if (['input_audio', 'audio'].includes(block.type) && audio) {
    return canonicalMedia({ mediaType: block.media_type || block.mime_type || (audio.format ? \`audio/\${audio.format}\` : 'audio/*'), data: audio.data, url: audio.url, fileId: block.file_id, filePath: block.file_path || block.path });
  }
  return null;
}
`;

const GATEWAY_ENTRY_FIXTURE = `const REQUEST_LIMIT = Number(process.env.ANTIGRAVITY_GATEWAY_BODY_LIMIT || 64 * 1024 * 1024);
const PROMPT_BYTE_LIMIT = Number(
  process.env.ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT
  || process.env.ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT
  || 64 * 1024 * 1024
);
const REQUEST_TIMEOUT = Number(process.env.ANTIGRAVITY_GATEWAY_TIMEOUT_MS || 300000);

function buildModelInfo(supportsImages, supportsAudio, upstream) {
  return {
    input_modalities: supportsImages ? ['text', 'image'] : ['text'],
    supports_image_detail_original: supportsImages && upstream?.supportsImageDetailOriginal === true,
  };
}

async function runTurn(normalized, model, signal, { sessionId, routingKey, requestId, clientId, clientLabel, auxiliaryScope, nativeCompaction, nativeClientProfile, onDelta, onThinkingDelta, reuseConversation = false, mediaScope = '', publicBaseUrl = '' } = {}) {
  const {
    MEDIA_STORE, pool, prepared, upstreamModel, pending, onAccountSelected, taskScope,
    gatewayLog, GEMINI_ACCOUNT_POOL, GEMINI_QUOTA_MANAGER, QUOTA_MANAGER
  } = {};
    const resolved = await MEDIA_STORE.resolveNormalized(normalized, { scope: mediaScope, signal });
  let raw = await pool.send(prepared.normalized, upstreamModel, {
      onThinkingDelta: normalized.includeThinking ? onThinkingDelta : undefined
    });
  raw = await pool.send(pending, upstreamModel, { signal, sessionId, routingKey, requestId, clientId, clientLabel,
          mediaScope, onAccountSelected, reuseConversation, ...taskScope, ...(nativeClientProfile ? { nativeClientProfile } : {})
        });
    const initialUsage = raw.usage;
  return { resolved, raw, initialUsage };
}

function emitStreamFinish(kind, state, reasoning, message, body, part) {
  const item = kind === 'reasoning'
    ? { id: state.id, type: 'reasoning', status: reasoning?.status || body.status, summary: [part] }
    : { id: state.id, type: 'message', role: 'assistant', status: message?.status || body.status, content: [part] };
  return item;
}

async function handleResponses(ctx) {
  const { runTurnWithModelDiagnostic, normalized, model, signal, identity, clientScope, req, requestBaseUrl, liveEmitter, stopHeartbeat, responsesResponse, responseId } = ctx;
  let result;
  try { result = await runTurnWithModelDiagnostic(normalized, model, signal, { ...identity, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), onDelta: liveEmitter?.onDelta, onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined }); } finally { stopHeartbeat?.(); }
  const body = responsesResponse(normalized.model || model, result, responseId);
  return body;
}

async function handleRoute(req, res, route, deps) {
  const {
    DASHBOARD_ACCESS, sendJson, USAGE_STORE, ACCOUNT_POOL, QUOTA_MANAGER,
    GEMINI_ACCOUNT_POOL, GEMINI_QUOTA_MANAGER, requestSlots, uploadSlots,
    MAX_CONCURRENCY, GATEWAY_VERSION
  } = deps;
  if (route === '/dashboard' || route === '/dashboard/data' || route.startsWith('/dashboard/assets/') || route.startsWith('/dashboard/accounts/')) {
    return true;
  }
  return false;
}

function stopServices(QUOTA_MANAGER, GEMINI_QUOTA_MANAGER) {
      QUOTA_MANAGER.stop();
      GEMINI_QUOTA_MANAGER.stop();
}

function configureServer(server, QUOTA_MANAGER, GEMINI_QUOTA_MANAGER, ACCOUNT_POOL, GEMINI_ACCOUNT_POOL, CONFIG_DIR, gatewayLog) {
  QUOTA_MANAGER.start();
  GEMINI_QUOTA_MANAGER.start();
  server.requestTimeout = REQUEST_TIMEOUT + 10000;
  server.headersTimeout = 30000;
}
`;

function checkJsSyntax(code, ext = '.cjs') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-patch-syntax-'));
  const filePath = path.join(tmpDir, `fixture${ext}`);
  try {
    fs.writeFileSync(filePath, code, 'utf8');
    execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('patch-gateway', () => {
  it('patchMultimedia applies v9 audio_url patch, stays valid JS, and is idempotent', () => {
    const first = patchMultimedia(MULTIMEDIA_FIXTURE);
    assert.equal(first.changed, true);
    assert.equal(first.alreadyPatched, false);
    assert.ok(first.content.includes(MARKER));
    assert.ok(first.content.includes('const audioUrl ='));
    assert.ok(first.content.includes('audioObj.file_path || block.file_path || block.path'));
    checkJsSyntax(first.content, '.js');

    const second = patchMultimedia(first.content);
    assert.equal(second.changed, false);
    assert.equal(second.alreadyPatched, true);
    assert.equal(second.content, first.content);
  });

  it('patchMultimedia throws when expected anchor is missing', () => {
    assert.throws(
      () => patchMultimedia('function empty() { return null; }'),
      /Could not find expected input_audio block/i
    );
  });

  it('patchGatewayEntry applies all v9 anchors, passes syntax check, and is idempotent', () => {
    const first = patchGatewayEntry(GATEWAY_ENTRY_FIXTURE);
    assert.equal(first.changed, true);
    assert.equal(first.alreadyPatched, false);

    const out = first.content;
    assert.ok(out.includes(MARKER));
    assert.ok(out.includes('require("./src/omni-gateway-addon.cjs")'));
    assert.equal((out.match(/256 \* 1024 \* 1024/g) || []).length, 2);
    assert.ok(out.includes('900000'));
    assert.ok(out.includes('supports_image_detail_original: supportsImages,'));
    assert.ok(out.includes("...(supportsAudio ? ['audio'] : [])"));
    assert.ok(out.includes('OMNI_ADDON.injectCuaProtocolGuard(normalized);'));
    assert.ok(out.includes('OMNI_ADDON.pruneToolImages(normalized, { gatewayLog });'));
    assert.ok(out.includes('await OMNI_ADDON.optimizeToolImages(resolved, { gatewayLog });'));
    assert.ok(out.includes('OMNI_ADDON.hydrateOmniMediaRefs(resolved, { gatewayLog });'));
    assert.ok(out.includes('OMNI_ADDON.rescueBareBrowserComplete('));
    assert.ok(out.includes('OMNI_ADDON.wrapResponsesDelta(liveEmitter?.onDelta)'));
    assert.ok(out.includes('OMNI_ADDON.prepareCuaResponsesBody(responsesResponse('));
    assert.ok(out.includes('...(message?.phase ? { phase: message.phase } : {})'));
    assert.equal((out.match(/OMNI_ADDON\.sendWithCooldownWait\(/g) || []).length, 2);
    assert.equal((out.match(/omniSession = null/g) || []).length, 1);
    assert.ok(out.includes('OMNI_ADDON.extractCodexSessionMeta(req, payload, normalized, identity)'));
    assert.ok(out.includes('OMNI_ADDON.isSafeLocalRequest(req, DASHBOARD_ACCESS)'));
    assert.ok(out.includes("route === '/v1/codex-recovery'"));
    assert.ok(out.includes('OMNI_ADDON.startQuotaRecovery('));
    assert.ok(out.includes('OMNI_ADDON.stopQuotaRecovery();'));
    assert.ok(out.includes("route === '/v1/codex-usage'"));
    assert.ok(out.includes('server.requestTimeout = REQUEST_TIMEOUT + 30000;'));
    assert.ok(out.includes('server.headersTimeout = 120000;'));
    assert.ok(out.includes('server.keepAliveTimeout = 120000;'));
    checkJsSyntax(out, '.cjs');

    const second = patchGatewayEntry(out);
    assert.equal(second.changed, false);
    assert.equal(second.alreadyPatched, true);
    assert.equal(second.content, out);
  });

  it('patchGatewayEntry supports custom addonRequirePath and throws on missing anchor', () => {
    const custom = patchGatewayEntry(GATEWAY_ENTRY_FIXTURE, { addonRequirePath: '/custom/addon.cjs' });
    assert.ok(custom.content.includes('require("/custom/addon.cjs")'));

    const broken = GATEWAY_ENTRY_FIXTURE.replace('server.headersTimeout = 30000;', 'server.headersTimeout = 999;');
    assert.throws(() => patchGatewayEntry(broken), /Could not find anchor "http_timeouts"/i);
  });
});

const DIRECT_PROVIDER_FIXTURE = `'use strict';

function* buildDirectRequestSteps(native, request, model, projectId, state, agentEnvelope) {
  request.contents = native.context.contents;
  return agentEnvelope({ ...request, model, project: projectId, state });
}

function consumeUpstreamValue(part, state, onThinkingDelta) {
    if (typeof part.text === 'string') {
      if (part.thought) {
        state.thinking = (state.thinking || '') + part.text;
        if (part.text) onThinkingDelta?.(part.text, part);
      }
    }
}

function recordHistory(state, model) {
    const historyParts = [];
    if (!state.calls.length && state.thinking) historyParts.push({ text: state.thinking, thought: true });
    return historyParts;
}
`;

describe('patch-gateway: patchDirectProvider', () => {
  it('applies v9 cross-model signature fixes, passes syntax check, and is idempotent', () => {
    const first = patchDirectProvider(DIRECT_PROVIDER_FIXTURE);
    assert.equal(first.changed, true);
    assert.equal(first.alreadyPatched, false);
    assert.ok(first.content.includes(MARKER));
    assert.ok(first.content.includes('native.context.contents = OMNI_ADDON.sanitizeDirectRequestContents(native.context.contents, model);'));
    assert.ok(first.content.includes('state.thoughtSignature = part.thoughtSignature || part.thought_signature'));
    assert.ok(first.content.includes('(!/claude/i.test(model) || state.thoughtSignature)'));
    checkJsSyntax(first.content, '.cjs');

    const second = patchDirectProvider(first.content);
    assert.equal(second.changed, false);
    assert.equal(second.alreadyPatched, true);
    assert.equal(second.content, first.content);
  });
});

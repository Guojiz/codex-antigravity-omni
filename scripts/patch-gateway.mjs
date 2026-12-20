#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ADDON_PATH = path.join(REPO_ROOT, 'src', 'omni-gateway-addon.cjs');

export const MARKER = '/* codex-antigravity-omni-patch-v9 */';
export const LEGACY_MARKERS = [
  '/* codex-antigravity-omni-patch-v1 */',
  '/* codex-antigravity-omni-patch-v2 */',
  '/* codex-antigravity-omni-patch-v3 */',
  '/* codex-antigravity-omni-patch-v4 */',
  '/* codex-antigravity-omni-patch-v5 */',
  '/* codex-antigravity-omni-patch-v6 */',
  '/* codex-antigravity-omni-patch-v7 */',
  '/* codex-antigravity-omni-patch-v8 */'
];

function parseArgs(argv) {
  const opts = { mode: 'check', gatewayDir: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.mode = 'apply';
    else if (a === '--revert') opts.mode = 'revert';
    else if (a === '--check') opts.mode = 'check';
    else if (a === '--gateway-dir' && argv[i + 1]) opts.gatewayDir = argv[++i];
  }
  return opts;
}

export function discoverGatewayDir(explicitDir = '') {
  const candidates = [];
  if (explicitDir) candidates.push(path.resolve(explicitDir));
  if (process.env.ANTIGRAVITY_GATEWAY_DIR) candidates.push(path.resolve(process.env.ANTIGRAVITY_GATEWAY_DIR));

  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'io.github.leefeee.antigravity-gateway.plist');
  if (fs.existsSync(plist)) {
    try {
      const content = fs.readFileSync(plist, 'utf8');
      const m = content.match(/<string>([^<]*antigravity-gateway\.js)<\/string>/);
      if (m?.[1]) candidates.push(path.dirname(m[1]));
    } catch { /* ignore */ }
  }

  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const root = execFileSync(npmBin, ['root', '-g'], { encoding: 'utf8', timeout: 5000 }).trim();
    if (root) candidates.push(path.join(root, 'antigravity-gateway'));
  } catch { /* ignore */ }

  candidates.push(
    path.join(os.homedir(), '.local', 'lib', 'node_modules', 'antigravity-gateway'),
    '/opt/homebrew/lib/node_modules/antigravity-gateway',
    '/usr/local/lib/node_modules/antigravity-gateway'
  );
  if (process.env.APPDATA) {
    candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', 'antigravity-gateway'));
  }

  for (const dir of candidates) {
    if (
      dir
      && fs.existsSync(path.join(dir, 'antigravity-gateway.js'))
      && fs.existsSync(path.join(dir, 'src', 'multimedia.js'))
      && fs.existsSync(path.join(dir, 'src', 'direct-provider.js'))
    ) {
      return dir;
    }
  }
  return null;
}

export function patchMultimedia(content) {
  if (content.includes(MARKER)) return { changed: false, content, alreadyPatched: true };

  const target =
`  if (['input_audio', 'audio'].includes(block.type) && audio) {
    return canonicalMedia({ mediaType: block.media_type || block.mime_type || (audio.format ? \`audio/\${audio.format}\` : 'audio/*'), data: audio.data, url: audio.url, fileId: block.file_id, filePath: block.file_path || block.path });
  }`;

  const replacement =
`  ${MARKER}
  const audioUrl = typeof block.audio_url === 'string' ? block.audio_url : block.audio_url?.url;
  if (audioUrl || (['input_audio', 'audio'].includes(block.type) && (audio || block.data || block.url || block.file_id || block.file_path || block.path))) {
    const audioObj = audio && typeof audio === 'object' ? audio : {};
    const format = audioObj.format || block.format;
    return canonicalMedia({
      mediaType: block.media_type || block.mime_type || (format ? \`audio/\${format}\` : 'audio/*'),
      data: audioObj.data || block.data,
      url: audioUrl || audioObj.url || block.url,
      fileId: audioObj.file_id || block.file_id,
      filePath: audioObj.file_path || block.file_path || block.path
    });
  }`;

  if (!content.includes(target)) {
    throw new Error('Could not find expected input_audio block in src/multimedia.js.');
  }
  return { changed: true, content: content.replace(target, replacement), alreadyPatched: false };
}

export function patchDirectProvider(content, { addonRequirePath = './omni-gateway-addon.cjs' } = {}) {
  if (content.includes(MARKER)) return { changed: false, content, alreadyPatched: true };

  const replacements = [
    {
      name: 'load_omni_addon',
      from: `'use strict';\n`,
      to: `'use strict';\n${MARKER}\nconst OMNI_ADDON = require(${JSON.stringify(addonRequirePath)});\n`
    },
    {
      name: 'sanitize_cross_model_contents',
      from: `  request.contents = native.context.contents;\n  return agentEnvelope({`,
      to: `  native.context.contents = OMNI_ADDON.sanitizeDirectRequestContents(native.context.contents, model);\n  request.contents = native.context.contents;\n  return agentEnvelope({`
    },
    {
      name: 'capture_thought_signature',
      from: `      if (part.thought) {\n        state.thinking = (state.thinking || '') + part.text;\n        if (part.text) onThinkingDelta?.(part.text, part);`,
      to: `      if (part.thought) {\n        state.thinking = (state.thinking || '') + part.text;\n        if (part.thoughtSignature || part.thought_signature) state.thoughtSignature = part.thoughtSignature || part.thought_signature;\n        if (part.text) onThinkingDelta?.(part.text, part);`
    },
    {
      name: 'persist_signed_thought_history',
      from: `    if (!state.calls.length && state.thinking) historyParts.push({ text: state.thinking, thought: true });`,
      to: `    if (!state.calls.length && state.thinking && (!/claude/i.test(model) || state.thoughtSignature)) historyParts.push({ text: state.thinking, thought: true, ...(state.thoughtSignature ? { thoughtSignature: state.thoughtSignature } : {}) });`
    }
  ];

  let next = content;
  for (const r of replacements) {
    if (!next.includes(r.from)) {
      throw new Error(`Could not find anchor "${r.name}" in src/direct-provider.js.`);
    }
    next = next.replace(r.from, r.to);
  }
  return { changed: true, content: next, alreadyPatched: false };
}

export function patchGatewayEntry(content, { addonRequirePath = './src/omni-gateway-addon.cjs' } = {}) {
  if (content.includes(MARKER)) return { changed: false, content, alreadyPatched: true };

  const replacements = [
    // 1. Load omni addon & raise default body/prompt limits (256 MB) and REQUEST_TIMEOUT (900s)
    {
      name: 'body_limit_256mb',
      from: `const REQUEST_LIMIT = Number(process.env.ANTIGRAVITY_GATEWAY_BODY_LIMIT || 64 * 1024 * 1024);`,
      to: `${MARKER}\nconst OMNI_ADDON = require(${JSON.stringify(addonRequirePath)});\nconst REQUEST_LIMIT = Number(process.env.ANTIGRAVITY_GATEWAY_BODY_LIMIT || 256 * 1024 * 1024);`
    },
    {
      name: 'prompt_limit_256mb',
      from: `const PROMPT_BYTE_LIMIT = Number(\n  process.env.ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT\n  || process.env.ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT\n  || 64 * 1024 * 1024\n);`,
      to: `const PROMPT_BYTE_LIMIT = Number(\n  process.env.ANTIGRAVITY_GATEWAY_PROMPT_BYTE_LIMIT\n  || process.env.ANTIGRAVITY_GATEWAY_CONTEXT_LIMIT\n  || 256 * 1024 * 1024\n);`
    },
    {
      name: 'timeout',
      from: `const REQUEST_TIMEOUT = Number(process.env.ANTIGRAVITY_GATEWAY_TIMEOUT_MS || 300000);`,
      to: `const REQUEST_TIMEOUT = Number(process.env.ANTIGRAVITY_GATEWAY_TIMEOUT_MS || 900000);`
    },
    // 2. Expose audio modality & original image detail (protected by CUA rolling screenshot pruning & 3.5MB auto-compress)
    {
      name: 'modalities',
      from: `input_modalities: supportsImages ? ['text', 'image'] : ['text'],`,
      to: `input_modalities: ['text', ...(supportsImages ? ['image'] : []), ...(supportsAudio ? ['audio'] : [])],`
    },
    {
      name: 'image_detail_original',
      from: `supports_image_detail_original: supportsImages && upstream?.supportsImageDetailOriginal === true,`,
      to: `supports_image_detail_original: supportsImages,`
    },
    // 2.4. Thread omniSession metadata through runTurn for quota-recovery auto-resume tracking
    {
      name: 'run_turn_omni_session',
      from: `reuseConversation = false, mediaScope = '', publicBaseUrl = '' } = {}) {`,
      to: `reuseConversation = false, mediaScope = '', publicBaseUrl = '', omniSession = null } = {}) {`
    },
    // 2.5. Optimize CUA tool screenshots (rolling window + 3.5MB auto-compress) & hydrate main-context media refs
    {
      name: 'omni_media_hydrate',
      from: `    const resolved = await MEDIA_STORE.resolveNormalized(normalized, { scope: mediaScope, signal });`,
      to: `    OMNI_ADDON.injectCuaProtocolGuard(normalized);\n    OMNI_ADDON.pruneToolImages(normalized, { gatewayLog });\n    const resolved = await MEDIA_STORE.resolveNormalized(normalized, { scope: mediaScope, signal });\n    await OMNI_ADDON.optimizeToolImages(resolved, { gatewayLog });\n    OMNI_ADDON.hydrateOmniMediaRefs(resolved, { gatewayLog });`
    },
    // 3. Seamless cooldown & quota-reset wait queue in runTurn (holds SSE keep-alive & registers long-wait auto-resume)
    {
      name: 'cooldown_wait_primary',
      from: `let raw = await pool.send(prepared.normalized, upstreamModel, {`,
      to: `let raw = await OMNI_ADDON.sendWithCooldownWait(pool, prepared.normalized, upstreamModel, {`
    },
    {
      name: 'cooldown_wait_search_resume',
      from: `raw = await pool.send(pending, upstreamModel, { signal, sessionId, routingKey, requestId, clientId, clientLabel,`,
      to: `raw = await OMNI_ADDON.sendWithCooldownWait(pool, pending, upstreamModel, { signal, sessionId, routingKey, requestId, clientId, clientLabel,`
    },
    // 3.5. Rescue bare ::browser-complete{...} premature turn termination & emit Responses API message phase
    {
      name: 'cua_bare_complete_rescue',
      from: `    const initialUsage = raw.usage;`,
      to: `    raw = await OMNI_ADDON.rescueBareBrowserComplete({ pool, normalized, prepared, upstreamModel, raw, sendOptions: { signal, sessionId, routingKey, requestId, clientId, clientLabel, mediaScope, onAccountSelected, ...taskScope, ...(nativeClientProfile ? { nativeClientProfile } : {}) }, gatewayLog, combinedUsage });\n    const initialUsage = raw.usage;`
    },
    {
      name: 'responses_stream_phase',
      from: `: { id: state.id, type: 'message', role: 'assistant', status: message?.status || body.status, content: [part] };`,
      to: `: { id: state.id, type: 'message', role: 'assistant', status: message?.status || body.status, ...(message?.phase ? { phase: message.phase } : {}), content: [part] };`
    },
    {
      name: 'responses_cua_phase_split',
      from: `  try { result = await runTurnWithModelDiagnostic(normalized, model, signal, { ...identity, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), onDelta: liveEmitter?.onDelta, onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined }); } finally { stopHeartbeat?.(); }\n  const body = responsesResponse(normalized.model || model, result, responseId);`,
      to: `  const omniSession = OMNI_ADDON.extractCodexSessionMeta(req, payload, normalized, identity);\n  try { result = await runTurnWithModelDiagnostic(normalized, model, signal, { ...identity, omniSession, mediaScope: clientScope(req), publicBaseUrl: requestBaseUrl(req), onDelta: OMNI_ADDON.wrapResponsesDelta(liveEmitter?.onDelta), onThinkingDelta: normalized.includeThinking ? liveEmitter?.onThinkingDelta : undefined }); } finally { stopHeartbeat?.(); }\n  const body = OMNI_ADDON.prepareCuaResponsesBody(responsesResponse(normalized.model || model, result, responseId));`
    },
    // 4. Add loopback-only /v1/codex-usage & /v1/codex-recovery routes right before /dashboard check
    {
      name: 'codex_usage_route',
      from: `  if (route === '/dashboard' || route === '/dashboard/data' || route.startsWith('/dashboard/assets/') || route.startsWith('/dashboard/accounts/')) {`,
      to: `  if (req.method === 'GET' && route === '/v1/codex-usage') {
    if (!OMNI_ADDON.isSafeLocalRequest(req, DASHBOARD_ACCESS)) {
      sendJson(res, 403, { error: { type: 'dashboard_local_only', message: 'Quota API 仅允许本机回环同源访问。' } });
      return;
    }
    sendJson(res, 200, OMNI_ADDON.buildCodexUsagePayload({
      usageStore: USAGE_STORE,
      accountPool: ACCOUNT_POOL,
      quotaManager: QUOTA_MANAGER,
      upstreamPools: [{ accountPool: GEMINI_ACCOUNT_POOL, quotaManager: GEMINI_QUOTA_MANAGER }],
      requestSlots,
      uploadSlots,
      maxConcurrency: MAX_CONCURRENCY,
      version: GATEWAY_VERSION
    }), { 'Cache-Control': 'no-store' });
    return;
  }
  if (route === '/v1/codex-recovery' || route.startsWith('/v1/codex-recovery/')) {
    if (await OMNI_ADDON.handleCodexRecoveryRoute(req, res, route, { dashboardAccess: DASHBOARD_ACCESS, sendJson, gatewayLog })) {
      return;
    }
  }
  if (route === '/dashboard' || route === '/dashboard/data' || route.startsWith('/dashboard/assets/') || route.startsWith('/dashboard/accounts/')) {`
    },
    // 4.5. Start and stop the background quota-recovery watcher alongside QUOTA_MANAGER
    {
      name: 'quota_recovery_stop',
      from: `      QUOTA_MANAGER.stop();\n      GEMINI_QUOTA_MANAGER.stop();`,
      to: `      OMNI_ADDON.stopQuotaRecovery();\n      QUOTA_MANAGER.stop();\n      GEMINI_QUOTA_MANAGER.stop();`
    },
    {
      name: 'quota_recovery_start',
      from: `  QUOTA_MANAGER.start();\n  GEMINI_QUOTA_MANAGER.start();`,
      to: `  QUOTA_MANAGER.start();\n  GEMINI_QUOTA_MANAGER.start();\n  OMNI_ADDON.startQuotaRecovery({ accountPool: ACCOUNT_POOL, quotaManager: QUOTA_MANAGER, upstreamPools: [{ accountPool: GEMINI_ACCOUNT_POOL, quotaManager: GEMINI_QUOTA_MANAGER }], configDir: CONFIG_DIR, gatewayLog });`
    },
    // 5. Raise Node HTTP server timeouts to prevent 408 Request Timeout on 15-24MB multimodal payloads
    {
      name: 'http_timeouts',
      from: `  server.requestTimeout = REQUEST_TIMEOUT + 10000;\n  server.headersTimeout = 30000;`,
      to: `  server.requestTimeout = REQUEST_TIMEOUT + 30000;\n  server.headersTimeout = 120000;\n  server.keepAliveTimeout = 120000;`
    }
  ];

  let next = content;
  for (const r of replacements) {
    if (!next.includes(r.from)) {
      throw new Error(`Could not find anchor "${r.name}" in antigravity-gateway.js.`);
    }
    next = next.replace(r.from, r.to);
  }
  // Pass gatewayLog, quotaManager, and omniSession into sendWithCooldownWait calls
  next = next.replace(
    `onThinkingDelta: normalized.includeThinking ? onThinkingDelta : undefined\n    });`,
    `onThinkingDelta: normalized.includeThinking ? onThinkingDelta : undefined\n    }, { gatewayLog, quotaManager: pool === GEMINI_ACCOUNT_POOL ? GEMINI_QUOTA_MANAGER : QUOTA_MANAGER, omniSession });`
  );
  next = next.replace(
    `mediaScope, onAccountSelected, reuseConversation, ...taskScope, ...(nativeClientProfile ? { nativeClientProfile } : {})\n        });`,
    `mediaScope, onAccountSelected, reuseConversation, ...taskScope, ...(nativeClientProfile ? { nativeClientProfile } : {})\n        }, { gatewayLog, quotaManager: pool === GEMINI_ACCOUNT_POOL ? GEMINI_QUOTA_MANAGER : QUOTA_MANAGER, omniSession });`
  );

  return { changed: true, content: next, alreadyPatched: false };
}

function verifyJsSyntax(filePath) {
  execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
}

function run() {
  const opts = parseArgs(process.argv.slice(2));
  const gatewayDir = discoverGatewayDir(opts.gatewayDir);
  if (!gatewayDir) {
    console.error('ERROR: Could not locate installed antigravity-gateway. Pass --gateway-dir <path>.');
    process.exit(1);
  }

  const multimediaPath = path.join(gatewayDir, 'src', 'multimedia.js');
  const directProviderPath = path.join(gatewayDir, 'src', 'direct-provider.js');
  const entryPath = path.join(gatewayDir, 'antigravity-gateway.js');
  const installedAddonPath = path.join(gatewayDir, 'src', 'omni-gateway-addon.cjs');
  const files = [
    { name: 'src/multimedia.js', filePath: multimediaPath, backupPath: `${multimediaPath}.omni-orig`, patcher: patchMultimedia },
    { name: 'src/direct-provider.js', filePath: directProviderPath, backupPath: `${directProviderPath}.omni-orig`, patcher: patchDirectProvider },
    { name: 'antigravity-gateway.js', filePath: entryPath, backupPath: `${entryPath}.omni-orig`, patcher: patchGatewayEntry }
  ];

  if (opts.mode === 'check') {
    let allPatched = true;
    for (const f of files) {
      const content = fs.readFileSync(f.filePath, 'utf8');
      const patched = content.includes(MARKER);
      if (!patched) allPatched = false;
      console.log(`${patched ? '[PATCHED v9]' : LEGACY_MARKERS.some((m) => content.includes(m)) ? '[OUTDATED]' : '[UNPATCHED]'} ${f.name} (${f.filePath})`);
    }
    if (!fs.existsSync(installedAddonPath)) {
      allPatched = false;
      console.log(`[MISSING] src/omni-gateway-addon.cjs (${installedAddonPath})`);
    } else {
      console.log(`[INSTALLED] src/omni-gateway-addon.cjs (${installedAddonPath})`);
    }
    process.exit(allPatched ? 0 : 2);
  }

  if (opts.mode === 'revert') {
    for (const f of files) {
      if (fs.existsSync(f.backupPath)) {
        fs.copyFileSync(f.backupPath, f.filePath);
        verifyJsSyntax(f.filePath);
        console.log(`[REVERTED] ${f.name}`);
      } else {
        console.log(`[SKIP] No backup found for ${f.name}`);
      }
    }
    if (fs.existsSync(installedAddonPath)) {
      fs.unlinkSync(installedAddonPath);
      console.log('[REMOVED] src/omni-gateway-addon.cjs');
    }
    return;
  }

  // Apply mode: if upgrading from v1–v8, start cleanly from .omni-orig backup
  const snapshots = files.map((f) => {
    const current = fs.readFileSync(f.filePath, 'utf8');
    const base = LEGACY_MARKERS.some((m) => current.includes(m)) && fs.existsSync(f.backupPath)
      ? fs.readFileSync(f.backupPath, 'utf8')
      : current;
    return { ...f, current, base };
  });
  const prevAddon = fs.existsSync(installedAddonPath) ? fs.readFileSync(installedAddonPath) : null;

  try {
    fs.copyFileSync(ADDON_PATH, installedAddonPath);
    verifyJsSyntax(installedAddonPath);
    console.log(`[COPIED + VERIFIED] src/omni-gateway-addon.cjs -> ${installedAddonPath}`);

    for (const f of snapshots) {
      if (f.current.includes(MARKER)) {
        console.log(`[ALREADY PATCHED v9] ${f.name}`);
        continue;
      }
      const result = f.patcher(f.base);
      if (!fs.existsSync(f.backupPath)) {
        fs.writeFileSync(f.backupPath, f.base, 'utf8');
      }
      fs.writeFileSync(f.filePath, result.content, 'utf8');
      verifyJsSyntax(f.filePath);
      console.log(`[PATCHED v9 + VERIFIED] ${f.name}`);
    }
    console.log('\nGateway v9 patch applied successfully (cross-model thought_signature & Claude thinking.signature fixes + quota-reset hold/auto-resume engine + /v1/codex-recovery + DNS-rebinding guard + all v8 omni-modal & CUA features).');
  } catch (err) {
    console.error(`Patch failed: ${err.message}. Rolling back...`);
    for (const f of snapshots) {
      fs.writeFileSync(f.filePath, f.current, 'utf8');
    }
    if (prevAddon !== null) {
      fs.writeFileSync(installedAddonPath, prevAddon);
    } else if (fs.existsSync(installedAddonPath)) {
      fs.unlinkSync(installedAddonPath);
    }
    process.exit(1);
  }
}

const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isDirectCli) {
  run();
}

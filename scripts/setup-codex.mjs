#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listModels } from '../src/gateway-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_SERVER_PATH = path.join(REPO_ROOT, 'src', 'mcp-server.mjs');

const EFFORT_DESC = {
  low: 'Fast responses with lighter reasoning',
  medium: 'Balanced speed and reasoning depth',
  high: 'Deeper reasoning for complex tasks',
  xhigh: 'Maximum reasoning depth for the hardest tasks'
};

function parseArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run'),
    uninstall: argv.includes('--uninstall'),
    rebuildCatalog: argv.includes('--rebuild-catalog'),
    codexHome: process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  };
}

function chooseNodeBinary() {
  const major = Number(process.versions.node.split('.')[0] || 0);
  const candidates = major >= 20
    ? [process.execPath, '/opt/homebrew/bin/node', '/usr/local/bin/node']
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return process.execPath;
}

function formatGxuDisplayName(slug) {
  const base = String(slug || '').replace(/-g$/, '');
  const match = base.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9]+)$/i);
  if (match) {
    const name = match[2].charAt(0).toUpperCase() + match[2].slice(1).toLowerCase();
    return `Gemini ${name} (GXU)`;
  }
  return `${base} (GXU)`;
}

function normalizeModelCapabilities(m) {
  let audioAdded = false;
  let originalImageDetailSet = false;
  let gxuEnabled = false;
  if (m.supports_audio === true) {
    const mods = Array.isArray(m.input_modalities) ? [...m.input_modalities] : ['text'];
    if (!mods.includes('audio')) {
      mods.push('audio');
      m.input_modalities = mods;
      audioAdded = true;
    }
  }
  if (m.supports_images === true && m.supports_image_detail_original !== true) {
    m.supports_image_detail_original = true;
    originalImageDetailSet = true;
  }
  const slug = String(m.slug || '');
  const isGxuModel = m.upstream_provider === 'gemini' || /^gemini-.*-g$/i.test(slug);
  if (isGxuModel) {
    const isEffortAlias = /-(low|medium|high|xhigh)-g$/i.test(slug);
    if (isEffortAlias) {
      if (m.visibility !== 'hide') {
        m.visibility = 'hide';
        gxuEnabled = true;
      }
    } else {
      if (m.visibility !== 'list') {
        m.visibility = 'list';
        gxuEnabled = true;
      }
      const desiredName = formatGxuDisplayName(slug);
      if (!m.display_name || m.display_name === slug) {
        m.display_name = desiredName;
        gxuEnabled = true;
      }
      const gxuDesc = 'Independent Gemini GXU quota pool via Antigravity Gateway (text & tools only).';
      if (!m.description || m.description === 'Model provided through the local Antigravity Gateway.') {
        m.description = gxuDesc;
        gxuEnabled = true;
      }
    }
  }
  return { audioAdded, originalImageDetailSet, gxuEnabled };
}

async function buildFreshCatalogFromGateway() {
  const res = await listModels();
  const rawModels = Array.isArray(res.models) ? res.models : Array.isArray(res.data) ? res.data : [];
  if (!rawModels.length) throw new Error('Gateway returned empty model list.');

  // Consolidate base models (e.g., gemini-4-neon-{low,medium,high,xhigh} -> gemini-4-neon)
  const effortSuffixRe = /^(.+)-(low|medium|high|xhigh)$/;
  const grouped = new Map();
  const passthrough = [];

  for (const entry of rawModels) {
    const slug = entry.slug || entry.id;
    if (!slug) continue;
    const match = slug.match(effortSuffixRe);
    if (match && !slug.includes('-tiered-') && !slug.endsWith('-g')) {
      const [, base, effort] = match;
      if (!grouped.has(base)) grouped.set(base, { base, variants: new Map() });
      grouped.get(base).variants.set(effort, { ...entry, slug });
      passthrough.push({ ...entry, slug, visibility: 'hide' });
    } else {
      passthrough.push({ ...entry, slug });
    }
  }

  const consolidated = [];
  const effortOrder = ['low', 'medium', 'high', 'xhigh'];
  let priority = 0;

  for (const [base, { variants }] of grouped.entries()) {
    const representative = variants.get('high') || variants.get('medium') || [...variants.values()][0];
    const levels = effortOrder
      .filter((e) => variants.has(e))
      .map((effort) => ({ effort, description: EFFORT_DESC[effort] }));
    const model = {
      ...structuredClone(representative),
      slug: base,
      display_name: (representative.display_name || base).replace(/\s*\((Low|Medium|High|XHigh)\)\s*$/i, '').trim(),
      visibility: 'list',
      priority: priority++,
      default_reasoning_level: variants.has('high') ? 'high' : levels[0]?.effort || null,
      supported_reasoning_levels: levels
    };
    delete model.fixed_thinking_config;
    normalizeModelCapabilities(model);
    consolidated.push(model);
  }

  const filteredPassthrough = [];
  for (const item of passthrough) {
    if (grouped.has(item.slug)) continue;
    if (!item.visibility) item.visibility = 'list';
    normalizeModelCapabilities(item);
    item.priority = priority++;
    filteredPassthrough.push(item);
  }

  return { models: [...consolidated, ...filteredPassthrough] };
}

async function updateModelCatalog(codexHome, { dryRun, rebuildCatalog }) {
  const catalogPath = path.join(codexHome, 'antigravity-models.json');
  if (!fs.existsSync(catalogPath) || rebuildCatalog) {
    try {
      const generated = await buildFreshCatalogFromGateway();
      console.log(`[MODEL CATALOG] Built consolidated catalog (${generated.models.length} models) from local gateway -> ${catalogPath}`);
      if (!dryRun) {
        if (fs.existsSync(catalogPath) && !fs.existsSync(`${catalogPath}.omni-orig`)) {
          fs.copyFileSync(catalogPath, `${catalogPath}.omni-orig`);
        }
        fs.writeFileSync(catalogPath, `${JSON.stringify(generated, null, 2)}\n`, 'utf8');
      }
      return;
    } catch (err) {
      console.log(`[SKIP] Could not build catalog from gateway: ${err.message}`);
      return;
    }
  }

  const raw = fs.readFileSync(catalogPath, 'utf8');
  const data = JSON.parse(raw);
  const models = Array.isArray(data.models) ? data.models : [];
  let audioAdded = 0;
  let originalImageDetailCount = 0;
  let gxuEnabledCount = 0;

  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const res = normalizeModelCapabilities(m);
    if (res.audioAdded) audioAdded++;
    if (res.originalImageDetailSet) originalImageDetailCount++;
    if (res.gxuEnabled) gxuEnabledCount++;
  }

  console.log(`[MODEL CATALOG] ${catalogPath}: audio modality added=${audioAdded}, original image detail enabled=${originalImageDetailCount}, gxu updated=${gxuEnabledCount}.`);
  if (!dryRun && (audioAdded > 0 || originalImageDetailCount > 0 || gxuEnabledCount > 0)) {
    const backup = `${catalogPath}.omni-orig`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, raw, 'utf8');
    fs.writeFileSync(catalogPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  }
}

function updateCodexConfig(codexHome, { dryRun, uninstall }) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) {
    console.error(`[ERROR] Codex config not found at ${configPath}.`);
    console.error('Please initialize Codex / antigravity-gateway first so ~/.codex/config.toml exists, then re-run `npm run setup`.');
    process.exit(1);
  }

  const raw = fs.readFileSync(configPath, 'utf8');
  const nodeBin = chooseNodeBinary();
  const gatewayBaseUrl = String(process.env.ANTIGRAVITY_GATEWAY_URL || 'http://127.0.0.1:9897').replace(/\/+$/, '');
  const blockRegex = /\n?\[mcp_servers\.gemini-omnimodal\][\s\S]*?(?=\n\[(?:[^\]]+)\]|$)/g;
  let next = raw.replace(blockRegex, '').trimEnd();

  if (uninstall) {
    console.log(`[CONFIG] Removing [mcp_servers.gemini-omnimodal] from ${configPath}`);
    if (!dryRun) {
      fs.writeFileSync(configPath, `${next}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(configPath, 0o600); } catch { /* ignore */ }
    }
    return;
  }

  // Configure Codex native retry/wait timeouts and usage_url under [model_providers.antigravity]
  const providerRe = /(\[model_providers\.antigravity\][\s\S]*?)(?=\n\[|$)/;
  const providerMatch = next.match(providerRe);
  if (providerMatch) {
    let block = providerMatch[1];
    const desired = [
      ['usage_url', JSON.stringify(`${gatewayBaseUrl}/v1/codex-usage`)],
      ['request_max_retries', '8'],
      ['stream_max_retries', '8'],
      ['stream_idle_timeout_ms', '600000']
    ];
    for (const [k, v] of desired) {
      const keyRe = new RegExp(`^${k}\\s*=.*$`, 'm');
      if (keyRe.test(block)) block = block.replace(keyRe, () => `${k} = ${v}`);
      else block = `${block.trimEnd()}\n${k} = ${v}`;
    }
    next = next.replace(providerRe, () => block);
    console.log('[CONFIG] Configured [model_providers.antigravity] wait/retry (max_retries=8, idle_timeout=600s) + usage_url');
  }

  // Upgrade web_search from "disabled" to "live" so Codex's native web_search routes to Google Search via Antigravity Gateway.
  if (/^web_search\s*=\s*"disabled"/m.test(next)) {
    next = next
      .replace(/^web_search\s*=\s*"disabled"/m, 'web_search = "live"');
    console.log('[CONFIG] Upgraded web_search = "disabled" -> "live" (native Google Search grounding)');
  }

  const section = [
    '',
    '[mcp_servers.gemini-omnimodal]',
    `command = ${JSON.stringify(nodeBin)}`,
    `args = [${JSON.stringify(MCP_SERVER_PATH)}]`,
    'startup_timeout_sec = 30',
    ''
  ].join('\n');

  next = `${next}\n${section}`;
  console.log(`[CONFIG] Registering [mcp_servers.gemini-omnimodal] in ${configPath}`);
  console.log(`         command = ${nodeBin}`);
  console.log(`         args    = [${MCP_SERVER_PATH}]`);

  if (!dryRun) {
    const backup = `${configPath}.omni-orig`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, raw, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(configPath, next, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(configPath, 0o600); } catch { /* ignore */ }
  }
}

const opts = parseArgs(process.argv.slice(2));
await updateModelCatalog(opts.codexHome, opts);
updateCodexConfig(opts.codexHome, opts);
console.log(opts.dryRun ? '\nDry-run complete (no files changed).' : '\nCodex setup complete. Restart Codex Desktop / start a new Codex CLI session to load all updates.');

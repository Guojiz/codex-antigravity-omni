import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:9897';
export const DEFAULT_MODEL = process.env.ANTIGRAVITY_OMNI_MODEL || 'gemini-4-neon';
export const DEFAULT_FAST_MODEL = process.env.ANTIGRAVITY_OMNI_FAST_MODEL || 'gemini-helium';
export const DEFAULT_IMAGE_MODEL = process.env.ANTIGRAVITY_OMNI_IMAGE_MODEL || 'gemini-nano-banana-3';

const ASPECT_RATIO_TO_SIZE = {
  '1:1': '1024x1024',
  '16:9': '1536x864',
  '9:16': '864x1536',
  '4:3': '1152x896',
  '3:4': '896x1152',
  '3:2': '1248x832',
  '2:3': '832x1248'
};

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export function resolveGatewayConfig() {
  const baseUrl = String(process.env.ANTIGRAVITY_GATEWAY_URL || DEFAULT_GATEWAY_URL).replace(/\/+$/, '');
  let apiKey = process.env.ANTIGRAVITY_GATEWAY_API_KEY || process.env.ANTIGRAVITY_CLIENT_API_KEY || '';

  if (!apiKey && isLoopbackUrl(baseUrl)) {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const candidates = [
      path.join(codexHome, 'config.toml'),
      path.join(codexHome, 'antigravity.config.toml')
    ];
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      try {
        const text = fs.readFileSync(file, 'utf8');
        const sectionMatch = text.match(/\[model_providers\.antigravity\]([\s\S]*?)(?:\n\[|$)/);
        const isDedicatedFile = path.basename(file) === 'antigravity.config.toml';
        const scope = sectionMatch ? sectionMatch[1] : (isDedicatedFile ? text : '');
        if (!scope) continue;
        const tokenMatch = scope.match(/^\s*experimental_bearer_token\s*=\s*"([^"]+)"/m);
        if (tokenMatch?.[1]) {
          apiKey = tokenMatch[1];
          break;
        }
      } catch {
        // Gateway may run keyless on loopback.
      }
    }
  }

  return { baseUrl, apiKey };
}

function buildHeaders(apiKey, extra = {}) {
  const headers = { ...extra };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
    headers['x-api-key'] = apiKey;
  }
  return headers;
}

export async function listModels({ timeoutMs = 15000 } = {}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const res = await fetch(`${baseUrl}/v1/models`, {
    method: 'GET',
    headers: buildHeaders(apiKey),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway /v1/models failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

export async function callResponses({
  model = DEFAULT_MODEL,
  input,
  instructions,
  maxOutputTokens = 8192,
  reasoningEffort = 'medium',
  timeoutMs = 180000
}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const payload = {
    model,
    input,
    stream: false,
    max_output_tokens: maxOutputTokens,
    ...(instructions ? { instructions } : {}),
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {})
  };

  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: buildHeaders(apiKey, { 'content-type': 'application/json' }),
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway /v1/responses failed (HTTP ${res.status}): ${raw.slice(0, 600)}`);
  }

  const data = JSON.parse(raw);
  const texts = [];
  for (const item of data.output || []) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const block of item.content) {
        if (block?.type === 'output_text' && typeof block.text === 'string' && block.text) {
          texts.push(block.text);
        }
      }
    }
  }

  return {
    text: texts.join('\n').trim(),
    model: data.model || model,
    status: data.status || 'completed',
    usage: data.usage || null,
    elapsedMs: Date.now() - startedAt,
    raw: data
  };
}

export async function callGoogleSearch({
  query,
  model = DEFAULT_MODEL,
  domain,
  timeoutMs = 60000
}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const prompt = domain
    ? `Search the web for: ${query}\nPrioritize authoritative results from domain: ${domain}\nReturn a concise, factual summary with source URLs.`
    : `Search the web for: ${query}\nReturn a concise, factual summary with source URLs.`;

  const payload = {
    model,
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }],
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    tool_choice: { type: 'tool', name: 'web_search' }
  };

  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: buildHeaders(apiKey, {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01'
    }),
    body: JSON.stringify(payload),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway Google Search failed (HTTP ${res.status}): ${raw.slice(0, 600)}`);
  }

  const data = JSON.parse(raw);
  const textParts = [];
  const sources = [];

  for (const block of data.content || []) {
    if (block?.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block?.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const item of block.content) {
        if (item?.type === 'web_search_result' && item.url) {
          sources.push({ title: item.title || item.url, url: item.url });
        }
      }
    }
  }

  const uniqueSources = [...new Map(sources.map((s) => [s.url, s])).values()];
  return {
    text: textParts.join('\n\n').trim(),
    sources: uniqueSources,
    model: data.model || model,
    usage: data.usage || null,
    elapsedMs: Date.now() - startedAt
  };
}

export async function callImageGeneration({
  prompt,
  model = DEFAULT_IMAGE_MODEL,
  aspectRatio = '1:1',
  timeoutMs = 120000
}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const size = ASPECT_RATIO_TO_SIZE[aspectRatio] || '1024x1024';
  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/v1/images/generations`, {
    method: 'POST',
    headers: buildHeaders(apiKey, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      model,
      prompt,
      size,
      response_format: 'b64_json'
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway /v1/images/generations failed (HTTP ${res.status}): ${raw.slice(0, 600)}`);
  }

  const data = JSON.parse(raw);
  const first = data.data?.[0];
  if (!first?.b64_json) {
    throw new Error('Gateway returned no base64 image data.');
  }

  const mimeType = data.artifacts?.[0]?.media_type || 'image/png';
  return {
    base64: first.b64_json,
    mimeType,
    model,
    revisedPrompt: first.revised_prompt || null,
    elapsedMs: Date.now() - startedAt
  };
}

export async function callImageEdit({
  prompt,
  images,
  model = DEFAULT_IMAGE_MODEL,
  aspectRatio = null,
  timeoutMs = 120000
}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  form.append('response_format', 'b64_json');
  if (aspectRatio && ASPECT_RATIO_TO_SIZE[aspectRatio]) {
    form.append('size', ASPECT_RATIO_TO_SIZE[aspectRatio]);
  }
  for (const img of images) {
    form.append('image', new Blob([img.buffer], { type: img.mimeType }), img.filename);
  }

  const startedAt = Date.now();
  const res = await fetch(`${baseUrl}/v1/images/edits`, {
    method: 'POST',
    headers: buildHeaders(apiKey),
    body: form,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway /v1/images/edits failed (HTTP ${res.status}): ${raw.slice(0, 600)}`);
  }

  const data = JSON.parse(raw);
  const first = data.data?.[0];
  if (!first?.b64_json) {
    throw new Error('Gateway image edit returned no base64 image data.');
  }

  const mimeType = data.artifacts?.[0]?.media_type || 'image/png';
  return {
    base64: first.b64_json,
    mimeType,
    model,
    revisedPrompt: first.revised_prompt || null,
    elapsedMs: Date.now() - startedAt
  };
}

export async function getQuotaUsage({ timeoutMs = 10000 } = {}) {
  const { baseUrl, apiKey } = resolveGatewayConfig();
  const res = await fetch(`${baseUrl}/v1/codex-usage`, {
    method: 'GET',
    headers: buildHeaders(apiKey),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gateway /v1/codex-usage failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
  return { baseUrl, data: JSON.parse(text) };
}

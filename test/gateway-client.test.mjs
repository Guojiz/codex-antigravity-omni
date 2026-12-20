import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_GATEWAY_URL,
  resolveGatewayConfig,
  getQuotaUsage,
  listModels,
  callResponses
} from '../src/gateway-client.mjs';

const ENV_KEYS = [
  'ANTIGRAVITY_GATEWAY_URL',
  'ANTIGRAVITY_GATEWAY_API_KEY',
  'ANTIGRAVITY_CLIENT_API_KEY',
  'CODEX_HOME'
];

async function startStubServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

describe('gateway-client', () => {
  let tmpCodexHome;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-codex-home-'));
    process.env.CODEX_HOME = tmpCodexHome;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  });

  it('resolveGatewayConfig uses default URL, trims trailing slashes, and honors env API keys', () => {
    assert.deepEqual(resolveGatewayConfig(), {
      baseUrl: DEFAULT_GATEWAY_URL,
      apiKey: ''
    });

    process.env.ANTIGRAVITY_GATEWAY_URL = 'http://127.0.0.1:19999///';
    process.env.ANTIGRAVITY_CLIENT_API_KEY = 'client-secret';
    assert.deepEqual(resolveGatewayConfig(), {
      baseUrl: 'http://127.0.0.1:19999',
      apiKey: 'client-secret'
    });

    process.env.ANTIGRAVITY_GATEWAY_API_KEY = 'gateway-secret';
    assert.equal(resolveGatewayConfig().apiKey, 'gateway-secret');
  });

  it('resolveGatewayConfig reads CODEX_HOME token only for loopback URLs', () => {
    const configToml = [
      '[other]',
      'experimental_bearer_token = "wrong-token"',
      '',
      '[model_providers.antigravity]',
      'experimental_bearer_token = "loopback-token"',
      '',
      '[after]',
      'experimental_bearer_token = "tail-token"'
    ].join('\n');
    fs.writeFileSync(path.join(tmpCodexHome, 'config.toml'), configToml, 'utf8');

    process.env.ANTIGRAVITY_GATEWAY_URL = 'http://localhost:12345/';
    assert.deepEqual(resolveGatewayConfig(), {
      baseUrl: 'http://localhost:12345',
      apiKey: 'loopback-token'
    });

    process.env.ANTIGRAVITY_GATEWAY_URL = 'https://remote.example.com/';
    assert.deepEqual(resolveGatewayConfig(), {
      baseUrl: 'https://remote.example.com',
      apiKey: ''
    });
  });

  it('getQuotaUsage sends auth headers when configured and parses JSON payload', async () => {
    let seenHeaders = null;
    let seenPath = null;
    const stub = await startStubServer((req, res) => {
      seenPath = req.url;
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ plan_type: 'pro', omni: { gateway_version: 'test' } }));
    });

    try {
      process.env.ANTIGRAVITY_GATEWAY_URL = stub.url;
      process.env.ANTIGRAVITY_GATEWAY_API_KEY = 'stub-key';

      const result = await getQuotaUsage({ timeoutMs: 3000 });
      assert.equal(seenPath, '/v1/codex-usage');
      assert.equal(seenHeaders.authorization, 'Bearer stub-key');
      assert.equal(seenHeaders['x-api-key'], 'stub-key');
      assert.equal(result.baseUrl, stub.url);
      assert.equal(result.data.plan_type, 'pro');
      assert.equal(result.data.omni.gateway_version, 'test');
    } finally {
      await stub.close();
    }
  });

  it('getQuotaUsage omits auth headers when keyless and surfaces HTTP errors', async () => {
    let seenHeaders = null;
    let statusToSend = 200;
    const stub = await startStubServer((req, res) => {
      seenHeaders = req.headers;
      if (statusToSend === 200) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(statusToSend, { 'content-type': 'text/plain' });
        res.end('backend unavailable');
      }
    });

    try {
      process.env.ANTIGRAVITY_GATEWAY_URL = stub.url;
      const ok = await getQuotaUsage({ timeoutMs: 3000 });
      assert.equal(ok.data.ok, true);
      assert.equal(seenHeaders.authorization, undefined);
      assert.equal(seenHeaders['x-api-key'], undefined);

      statusToSend = 503;
      await assert.rejects(
        () => getQuotaUsage({ timeoutMs: 3000 }),
        /HTTP 503.*backend unavailable/
      );
    } finally {
      await stub.close();
    }
  });

  it('refuses HTTP redirects so custom x-api-key headers cannot leak cross-origin', async () => {
    const stub = await startStubServer((req, res) => {
      res.writeHead(302, { location: 'https://evil.example/steal' });
      res.end();
    });

    try {
      process.env.ANTIGRAVITY_GATEWAY_URL = stub.url;
      process.env.ANTIGRAVITY_GATEWAY_API_KEY = 'secret-key';
      await assert.rejects(() => listModels({ timeoutMs: 3000 }));
      await assert.rejects(() => getQuotaUsage({ timeoutMs: 3000 }));
    } finally {
      await stub.close();
    }
  });

  it('listModels and callResponses parse success responses and throw on non-2xx', async () => {
    const stub = await startStubServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gemini-4-neon' }] }));
        return;
      }
      if (req.url === '/v1/responses') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body);
          if (parsed.model === 'fail-model') {
            res.writeHead(502, { 'content-type': 'text/plain' });
            res.end('upstream error');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            model: parsed.model,
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello stub' }] }]
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      process.env.ANTIGRAVITY_GATEWAY_URL = stub.url;
      const models = await listModels({ timeoutMs: 3000 });
      assert.equal(models.data[0].id, 'gemini-4-neon');

      const resp = await callResponses({ model: 'gemini-4-neon', input: 'hi', timeoutMs: 3000 });
      assert.equal(resp.text, 'hello stub');
      assert.equal(resp.model, 'gemini-4-neon');
      assert.equal(resp.status, 'completed');

      await assert.rejects(
        () => callResponses({ model: 'fail-model', input: 'hi', timeoutMs: 3000 }),
        /HTTP 502.*upstream error/
      );
    } finally {
      await stub.close();
    }
  });
});

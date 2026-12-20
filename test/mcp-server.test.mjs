import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { saveOmniMedia } from '../src/omni-media-cache.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.resolve(__dirname, '..', 'src', 'mcp-server.mjs');

const EXPECTED_TOOLS = [
  'inspect_video',
  'inspect_document',
  'inspect_audio',
  'load_audio',
  'load_video',
  'load_document',
  'unload_media',
  'generate_image_file',
  'edit_image_file',
  'inspect_media_batch',
  'antigravity_quota',
  'gemini_search'
];

function createRpcClient(child) {
  let nextId = 1;
  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    while (true) {
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) break;
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  child.on('exit', (code) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`MCP server exited unexpectedly with code ${code}`));
    }
    pending.clear();
  });

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for response to ${method}`));
        }, 5000);
        pending.set(id, {
          resolve(msg) {
            clearTimeout(timer);
            resolve(msg);
          },
          reject(err) {
            clearTimeout(timer);
            reject(err);
          }
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }
  };
}

describe('mcp-server stdio protocol', () => {
  let tmpCacheDir;
  let tmpCodexHome;
  let prevCacheDir;
  let child;
  let rpc;

  before(() => {
    prevCacheDir = process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-mcp-cache-'));
    tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-mcp-codex-'));
    process.env.ANTIGRAVITY_OMNI_CACHE_DIR = tmpCacheDir;

    child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        ANTIGRAVITY_OMNI_CACHE_DIR: tmpCacheDir,
        CODEX_HOME: tmpCodexHome,
        ANTIGRAVITY_GATEWAY_URL: 'http://127.0.0.1:1'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    rpc = createRpcClient(child);
  });

  after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    if (prevCacheDir === undefined) delete process.env.ANTIGRAVITY_OMNI_CACHE_DIR;
    else process.env.ANTIGRAVITY_OMNI_CACHE_DIR = prevCacheDir;
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  });

  it('handles initialize, notification, and ping', async () => {
    const init = await rpc.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'gemini-omnimodal');
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });

    rpc.notify('notifications/initialized');

    const ping = await rpc.request('ping');
    assert.deepEqual(ping.result, {});
  });

  it('lists exact 12 tools, empty resources, and empty prompts', async () => {
    const toolsRes = await rpc.request('tools/list');
    const names = toolsRes.result.tools.map((t) => t.name);
    assert.equal(names.length, 12);
    assert.deepEqual(names, EXPECTED_TOOLS);

    const resourcesRes = await rpc.request('resources/list');
    assert.deepEqual(resourcesRes.result, { resources: [] });

    const promptsRes = await rpc.request('prompts/list');
    assert.deepEqual(promptsRes.result, { prompts: [] });
  });

  it('returns -32601 for unknown method and isError=true for unknown tool', async () => {
    const badMethod = await rpc.request('does/not/exist');
    assert.equal(badMethod.error.code, -32601);

    const badTool = await rpc.request('tools/call', { name: 'no_such_tool', arguments: {} });
    assert.equal(badTool.result.isError, true);
    assert.match(badTool.result.content[0].text, /Unknown tool: no_such_tool/i);
  });

  it('executes unload_media(all: true) against isolated temp cache dir', async () => {
    const saved = saveOmniMedia({
      buffer: Buffer.from('cached-video-data'),
      mimeType: 'video/mp4',
      filename: 'cached.mp4'
    });

    const unloadRes = await rpc.request('tools/call', {
      name: 'unload_media',
      arguments: { all: true }
    });
    assert.equal(unloadRes.result.isError, undefined);
    assert.match(unloadRes.result.content[0].text, new RegExp(saved.id));
    assert.equal(fs.existsSync(path.join(tmpCacheDir, `${saved.id}.bin`)), false);

    const secondUnload = await rpc.request('tools/call', {
      name: 'unload_media',
      arguments: { all: true }
    });
    assert.match(secondUnload.result.content[0].text, /No matching active media entries/i);
  });

  it('rejects non-image output_path and oversized batch paths before contacting gateway', async () => {
    const badOut = await rpc.request('tools/call', {
      name: 'generate_image_file',
      arguments: { prompt: 'test', output_path: path.join(os.tmpdir(), 'evil.sh') }
    });
    assert.equal(badOut.result.isError, true);
    assert.match(badOut.result.content[0].text, /Unsupported image output extension/i);

    const tooMany = await rpc.request('tools/call', {
      name: 'inspect_media_batch',
      arguments: {
        paths: Array.from({ length: 9 }, (_, i) => `/tmp/file-${i}.txt`),
        prompt: 'compare'
      }
    });
    assert.equal(tooMany.result.isError, true);
    assert.match(tooMany.result.content[0].text, /at most 8 files/i);
  });
});

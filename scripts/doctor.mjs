#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { callResponses, getQuotaUsage, listModels } from '../src/gateway-client.mjs';
import { buildSafePythonEnv, findBinary } from '../src/media-prep.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_PATH = path.join(REPO_ROOT, 'src', 'mcp-server.mjs');
const PATCH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'patch-gateway.mjs');

const TEST_MODEL = process.env.ANTIGRAVITY_DOCTOR_MODEL || 'gemini-helium';
const KEEP_FIXTURES = process.argv.includes('--keep-fixtures');

function writePureNodePng(outPath) {
  const w = 640;
  const h = 360;
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    pixels[i * 3] = 18;
    pixels[i * 3 + 1] = 52;
    pixels[i * 3 + 2] = 130;
  }
  const rect = (x0, y0, x1, y1, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
        const idx = (y * w + x) * 3;
        pixels[idx] = r;
        pixels[idx + 1] = g;
        pixels[idx + 2] = b;
      }
    }
  };
  rect(20, 20, 620, 30, 255, 220, 40);
  rect(20, 330, 620, 340, 255, 220, 40);
  rect(110, 90, 220, 115, 255, 255, 255);
  rect(195, 115, 220, 270, 255, 255, 255);
  rect(270, 90, 295, 190, 255, 255, 255);
  rect(270, 170, 380, 195, 255, 255, 255);
  rect(355, 90, 380, 270, 255, 255, 255);
  rect(430, 90, 540, 115, 255, 255, 255);
  rect(515, 115, 540, 180, 255, 255, 255);
  rect(430, 170, 540, 195, 255, 255, 255);
  rect(430, 195, 455, 250, 255, 255, 255);
  rect(430, 245, 540, 270, 255, 255, 255);
  const rawRows = [];
  for (let y = 0; y < h; y++) {
    rawRows.push(Buffer.from([0]), pixels.subarray(y * w * 3, (y + 1) * w * 3));
  }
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
  const chunk = (tag, data) => {
    const t = Buffer.from(tag, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rawRows))),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.writeFileSync(outPath, png);
}

function writePureNodePdf(outPath) {
  const stream = Buffer.from(
    '0.1 0.3 0.7 rg 50 680 512 60 re f\n' +
    '1 1 1 rg BT /F1 24 Tf 70 702 Td (Codex Antigravity Omni Test Report Q4 2026) Tj ET\n' +
    '0 0 0 rg BT /F1 18 Tf 70 620 Td (Metric Code: NEON-8420) Tj 0 -30 Td (Status: ALL MODALITIES ACTIVE) Tj ET\n',
    'ascii'
  );
  const objects = [
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'ascii'),
    Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n', 'ascii'),
    Buffer.from('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n', 'ascii'),
    Buffer.concat([
      Buffer.from(`5 0 obj\n<< /Length ${stream.length} >>\nstream\n`, 'ascii'),
      stream,
      Buffer.from('endstream\nendobj\n', 'ascii')
    ])
  ];
  const parts = [Buffer.from('%PDF-1.4\n', 'ascii')];
  const offsets = [0];
  let pos = parts[0].length;
  for (const obj of objects) {
    offsets.push(pos);
    parts.push(obj);
    pos += obj.length;
  }
  const xrefPos = pos;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  parts.push(Buffer.from(xrefLines.join(''), 'ascii'));
  fs.writeFileSync(outPath, Buffer.concat(parts));
}

function createFixtures(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore on restricted filesystems */ }
  const ffmpeg = findBinary('ffmpeg');
  const python = findBinary(process.platform === 'win32' ? 'python' : 'python3');

  const audioMp3 = path.join(dir, 'spoken_test.mp3');
  const videoAudioAiff = path.join(dir, 'video_voice.aiff');
  const audioAiff = path.join(dir, 'spoken_test.aiff');
  const videoMp4 = path.join(dir, 'av_test.mp4');
  const pdfPath = path.join(dir, 'report_test.pdf');
  const genImgPath = path.join(dir, 'generated_icon.png');
  const editImgPath = path.join(dir, 'edited_icon.png');

  let usedSpeech = false;
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/say')) {
    try {
      execFileSync('/usr/bin/say', ['-v', 'Samantha', '-o', audioAiff, 'Alpha Seven Blue Mountain'], { stdio: 'pipe', timeout: 10000 });
      execFileSync('/usr/bin/say', ['-v', 'Samantha', '-o', videoAudioAiff, 'Green Valley Nine'], { stdio: 'pipe', timeout: 10000 });
      if (fs.existsSync(audioAiff) && fs.statSync(audioAiff).size > 2048
        && fs.existsSync(videoAudioAiff) && fs.statSync(videoAudioAiff).size > 2048) {
        execFileSync(ffmpeg, ['-y', '-i', audioAiff, '-c:a', 'libmp3lame', '-b:a', '64k', audioMp3], { stdio: 'pipe', timeout: 15000 });
        usedSpeech = fs.existsSync(audioMp3) && fs.statSync(audioMp3).size > 1024;
      }
    } catch {
      usedSpeech = false;
    }
  }
  if (!usedSpeech) {
    execFileSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libmp3lame', '-b:a', '64k', audioMp3], { stdio: 'pipe' });
  }

  const pngFrame = path.join(dir, 'frame.png');
  let pngCreated = false;
  try {
    execFileSync(python, ['-c', `
import os, sys
cwd = os.getcwd()
sys.path = [p for p in sys.path if p not in ('', cwd)]
from PIL import Image, ImageDraw, ImageFont
w, h = 640, 360
img = Image.new("RGB", (w, h), (18, 52, 130))
draw = ImageDraw.Draw(img)
draw.rectangle([40, 40, 600, 320], outline=(255, 220, 40), width=8)
font = None
for fp in ["/System/Library/Fonts/Helvetica.ttc", "/System/Library/Fonts/SFNS.ttf", "/Library/Fonts/Arial.ttf"]:
    try:
        font = ImageFont.truetype(fp, 72)
        break
    except Exception:
        pass
if font is None:
    font = ImageFont.load_default()
draw.text((120, 135), "OMNI-742", fill=(255, 255, 255), font=font)
img.save(sys.argv[1])
`, pngFrame], { stdio: 'pipe', timeout: 10000, cwd: dir, env: buildSafePythonEnv() });
    pngCreated = fs.existsSync(pngFrame);
  } catch {
    pngCreated = false;
  }
  if (!pngCreated) {
    writePureNodePng(pngFrame);
  }

  if (usedSpeech) {
    execFileSync(ffmpeg, [
      '-y', '-loop', '1', '-i', pngFrame, '-i', videoAudioAiff,
      '-t', '8', '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart', videoMp4
    ], { stdio: 'pipe', timeout: 20000 });
  } else {
    execFileSync(ffmpeg, [
      '-y', '-loop', '1', '-t', '3', '-i', pngFrame,
      '-f', 'lavfi', '-t', '3', '-i', 'sine=frequency=523:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-shortest', videoMp4
    ], { stdio: 'pipe' });
  }

  writePureNodePdf(pdfPath);

  return { audioMp3, videoMp4, pdfPath, genImgPath, editImgPath, usedSpeech };
}

class McpStdioClient {
  constructor(scriptPath) {
    this.proc = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.pending = new Map();
    this.nextId = 1;
    this.buf = '';
    this.stderr = '';

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
  }

  request(method, params = {}, timeoutMs = 180000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); }
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close() {
    this.proc.kill('SIGTERM');
  }
}

async function main() {
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} — ${detail}`);
  };

  console.log(`=== Codex Antigravity Omni Doctor (model=${TEST_MODEL}) ===\n`);

  // 1. Gateway patch check
  try {
    execFileSync(process.execPath, [PATCH_SCRIPT, '--check'], { stdio: 'pipe' });
    record('Gateway patch', true, 'v9 patch verified (cross-model signature fixes + quota-reset hold/auto-resume + /v1/codex-recovery + DNS-rebinding guard + v8 omni-modal & CUA)');
  } catch {
    record('Gateway patch', false, 'Gateway is not patched yet');
  }

  // 2. Gateway live models check
  try {
    const models = await listModels();
    const list = models.data || models.models || [];
    const neon = list.find((m) => (m.id || m.slug)?.includes('gemini-4-neon'));
    const hasAudio = neon?.input_modalities?.includes('audio');
    record('Gateway /v1/models', Boolean(list.length), `${list.length} models reachable; neon audio_modality=${Boolean(hasAudio)}`);
  } catch (err) {
    record('Gateway /v1/models', false, err.message);
    process.exit(1);
  }

  // 2.5. Gateway /v1/codex-usage check
  try {
    const { data: usage } = await getQuotaUsage();
    const rec = usage?.omni?.quota_recovery;
    const ok = Boolean(usage && usage.omni && Array.isArray(usage.omni.groups) && rec && typeof rec.enabled === 'boolean');
    record('Gateway /v1/codex-usage', ok, `plan=${usage?.plan_type || 'unknown'} groups=${usage?.omni?.groups?.length ?? 0} auto_resume=${rec?.enabled ? 'on' : 'off'} waiting=${rec?.waiting_count ?? 0}`);
  } catch (err) {
    record('Gateway /v1/codex-usage', false, err.message);
  }

  // 3. Codex local config check
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const hasMcp = cfg.includes('[mcp_servers.gemini-omnimodal]');
    const webLive = /^web_search\s*=\s*"live"/m.test(cfg);
    const hasUsageUrl = /^usage_url\s*=\s*"http:\/\/127\.0\.0\.1:\d+\/v1\/codex-usage"/m.test(cfg) || /^usage_url\s*=/m.test(cfg);
    const hasRetries = /^request_max_retries\s*=\s*\d+/m.test(cfg);
    const catPath = path.join(codexHome, 'antigravity-models.json');
    let catalogNote = 'no static catalog';
    if (fs.existsSync(catPath)) {
      const cat = JSON.parse(fs.readFileSync(catPath, 'utf8'));
      const neon = (cat.models || []).find((m) => m.slug === 'gemini-4-neon');
      catalogNote = `neon modalities=${JSON.stringify(neon?.input_modalities)} hd_orig=${neon?.supports_image_detail_original}`;
    }
    record('Codex config', hasMcp && webLive && hasUsageUrl && hasRetries, `mcp=${hasMcp} web_search_live=${webLive} usage_url=${hasUsageUrl} retries=${hasRetries}; ${catalogNote}`);
  } catch (err) {
    record('Codex config', false, err.message);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-antigravity-omni-doctor-'));
  try { fs.chmodSync(tmpDir, 0o700); } catch { /* ignore on restricted filesystems */ }
  const fixtures = createFixtures(tmpDir);
  const mcp = new McpStdioClient(MCP_PATH);

  try {
    // 4. Direct Gateway Codex-wire input_audio (audio_url ONLY)
    try {
      const mp3B64 = fs.readFileSync(fixtures.audioMp3).toString('base64');
      const res = await callResponses({
        model: TEST_MODEL,
        reasoningEffort: 'low',
        input: [{
          role: 'user',
          content: [
            { type: 'input_text', text: 'Transcribe the exact words spoken in this audio clip. Reply with only the words.' },
            { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${mp3B64}` }
          ]
        }]
      });
      const hit = fixtures.usedSpeech ? /alpha|seven|blue|mountain/i.test(res.text) : res.text.length > 0;
      record('Native Codex audio_url -> Gemini', hit, `${res.elapsedMs}ms | reply="${res.text.replace(/\s+/g, ' ').slice(0, 100)}"`);
    } catch (err) {
      record('Native Codex audio_url -> Gemini', false, err.message);
    }

    // 5. MCP initialize + tools/list
    const init = await mcp.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'doctor', version: '1.5.0' }
    });
    const toolsList = await mcp.request('tools/list', {});
    const toolNames = (toolsList.tools || []).map((t) => t.name);
    const requiredTools = [
      'inspect_video', 'inspect_document', 'inspect_audio',
      'load_audio', 'load_video', 'load_document', 'unload_media',
      'generate_image_file', 'edit_image_file', 'inspect_media_batch',
      'antigravity_quota', 'gemini_search'
    ];
    const allPresent = toolNames.length === requiredTools.length && requiredTools.every((t) => toolNames.includes(t));
    record('MCP stdio handshake', allPresent, `server=${init.serverInfo?.name}@${init.serverInfo?.version} count=${toolNames.length}`);

    // 5.5. MCP antigravity_quota
    const quotaRes = await mcp.request('tools/call', {
      name: 'antigravity_quota',
      arguments: {}
    });
    const quotaText = quotaRes.content?.[0]?.text || '';
    record('MCP antigravity_quota', !quotaRes.isError && quotaText.includes('Antigravity'), quotaText.replace(/\s+/g, ' ').slice(0, 140));

    // 5.6. MCP load_video + unload_media (main-context cache round-trip)
    const loadVidRes = await mcp.request('tools/call', {
      name: 'load_video',
      arguments: { path: fixtures.videoMp4 }
    });
    const loadVidText = loadVidRes.content?.[0]?.text || '';
    const refMatch = loadVidText.match(/\[\[OMNI_MEDIA_REF:(omni_[a-f0-9]{16})\]\]/);
    let unloadOk = false;
    if (refMatch?.[1]) {
      const unloadRes = await mcp.request('tools/call', {
        name: 'unload_media',
        arguments: { media_id: refMatch[1] }
      });
      unloadOk = !unloadRes.isError && (unloadRes.content?.[0]?.text || '').includes(refMatch[1]);
    }
    record('MCP load_video + unload_media', Boolean(!loadVidRes.isError && refMatch?.[1] && unloadOk), `ref=${refMatch?.[1] || 'none'} unloaded=${unloadOk}`);

    // 6. MCP load_audio
    const loadRes = await mcp.request('tools/call', {
      name: 'load_audio',
      arguments: { path: fixtures.audioMp3 }
    });
    const audioBlock = (loadRes.content || []).find((c) => c.type === 'audio');
    record(
      'MCP load_audio (AudioContent)',
      Boolean(audioBlock && audioBlock.mimeType === 'audio/mpeg' && audioBlock.data?.length > 100),
      `mime=${audioBlock?.mimeType}, b64_len=${audioBlock?.data?.length || 0}`
    );

    // 7. MCP inspect_audio
    const audRes = await mcp.request('tools/call', {
      name: 'inspect_audio',
      arguments: {
        path: fixtures.audioMp3,
        model: TEST_MODEL,
        reasoning_effort: 'low',
        prompt: 'What exact words are spoken in this audio?'
      }
    });
    const audText = audRes.content?.[0]?.text || '';
    const audOk = !audRes.isError && (fixtures.usedSpeech ? /alpha|seven|blue|mountain/i.test(audText) : audText.length > 0);
    record('MCP inspect_audio', audOk, audText.replace(/\s+/g, ' ').slice(0, 140));

    // 8. MCP inspect_video (visual + audio)
    const vidRes = await mcp.request('tools/call', {
      name: 'inspect_video',
      arguments: {
        path: fixtures.videoMp4,
        model: TEST_MODEL,
        reasoning_effort: 'low',
        prompt: 'State (1) the exact code/number visible on screen, (2) the background color, and (3) the exact words spoken in the audio track.'
      }
    });
    const vidText = vidRes.content?.[0]?.text || '';
    const vidVisualOk = /742/.test(vidText) && /blue|蓝/i.test(vidText);
    const vidAudioOk = !fixtures.usedSpeech || /green|valley|nine/i.test(vidText);
    record('MCP inspect_video (visual+audio)', !vidRes.isError && vidVisualOk && vidAudioOk, vidText.replace(/\s+/g, ' ').slice(0, 180));

    // 9. MCP inspect_document (native PDF)
    const pdfRes = await mcp.request('tools/call', {
      name: 'inspect_document',
      arguments: {
        path: fixtures.pdfPath,
        model: TEST_MODEL,
        reasoning_effort: 'low',
        prompt: 'Extract the Metric Code and the Status line from this PDF.'
      }
    });
    const pdfText = pdfRes.content?.[0]?.text || '';
    const pdfOk = !pdfRes.isError && /8420/.test(pdfText) && /MODALITIES|ACTIVE/i.test(pdfText);
    record('MCP inspect_document (native PDF)', pdfOk, pdfText.replace(/\s+/g, ' ').slice(0, 160));

    // 10. MCP generate_image_file
    const genRes = await mcp.request('tools/call', {
      name: 'generate_image_file',
      arguments: {
        prompt: 'A minimalist flat blue geometric diamond icon on a pure white background',
        output_path: fixtures.genImgPath,
        aspect_ratio: '1:1',
        model: 'gemini-3.1-flash-image'
      }
    });
    const genImgOk = !genRes.isError && fs.existsSync(fixtures.genImgPath) && fs.statSync(fixtures.genImgPath).size > 1000
      && (genRes.content || []).some((c) => c.type === 'image' && c.data?.length > 100);
    record('MCP generate_image_file', genImgOk, genRes.content?.[0]?.text || 'failed');

    // 11. MCP edit_image_file
    const editRes = await mcp.request('tools/call', {
      name: 'edit_image_file',
      arguments: {
        image_paths: [fixtures.genImgPath],
        prompt: 'Change the blue diamond into a bright orange circle on the same white background',
        output_path: fixtures.editImgPath,
        model: 'gemini-3.1-flash-image'
      }
    });
    const editImgOk = !editRes.isError && fs.existsSync(fixtures.editImgPath) && fs.statSync(fixtures.editImgPath).size > 1000
      && (editRes.content || []).some((c) => c.type === 'image' && c.data?.length > 100);
    record('MCP edit_image_file', editImgOk, editRes.content?.[0]?.text || 'failed');

    // 12. MCP gemini_search
    const searchRes = await mcp.request('tools/call', {
      name: 'gemini_search',
      arguments: {
        query: 'Model Context Protocol official specification URL',
        model: TEST_MODEL
      }
    });
    const searchText = searchRes.content?.[0]?.text || '';
    const searchOk = !searchRes.isError && /modelcontextprotocol/i.test(searchText);
    record('MCP gemini_search (Google Search)', searchOk, searchText.replace(/\s+/g, ' ').slice(0, 160));
  } finally {
    mcp.close();
    if (!KEEP_FIXTURES) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      console.log(`\nFixtures kept in: ${tmpDir}`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('Doctor crashed:', err);
  process.exit(1);
});

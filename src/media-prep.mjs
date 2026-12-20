import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// MIME map covering 60 file extensions / 52 unique MIME types aligned with local antigravity-gateway.
const MIME_BY_EXT = {
  // Video
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.3gp': 'video/3gpp',
  '.3gpp': 'video/3gpp',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.amr': 'audio/amr',
  '.weba': 'audio/webm',
  '.pcm': 'audio/l16',
  // Image
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  // Documents & Office & Code
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.dotx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.ipynb': 'application/x-ipynb+json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'text/xml',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/x-typescript',
  '.py': 'text/x-python'
};

const DIRECT_VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mpeg', '.mpg', '.3gp']);
const DIRECT_INLINE_AUDIO_MIMES = new Set([
  'audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg', 'audio/webm', 'audio/aac', 'audio/flac'
]);
const SAFE_IMAGE_OUTPUT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const ALLOWED_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SENSITIVE_BASENAMES = new Set([
  '.env', '.npmrc', '.netrc', '.pypirc',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  'credentials.json'
]);
const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx']);

function resolveRealPathBestEffort(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function resolveNearestExistingRealPath(targetPath) {
  const resolved = path.resolve(targetPath);
  let cur = resolved;
  const suffix = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(resolveRealPathBestEffort(cur), ...suffix);
}

function isPathInside(candidate, root) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getSensitiveDirs(forWrite = false) {
  const home = resolveRealPathBestEffort(os.homedir());
  const dirs = [
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.kube'),
    path.join(home, '.codex'),
    path.join(home, '.antigravity-gateway'),
    path.join(home, '.config', 'gh'),
    path.join(home, '.docker'),
    path.join(home, 'Library', 'Keychains')
  ];
  if (forWrite) {
    dirs.push(
      path.join(home, 'Library', 'LaunchAgents'),
      '/etc', '/private/etc', '/System', '/usr', '/bin', '/sbin'
    );
  }
  return dirs.map(resolveRealPathBestEffort);
}

function getConfiguredAllowedDirs() {
  const raw = String(process.env.ANTIGRAVITY_OMNI_ALLOWED_DIRS || '').trim();
  if (!raw) return [];
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolveRealPathBestEffort(expandUserPath(entry)));
}

export function assertSafeReadPath(filePath) {
  const real = resolveRealPathBestEffort(filePath);
  const base = path.basename(real).toLowerCase();
  const ext = path.extname(real).toLowerCase();

  if (
    SENSITIVE_BASENAMES.has(base)
    || (base.startsWith('.env.') && !ALLOWED_ENV_TEMPLATES.has(base))
    || SENSITIVE_EXTS.has(ext)
    || /^service[-_]?account.*\.json$/i.test(base)
    || real === '/etc/shadow'
    || real === '/etc/master.passwd'
    || real === '/private/etc/master.passwd'
  ) {
    throw new Error(`Access denied for sensitive file: ${path.basename(filePath)}`);
  }

  for (const dir of getSensitiveDirs(false)) {
    if (isPathInside(real, dir)) {
      throw new Error(`Access denied for path inside protected directory: ${path.basename(dir)}`);
    }
  }

  const allowedDirs = getConfiguredAllowedDirs();
  if (allowedDirs.length > 0 && !allowedDirs.some((dir) => isPathInside(real, dir))) {
    throw new Error('Access denied: file is outside ANTIGRAVITY_OMNI_ALLOWED_DIRS.');
  }
  return real;
}

export function assertSafeImageOutputPath(rawPath) {
  const outPath = expandUserPath(rawPath);
  const ext = path.extname(outPath).toLowerCase();
  if (!SAFE_IMAGE_OUTPUT_EXTS.has(ext)) {
    throw new Error(`Unsupported image output extension "${ext || '(none)'}". Use one of: ${[...SAFE_IMAGE_OUTPUT_EXTS].join(', ')}.`);
  }
  try {
    const lst = fs.lstatSync(outPath);
    if (lst.isSymbolicLink()) {
      throw new Error('Refusing to overwrite a symbolic link.');
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
  const realTarget = resolveNearestExistingRealPath(outPath);
  for (const dir of getSensitiveDirs(true)) {
    if (isPathInside(realTarget, dir)) {
      throw new Error(`Refusing to write image inside protected directory: ${path.basename(dir)}`);
    }
  }
  const allowedDirs = getConfiguredAllowedDirs();
  if (allowedDirs.length > 0 && !allowedDirs.some((dir) => isPathInside(realTarget, dir))) {
    throw new Error('Refusing to write image outside ANTIGRAVITY_OMNI_ALLOWED_DIRS.');
  }
  return outPath;
}

export function assertValidImageBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    throw new Error('Invalid image payload: response buffer is empty or truncated.');
  }
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const isGif = buf.subarray(0, 6).toString('ascii') === 'GIF87a'
    || buf.subarray(0, 6).toString('ascii') === 'GIF89a';
  const isIsoBmff = buf.subarray(4, 8).toString('ascii') === 'ftyp';
  if (!isPng && !isJpeg && !isWebp && !isGif && !isIsoBmff) {
    throw new Error('Invalid image payload: decoded bytes do not match a supported image header.');
  }
}

export function writeImageFileSafely(outPath, buf) {
  assertValidImageBuffer(buf);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(outPath, flags, 0o600);
    fs.writeFileSync(fd, buf);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new Error('Refusing to overwrite a symbolic link.');
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function buildSafePythonEnv(baseEnv = process.env) {
  const env = { ...baseEnv, PYTHONSAFEPATH: '1' };
  delete env.PYTHONPATH;
  return env;
}

export function expandUserPath(rawPath) {
  const input = String(rawPath || '').trim();
  if (!input) throw new Error('File path is required.');
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), input.slice(2));
  }
  return path.resolve(input);
}

export function detectMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function findBinary(name) {
  const candidates = [
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
    path.join('/usr/bin', name)
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

export async function probeMedia(filePath) {
  const ffprobe = findBinary('ffprobe');
  try {
    const { stdout } = await execFileAsync(ffprobe, [
      '-protocol_whitelist', 'file',
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '-i', filePath
    ], { timeout: 20000, maxBuffer: 4 * 1024 * 1024 });
    const parsed = JSON.parse(stdout);
    const streams = parsed.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    return {
      durationSec: Number(parsed.format?.duration || 0) || null,
      bitrate: Number(parsed.format?.bit_rate || 0) || null,
      width: videoStream?.width || null,
      height: videoStream?.height || null,
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream)
    };
  } catch {
    return {
      durationSec: null,
      bitrate: null,
      width: null,
      height: null,
      hasVideo: null,
      hasAudio: null
    };
  }
}

function makeTempFile(ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-antigravity-omni-'));
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore on restricted filesystems */ }
  const filePath = path.join(dir, `media-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  return { dir, filePath };
}

export function safeUnlink(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch { /* ignore */ }
}

function cleanupTempFile(tmp) {
  if (!tmp) return;
  safeUnlink(tmp.filePath);
  if (tmp.dir) {
    try { fs.rmSync(tmp.dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function parseOptionalNonNegSec(val, label) {
  if (val == null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid ${label}: must be a non-negative finite number.`);
  return n;
}

function clampMaxHeight(val) {
  if (val == null || val === '') return 720;
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) throw new Error('Invalid maxHeight: must be a finite number.');
  return Math.max(144, Math.min(2160, n));
}

function parseOptionalFps(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0 || n > 60) throw new Error('Invalid fps: must be a finite number in (0, 60].');
  return n;
}

export async function prepareVideo(rawPath, {
  maxRawMb = 38,
  startSec = null,
  endSec = null,
  maxHeight = 720,
  fps = null
} = {}) {
  const filePath = expandUserPath(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Video file not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  assertSafeReadPath(filePath);

  const safeStartSec = parseOptionalNonNegSec(startSec, 'startSec');
  const safeEndSec = parseOptionalNonNegSec(endSec, 'endSec');
  const safeMaxHeight = clampMaxHeight(maxHeight);
  const safeFps = parseOptionalFps(fps);

  const ext = path.extname(filePath).toLowerCase();
  const mimeType = detectMimeType(filePath);
  const maxBytes = Math.max(2, Number(maxRawMb) || 38) * 1024 * 1024;
  const probe = await probeMedia(filePath);

  const needsTrim = safeStartSec != null || safeEndSec != null;
  const needsFps = safeFps != null;
  const needsTranscode = needsTrim || needsFps || stat.size > maxBytes || !DIRECT_VIDEO_EXTS.has(ext);

  if (!needsTranscode) {
    const buffer = fs.readFileSync(filePath);
    return {
      filePath,
      filename: path.basename(filePath),
      mimeType: mimeType.startsWith('video/') ? mimeType : 'video/mp4',
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      transcoded: false,
      probe,
      cleanup: () => {}
    };
  }

  const ffmpeg = findBinary('ffmpeg');
  const tmp = makeTempFile('.mp4');

  const clipDuration = (() => {
    const total = probe.durationSec || 60;
    const s = safeStartSec != null ? safeStartSec : 0;
    const e = safeEndSec != null ? Math.max(s + 1, safeEndSec) : total;
    return Math.max(1, e - s);
  })();

  const targetTotalKbps = Math.floor(((maxBytes * 0.82 * 8) / clipDuration) / 1000);
  const audioKbps = probe.hasAudio === false ? 0 : Math.min(96, Math.max(32, Math.floor(targetTotalKbps * 0.15)));
  const videoKbps = Math.max(180, Math.min(2800, targetTotalKbps - audioKbps));
  const effectiveHeight = clipDuration > 300 ? Math.min(safeMaxHeight, 480) : safeMaxHeight;

  const vfParts = [`scale=-2:'min(${effectiveHeight},ih)'`];
  if (needsFps) vfParts.push(`fps=${safeFps}`);

  const args = ['-nostdin', '-y', '-protocol_whitelist', 'file'];
  if (safeStartSec != null) args.push('-ss', String(safeStartSec));
  args.push('-i', filePath);
  if (safeEndSec != null) {
    const dur = safeStartSec != null ? Math.max(0.5, safeEndSec - safeStartSec) : safeEndSec;
    args.push('-t', String(dur));
  }
  args.push(
    '-vf', vfParts.join(','),
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-pix_fmt', 'yuv420p',
    '-b:v', `${videoKbps}k`,
    '-maxrate', `${Math.round(videoKbps * 1.25)}k`,
    '-bufsize', `${Math.round(videoKbps * 2)}k`,
    '-movflags', '+faststart'
  );
  if (probe.hasAudio === false) {
    args.push('-an');
  } else {
    args.push('-c:a', 'aac', '-ac', '1', '-b:a', `${audioKbps}k`);
  }
  args.push(tmp.filePath);

  try {
    await execFileAsync(ffmpeg, args, { timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
    const buffer = fs.readFileSync(tmp.filePath);
    if (buffer.length > 68 * 1024 * 1024) {
      throw new Error(`Transcoded video (${(buffer.length / 1024 / 1024).toFixed(1)} MB) still exceeds safe gateway limit; pass start_sec/end_sec or lower fps.`);
    }
    return {
      filePath,
      filename: `${path.parse(filePath).name}.proxy.mp4`,
      mimeType: 'video/mp4',
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      transcoded: true,
      probe,
      cleanup: () => cleanupTempFile(tmp)
    };
  } catch (err) {
    cleanupTempFile(tmp);
    throw new Error(`ffmpeg video preparation failed: ${err.message}`);
  }
}

export async function prepareAudio(rawPath, {
  maxRawMb = 28,
  startSec = null,
  endSec = null,
  forInlineAttachment = false
} = {}) {
  const filePath = expandUserPath(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Audio file not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  assertSafeReadPath(filePath);

  const safeStartSec = parseOptionalNonNegSec(startSec, 'startSec');
  const safeEndSec = parseOptionalNonNegSec(endSec, 'endSec');
  const mimeType = detectMimeType(filePath);
  const limitMb = forInlineAttachment ? Math.min(maxRawMb, 8) : maxRawMb;
  const maxBytes = Math.max(1, Number(limitMb)) * 1024 * 1024;
  const probe = await probeMedia(filePath);

  const needsTrim = safeStartSec != null || safeEndSec != null;
  const needsTranscode = needsTrim
    || stat.size > maxBytes
    || (forInlineAttachment && !DIRECT_INLINE_AUDIO_MIMES.has(mimeType))
    || !mimeType.startsWith('audio/');

  if (!needsTranscode) {
    const buffer = fs.readFileSync(filePath);
    return {
      filePath,
      filename: path.basename(filePath),
      mimeType,
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      transcoded: false,
      probe,
      cleanup: () => {}
    };
  }

  const ffmpeg = findBinary('ffmpeg');
  const tmp = makeTempFile('.mp3');
  const clipDuration = (() => {
    const total = probe.durationSec || 120;
    const s = safeStartSec != null ? safeStartSec : 0;
    const e = safeEndSec != null ? Math.max(s + 1, safeEndSec) : total;
    return Math.max(1, e - s);
  })();
  const targetKbps = Math.min(96, Math.max(24, Math.floor(((maxBytes * 0.85 * 8) / clipDuration) / 1000)));

  const args = ['-nostdin', '-y', '-protocol_whitelist', 'file'];
  if (safeStartSec != null) args.push('-ss', String(safeStartSec));
  args.push('-i', filePath);
  if (safeEndSec != null) {
    const dur = safeStartSec != null ? Math.max(0.5, safeEndSec - safeStartSec) : safeEndSec;
    args.push('-t', String(dur));
  }
  args.push('-vn', '-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', `${targetKbps}k`, tmp.filePath);

  try {
    await execFileAsync(ffmpeg, args, { timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    const buffer = fs.readFileSync(tmp.filePath);
    return {
      filePath,
      filename: `${path.parse(filePath).name}.mp3`,
      mimeType: 'audio/mpeg',
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      transcoded: true,
      probe,
      cleanup: () => cleanupTempFile(tmp)
    };
  } catch (err) {
    cleanupTempFile(tmp);
    throw new Error(`ffmpeg audio preparation failed: ${err.message}`);
  }
}

export async function prepareDocument(rawPath, {
  maxRawMb = 38,
  pageStart = null,
  pageEnd = null
} = {}) {
  const filePath = expandUserPath(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Document file not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  assertSafeReadPath(filePath);

  const mimeType = detectMimeType(filePath);
  if (mimeType === 'application/octet-stream') {
    throw new Error(`Unsupported document file type: ${path.basename(filePath)}`);
  }
  const maxBytes = Math.max(1, Number(maxRawMb) || 38) * 1024 * 1024;
  const wantsSlice = (pageStart != null || pageEnd != null) && mimeType === 'application/pdf';

  if (!wantsSlice) {
    if (stat.size > maxBytes) {
      throw new Error(
        `Document (${(stat.size / 1024 / 1024).toFixed(1)} MB) exceeds ${maxRawMb} MB limit.`
        + (mimeType === 'application/pdf' ? ' Pass page_start and page_end to slice a page range.' : '')
      );
    }
    const buffer = fs.readFileSync(filePath);
    return {
      filePath,
      filename: path.basename(filePath),
      mimeType,
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      sliced: false,
      cleanup: () => {}
    };
  }

  const python = findBinary(process.platform === 'win32' ? 'python' : 'python3');
  const tmp = makeTempFile('.pdf');
  const pyCode = `
import os, sys
cwd = os.getcwd()
sys.path = [p for p in sys.path if p not in ('', cwd)]
src, dst = sys.argv[1], sys.argv[2]
p_start = int(sys.argv[3]) if sys.argv[3] else 1
p_end = int(sys.argv[4]) if sys.argv[4] else 10**9
try:
    from pypdf import PdfReader, PdfWriter
    r = PdfReader(src)
    w = PdfWriter()
    total = len(r.pages)
    s = max(1, p_start)
    e = min(total, p_end)
    for i in range(s - 1, e):
        w.add_page(r.pages[i])
    with open(dst, 'wb') as f:
        w.write(f)
    print(f"{total}:{s}:{e}")
except ImportError:
    try:
        import fitz
        doc = fitz.open(src)
        total = len(doc)
        s = max(1, p_start)
        e = min(total, p_end)
        out = fitz.open()
        out.insert_pdf(doc, from_page=s - 1, to_page=e - 1)
        out.save(dst)
        print(f"{total}:{s}:{e}")
    except ImportError:
        sys.stderr.write("Neither pypdf nor PyMuPDF (fitz) is installed for PDF page slicing.\\n")
        sys.exit(2)
`;
  try {
    const { stdout } = await execFileAsync(python, [
      '-c', pyCode,
      filePath, tmp.filePath,
      pageStart != null ? String(Number(pageStart)) : '',
      pageEnd != null ? String(Number(pageEnd)) : ''
    ], { timeout: 60000, cwd: tmp.dir, env: buildSafePythonEnv() });
    const buffer = fs.readFileSync(tmp.filePath);
    if (buffer.length > maxBytes) {
      throw new Error(`Sliced PDF is still ${(buffer.length / 1024 / 1024).toFixed(1)} MB. Use a narrower page_start..page_end range.`);
    }
    return {
      filePath,
      filename: path.basename(filePath),
      mimeType: 'application/pdf',
      base64: buffer.toString('base64'),
      originalBytes: stat.size,
      sentBytes: buffer.length,
      sliced: true,
      pageInfo: stdout.trim(),
      cleanup: () => cleanupTempFile(tmp)
    };
  } catch (err) {
    cleanupTempFile(tmp);
    throw new Error(`PDF page slicing failed: ${err.stderr || err.message}`);
  }
}

export async function prepareImageForEdit(rawPath, { maxRawMb = 18 } = {}) {
  const filePath = expandUserPath(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Image file not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  assertSafeReadPath(filePath);
  if (stat.size > maxRawMb * 1024 * 1024) throw new Error(`Image ${path.basename(filePath)} exceeds ${maxRawMb} MB limit.`);
  const mimeType = detectMimeType(filePath);
  if (!mimeType.startsWith('image/')) throw new Error(`File is not a supported image: ${filePath}`);
  return {
    filePath,
    filename: path.basename(filePath),
    mimeType,
    buffer: fs.readFileSync(filePath)
  };
}

export async function prepareGenericMedia(rawPath, options = {}) {
  const filePath = expandUserPath(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  assertSafeReadPath(filePath);
  const mimeType = detectMimeType(filePath);
  if (mimeType === 'application/octet-stream') {
    throw new Error(`Unsupported file type: ${path.basename(filePath)}`);
  }
  if (mimeType.startsWith('video/')) return { kind: 'video', ...(await prepareVideo(filePath, options)) };
  if (mimeType.startsWith('audio/')) return { kind: 'audio', ...(await prepareAudio(filePath, options)) };
  if (mimeType === 'application/pdf') return { kind: 'document', ...(await prepareDocument(filePath, options)) };
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`Path is not a file: ${filePath}`);
  const maxBytes = (options.maxRawMb || 25) * 1024 * 1024;
  if (stat.size > maxBytes) throw new Error(`File ${path.basename(filePath)} exceeds ${options.maxRawMb || 25} MB limit.`);
  const buffer = fs.readFileSync(filePath);
  return {
    kind: mimeType.startsWith('image/') ? 'image' : 'document',
    filePath,
    filename: path.basename(filePath),
    mimeType,
    base64: buffer.toString('base64'),
    originalBytes: stat.size,
    sentBytes: buffer.length,
    transcoded: false,
    cleanup: () => {}
  };
}

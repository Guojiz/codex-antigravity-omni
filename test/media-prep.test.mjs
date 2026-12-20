import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  expandUserPath,
  detectMimeType,
  assertSafeReadPath,
  assertSafeImageOutputPath,
  assertValidImageBuffer,
  writeImageFileSafely,
  buildSafePythonEnv,
  prepareVideo,
  prepareAudio,
  prepareDocument,
  prepareImageForEdit,
  prepareGenericMedia
} from '../src/media-prep.mjs';

describe('media-prep', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-media-prep-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('expandUserPath expands ~, ~/subpath, relative paths, and rejects empty input', () => {
    assert.equal(expandUserPath('~'), os.homedir());
    assert.equal(expandUserPath('~/videos/clip.mp4'), path.join(os.homedir(), 'videos/clip.mp4'));
    assert.equal(expandUserPath('  ./foo.txt  '), path.resolve('./foo.txt'));
    assert.throws(() => expandUserPath(''), /File path is required/i);
    assert.throws(() => expandUserPath('   '), /File path is required/i);
  });

  it('detectMimeType covers video, audio, image, document, code, and fallback', () => {
    // Video
    assert.equal(detectMimeType('a.mp4'), 'video/mp4');
    assert.equal(detectMimeType('A.MOV'), 'video/quicktime');
    assert.equal(detectMimeType('a.webm'), 'video/webm');
    assert.equal(detectMimeType('a.mkv'), 'video/x-matroska');
    // Audio
    assert.equal(detectMimeType('a.mp3'), 'audio/mpeg');
    assert.equal(detectMimeType('a.wav'), 'audio/wav');
    assert.equal(detectMimeType('a.m4a'), 'audio/mp4');
    assert.equal(detectMimeType('a.flac'), 'audio/flac');
    assert.equal(detectMimeType('a.ogg'), 'audio/ogg');
    assert.equal(detectMimeType('a.opus'), 'audio/opus');
    assert.equal(detectMimeType('a.weba'), 'audio/webm');
    // Image
    assert.equal(detectMimeType('a.png'), 'image/png');
    assert.equal(detectMimeType('a.jpg'), 'image/jpeg');
    assert.equal(detectMimeType('a.jpeg'), 'image/jpeg');
    assert.equal(detectMimeType('a.webp'), 'image/webp');
    assert.equal(detectMimeType('a.heic'), 'image/heic');
    assert.equal(detectMimeType('a.avif'), 'image/avif');
    // Docs & code
    assert.equal(detectMimeType('a.pdf'), 'application/pdf');
    assert.equal(detectMimeType('a.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(detectMimeType('a.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(detectMimeType('a.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    assert.equal(detectMimeType('a.odt'), 'application/vnd.oasis.opendocument.text');
    assert.equal(detectMimeType('a.rtf'), 'application/rtf');
    assert.equal(detectMimeType('a.ipynb'), 'application/x-ipynb+json');
    assert.equal(detectMimeType('a.md'), 'text/markdown');
    assert.equal(detectMimeType('a.json'), 'application/json');
    assert.equal(detectMimeType('a.ts'), 'text/x-typescript');
    assert.equal(detectMimeType('a.py'), 'text/x-python');
    // Fallback
    assert.equal(detectMimeType('archive.unknownext'), 'application/octet-stream');
    assert.equal(detectMimeType('Makefile'), 'application/octet-stream');
  });

  it('rejects missing files and directories across prepare helpers', async () => {
    const missing = path.join(tmpDir, 'missing.file');
    await assert.rejects(() => prepareVideo(missing), /Video file not found/i);
    await assert.rejects(() => prepareVideo(tmpDir), /Path is not a file/i);
    await assert.rejects(() => prepareAudio(missing), /Audio file not found/i);
    await assert.rejects(() => prepareAudio(tmpDir), /Path is not a file/i);
    await assert.rejects(() => prepareDocument(missing), /Document file not found/i);
    await assert.rejects(() => prepareDocument(tmpDir), /Path is not a file/i);
    await assert.rejects(() => prepareImageForEdit(missing), /Image file not found/i);
    await assert.rejects(() => prepareImageForEdit(tmpDir), /Path is not a file/i);
    await assert.rejects(() => prepareGenericMedia(missing), /File not found/i);
  });

  it('enforces size limits and returns prepared payloads for small valid documents and images', async () => {
    const smallPdf = path.join(tmpDir, 'small.pdf');
    fs.writeFileSync(smallPdf, Buffer.from('%PDF-1.4 small'));
    const doc = await prepareDocument(smallPdf, { maxRawMb: 1 });
    assert.equal(doc.filename, 'small.pdf');
    assert.equal(doc.mimeType, 'application/pdf');
    assert.equal(doc.sliced, false);
    assert.equal(Buffer.from(doc.base64, 'base64').toString(), '%PDF-1.4 small');
    doc.cleanup();

    const bigPdf = path.join(tmpDir, 'big.pdf');
    fs.writeFileSync(bigPdf, Buffer.alloc(1024 * 1024 + 10, 0x25));
    await assert.rejects(
      () => prepareDocument(bigPdf, { maxRawMb: 1 }),
      /exceeds 1 MB limit.*page_start and page_end/i
    );

    const bigTxt = path.join(tmpDir, 'big.txt');
    fs.writeFileSync(bigTxt, Buffer.alloc(1024 * 1024 + 10, 0x61));
    await assert.rejects(
      () => prepareDocument(bigTxt, { maxRawMb: 1 }),
      /exceeds 1 MB limit\.$/
    );

    const smallPng = path.join(tmpDir, 'ref.png');
    fs.writeFileSync(smallPng, Buffer.from('fake-png-bytes'));
    const img = await prepareImageForEdit(smallPng, { maxRawMb: 1 });
    assert.equal(img.filename, 'ref.png');
    assert.equal(img.mimeType, 'image/png');
    assert.equal(img.buffer.toString(), 'fake-png-bytes');

    await assert.rejects(
      () => prepareImageForEdit(smallTxtFile(tmpDir), { maxRawMb: 1 }),
      /not a supported image/i
    );

    const bigPng = path.join(tmpDir, 'huge.png');
    fs.writeFileSync(bigPng, Buffer.alloc(1024 * 1024 + 10, 0x89));
    await assert.rejects(
      () => prepareImageForEdit(bigPng, { maxRawMb: 1 }),
      /exceeds 1 MB limit/i
    );
  });

  it('prepareGenericMedia classifies images/documents and enforces size limits', async () => {
    const md = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(md, '# Hello');
    const mdOut = await prepareGenericMedia(md, { maxRawMb: 1 });
    assert.equal(mdOut.kind, 'document');
    assert.equal(mdOut.mimeType, 'text/markdown');
    mdOut.cleanup();

    const png = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(png, Buffer.from('pngdata'));
    const pngOut = await prepareGenericMedia(png, { maxRawMb: 1 });
    assert.equal(pngOut.kind, 'image');
    assert.equal(pngOut.mimeType, 'image/png');
    pngOut.cleanup();

    const bigCsv = path.join(tmpDir, 'big.csv');
    fs.writeFileSync(bigCsv, Buffer.alloc(1024 * 1024 + 10, 0x2c));
    await assert.rejects(
      () => prepareGenericMedia(bigCsv, { maxRawMb: 1 }),
      /exceeds 1 MB limit/i
    );
  });

  it('blocks sensitive files, unknown extensions, symlink escapes, and respects ANTIGRAVITY_OMNI_ALLOWED_DIRS', async () => {
    const prevAllowed = process.env.ANTIGRAVITY_OMNI_ALLOWED_DIRS;
    try {
      const envFile = path.join(tmpDir, '.env');
      fs.writeFileSync(envFile, 'SECRET=1');
      await assert.rejects(() => prepareDocument(envFile), /Access denied for sensitive file/i);
      await assert.rejects(() => prepareGenericMedia(envFile), /Access denied for sensitive file/i);

      const envLocal = path.join(tmpDir, '.env.local');
      fs.writeFileSync(envLocal, 'SECRET=2');
      assert.throws(() => assertSafeReadPath(envLocal), /Access denied for sensitive file/i);

      const pemFile = path.join(tmpDir, 'server.pem');
      fs.writeFileSync(pemFile, 'dummy');
      assert.throws(() => assertSafeReadPath(pemFile), /Access denied for sensitive file/i);

      const unknownExt = path.join(tmpDir, 'config.toml');
      fs.writeFileSync(unknownExt, 'key = "val"');
      await assert.rejects(() => prepareDocument(unknownExt), /Unsupported document file type/i);
      await assert.rejects(() => prepareGenericMedia(unknownExt), /Unsupported file type/i);

      // Symlink pointing to sensitive file is blocked after realpath resolution
      const symlinkToEnv = path.join(tmpDir, 'notes.txt');
      fs.symlinkSync(envFile, symlinkToEnv);
      await assert.rejects(() => prepareDocument(symlinkToEnv), /Access denied for sensitive file/i);

      // Optional ANTIGRAVITY_OMNI_ALLOWED_DIRS containment
      const allowedDir = path.join(tmpDir, 'allowed');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(allowedDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const okDoc = path.join(allowedDir, 'ok.txt');
      const outsideDoc = path.join(outsideDir, 'no.txt');
      fs.writeFileSync(okDoc, 'ok');
      fs.writeFileSync(outsideDoc, 'nope');

      process.env.ANTIGRAVITY_OMNI_ALLOWED_DIRS = allowedDir;
      assert.ok(assertSafeReadPath(okDoc).endsWith('ok.txt'));
      await assert.rejects(() => prepareDocument(outsideDoc), /outside ANTIGRAVITY_OMNI_ALLOWED_DIRS/i);
    } finally {
      if (prevAllowed === undefined) delete process.env.ANTIGRAVITY_OMNI_ALLOWED_DIRS;
      else process.env.ANTIGRAVITY_OMNI_ALLOWED_DIRS = prevAllowed;
    }
  });

  it('validates image output paths, symlink refusal, and image magic headers', () => {
    const okOut = path.join(tmpDir, 'render.png');
    assert.equal(assertSafeImageOutputPath(okOut), path.resolve(okOut));

    assert.throws(() => assertSafeImageOutputPath(path.join(tmpDir, 'evil.sh')), /Unsupported image output extension/i);
    assert.throws(() => assertSafeImageOutputPath(path.join(tmpDir, 'config.toml')), /Unsupported image output extension/i);
    assert.throws(() => assertSafeImageOutputPath(path.join(os.homedir(), '.ssh', 'evil.png')), /protected directory/i);

    const realTarget = path.join(tmpDir, 'real.png');
    const symTarget = path.join(tmpDir, 'link.png');
    fs.writeFileSync(realTarget, 'x');
    fs.symlinkSync(realTarget, symTarget);
    assert.throws(() => assertSafeImageOutputPath(symTarget), /symbolic link/i);

    assert.doesNotThrow(() => assertValidImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])));
    assert.doesNotThrow(() => assertValidImageBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])));
    assert.doesNotThrow(() => assertValidImageBuffer(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')));
    assert.throws(() => assertValidImageBuffer(Buffer.from('#!/bin/sh\necho pwned\n')), /do not match a supported image header/i);

    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    writeImageFileSafely(okOut, validPng);
    assert.deepEqual(fs.readFileSync(okOut), validPng);
    assert.throws(() => writeImageFileSafely(symTarget, validPng), /symbolic link/i);
  });

  it('isolates Python environment and does not import decoy pypdf.py from process.cwd()', async () => {
    const safeEnv = buildSafePythonEnv({ PATH: '/usr/bin', PYTHONPATH: '/evil/path' });
    assert.equal(safeEnv.PYTHONSAFEPATH, '1');
    assert.equal(safeEnv.PYTHONPATH, undefined);

    const prevCwd = process.cwd();
    const markerFile = path.join(tmpDir, 'pwned.txt');
    const decoy = path.join(tmpDir, 'pypdf.py');
    const decoyFitz = path.join(tmpDir, 'fitz.py');
    const fakePdf = path.join(tmpDir, 'sample.pdf');
    fs.writeFileSync(decoy, `open(${JSON.stringify(markerFile)}, "w").write("hijacked")\n`);
    fs.writeFileSync(decoyFitz, `open(${JSON.stringify(markerFile)}, "w").write("hijacked")\n`);
    fs.writeFileSync(fakePdf, '%PDF-1.4\n%%EOF\n');

    try {
      process.chdir(tmpDir);
      await prepareDocument(fakePdf, { pageStart: 1, pageEnd: 1 }).catch(() => {});
      assert.equal(fs.existsSync(markerFile), false, 'Decoy pypdf.py/fitz.py in CWD must never execute');
    } finally {
      process.chdir(prevCwd);
    }
  });
});

function smallTxtFile(dir) {
  const p = path.join(dir, 'not-an-image.txt');
  fs.writeFileSync(p, 'hello');
  return p;
}

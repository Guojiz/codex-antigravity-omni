import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  expandUserPath,
  detectMimeType,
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
});

function smallTxtFile(dir) {
  const p = path.join(dir, 'not-an-image.txt');
  fs.writeFileSync(p, 'hello');
  return p;
}

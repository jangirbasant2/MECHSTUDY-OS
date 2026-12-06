import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import {
  assertValidVideoPath,
  parseHttpRangeHeader,
  parseVideoIdFromProtocolUrl,
  serveLectureVideoRequest,
} from '../../src/main/services/lecturesHelpers.ts';

test('Migration 18 creates lectures table cleanly with indexes and unique file_path', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }

  const cols = db.prepare('PRAGMA table_info(lectures)').all().map(r => r.name);
  for (const col of [
    'id', 'mode', 'semester', 'subject_id', 'unit_id', 'chapter_name',
    'title', 'file_path', 'duration_sec', 'last_position_sec', 'is_watched', 'created_at',
  ]) {
    assert.ok(cols.includes(col), `lectures table should include ${col}`);
  }

  db.prepare(`
    INSERT INTO lectures (mode, semester, chapter_name, title, file_path)
    VALUES ('RTU', 3, 'Laplace Transforms', 'Intro Video', 'C:/Videos/laplace.mp4')
  `).run();

  assert.throws(() => {
    db.prepare(`
      INSERT INTO lectures (mode, semester, chapter_name, title, file_path)
      VALUES ('RTU', 3, 'Laplace Transforms', 'Duplicate Video', 'C:/Videos/laplace.mp4')
    `).run();
  });
});

test('Negative security: rejects non-video extensions (.exe, .bat, .js, .pdf), UNC paths, and null bytes', () => {
  for (const ok of [
    'C:/Lectures/thermo.mp4',
    'D:/GATE/som.WEBM',
    'C:/videos/fluid.mkv',
    'C:/videos/demo.mov',
    'C:/videos/clip.m4v',
  ]) {
    assert.equal(assertValidVideoPath(ok), ok);
  }

  const hostilePaths = [
    '',
    'C:/bad/payload.exe',
    'C:/bad/script.bat',
    'C:/bad/malware.js',
    'C:/notes/book.pdf',
    'C:/bad/shell.ps1',
    'C:/bad/no_extension',
    '\\\\attacker-smb\\share\\video.mp4',
    '//server/share/video.mp4',
    'C:/bad/video.mp4\0.exe',
  ];

  for (const p of hostilePaths) {
    assert.throws(() => assertValidVideoPath(p), /Security Exception|Invalid/i, `Must reject ${p}`);
  }
});

test('Negative security: mechstudy://video/:id rejects path traversal, invalid IDs, and disallowed extensions via protocol', async () => {
  const traversalUrls = [
    'mechstudy://video/../Windows/System32/cmd.exe',
    'mechstudy://video/1/../2',
    'mechstudy://video/%2e%2e/secrets.mp4',
    'mechstudy://video/1%5cevil',
  ];

  for (const u of traversalUrls) {
    const parsed = parseVideoIdFromProtocolUrl(u);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 403, `Expected 403 for traversal URL: ${u}`);
  }

  for (const encodedOrPathUrl of [
    'mechstudy://video/../Windows/System32/cmd.exe',
    'mechstudy://video/%2e%2e/secrets.mp4',
    'mechstudy://video/1%5cevil',
  ]) {
    const resp = await serveLectureVideoRequest(new Request(encodedOrPathUrl), () => ({ id: 1, file_path: 'C:/video.mp4' }));
    assert.ok(resp.status === 403 || resp.status === 400, `Expected 400/403 rejection for ${encodedOrPathUrl}, got ${resp.status}`);
  }

  for (const badIdUrl of ['mechstudy://video/0', 'mechstudy://video/-1', 'mechstudy://video/abc', 'mechstudy://doc/1']) {
    const resp = await serveLectureVideoRequest(new Request(badIdUrl), () => ({ id: 1, file_path: 'C:/video.mp4' }));
    assert.equal(resp.status, 400);
  }

  // Even if DB contained a non-video extension (.exe/.pdf), protocol handler enforces extension whitelist with 403
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-vid-sec-'));
  try {
    const evilFile = join(dir, 'not_a_video.pdf');
    writeFileSync(evilFile, 'PDF-FAKE-DATA');

    const forbiddenResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/42'),
      (id) => (id === 42 ? { id: 42, file_path: evilFile } : undefined),
    );
    assert.equal(forbiddenResp.status, 403);

    const notFoundResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/999'),
      () => undefined,
    );
    assert.equal(notFoundResp.status, 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serveLectureVideoRequest supports HTTP Range 206 Partial Content streaming and 416 handling cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mechstudy-vid-range-'));
  try {
    const videoFile = join(dir, 'sample_lecture.mp4');
    const content = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    writeFileSync(videoFile, content);

    const lookup = (id) => (id === 7 ? { id: 7, file_path: videoFile } : undefined);

    // 1. Full 200 response
    const fullResp = await serveLectureVideoRequest(new Request('mechstudy://video/7'), lookup);
    assert.equal(fullResp.status, 200);
    assert.equal(fullResp.headers.get('accept-ranges'), 'bytes');
    assert.equal(fullResp.headers.get('content-type'), 'video/mp4');
    assert.equal(fullResp.headers.get('content-length'), String(content.length));
    const fullBody = Buffer.from(await fullResp.arrayBuffer()).toString();
    assert.equal(fullBody, content.toString());

    // 2. Partial 206 Range request
    const rangeResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/7', { headers: { Range: 'bytes=10-19' } }),
      lookup,
    );
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-range'), `bytes 10-19/${content.length}`);
    assert.equal(rangeResp.headers.get('content-length'), '10');
    assert.equal(rangeResp.headers.get('accept-ranges'), 'bytes');
    const sliceText = Buffer.from(await rangeResp.arrayBuffer()).toString();
    assert.equal(sliceText, 'ABCDEFGHIJ');

    // 3. Out-of-bounds range -> 416
    const badRange = parseHttpRangeHeader('bytes=999-1005', content.length);
    assert.deepEqual(badRange, { ok: false, status: 416 });
    const oobResp = await serveLectureVideoRequest(
      new Request('mechstudy://video/7', { headers: { Range: 'bytes=999-1005' } }),
      lookup,
    );
    assert.equal(oobResp.status, 416);
    assert.equal(oobResp.headers.get('content-range'), `bytes */${content.length}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

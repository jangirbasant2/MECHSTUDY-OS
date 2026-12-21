import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertSafeCloudWebhookUrl,
  sanitizeIncomingCloudOp,
  appendAppliedOpId,
  generateCloudSyncSecret,
} from '../../src/main/services/cloudEmailHelpers.ts';
import { APPS_SCRIPT_CODE } from '../../src/main/data/appsScriptTemplate.ts';

test('assertSafeCloudWebhookUrl blocks non-HTTPS, embedded creds, localhost, metadata IPs, and private networks', () => {
  const valid = assertSafeCloudWebhookUrl('https://script.google.com/macros/s/AKfycbDummyDeployment/exec');
  assert.equal(valid.hostname, 'script.google.com');

  const hostileUrls = [
    '',
    'not-a-url',
    'http://script.google.com/macros/s/test/exec',
    'file:///C:/Windows/System32/drivers/etc/hosts',
    'https://admin:secret@script.google.com/macros/s/test/exec',
    'https://localhost:8080/hook',
    'https://127.0.0.1/hook',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.5/internal',
    'https://192.168.1.10/api',
    'https://172.16.0.4/api',
    'https://[::1]/api',
    'https://dev.local/api',
  ];

  for (const url of hostileUrls) {
    assert.throws(() => assertSafeCloudWebhookUrl(url), /Error|Invalid|HTTPS|credentials|private/i, `Should reject ${url}`);
  }
});

test('sanitizeIncomingCloudOp rejects unsafe action types, invalid dates, and Technical Communication injections', () => {
  // Valid add_task with extreme estMinutes gets clamped cleanly
  const added = sanitizeIncomingCloudOp({
    opId: 'msg1_0',
    type: 'add_task',
    title: 'Revise Rankine Cycle Numericals',
    subjectName: 'Engineering Thermodynamics',
    plannedDate: '2026-12-04',
    estMinutes: 9999,
    priority: 'high',
    examTarget: 'GATE',
  });
  assert.ok(added);
  assert.equal(added.estMinutes, 480);
  assert.equal(added.priority, 'HIGH');
  assert.equal(added.examTarget, 'GATE');

  // Hostile or invalid ops rejected
  assert.equal(sanitizeIncomingCloudOp({ opId: 'x', type: 'run_sql', title: 'DROP TABLE study_tasks' }), null);
  assert.equal(sanitizeIncomingCloudOp({ opId: 'x', type: 'reschedule_task', taskId: 1, newDate: 'tomorrow' }), null);
  assert.equal(sanitizeIncomingCloudOp({ opId: '', type: 'mark_done', taskId: 1 }), null);

  // Strict Technical Communication exclusion (3ME1-02 / 4ME1-02)
  assert.equal(
    sanitizeIncomingCloudOp({
      opId: 'tc1',
      type: 'add_task',
      title: 'Technical Communication Essay Practice',
      plannedDate: '2026-12-04',
    }),
    null,
  );
  assert.equal(
    sanitizeIncomingCloudOp({
      opId: 'tc2',
      type: 'mark_done',
      titleMatch: '3ME1-02 assignment',
    }),
    null,
  );
});

test('appendAppliedOpId deduplicates IDs and bounds history length, while generateCloudSyncSecret produces high-entropy tokens', () => {
  let ids = ['a', 'b', 'c'];
  ids = appendAppliedOpId(ids, 'b', 3);
  assert.deepEqual(ids, ['a', 'c', 'b']);

  ids = appendAppliedOpId(ids, 'd', 3);
  assert.deepEqual(ids, ['c', 'b', 'd']);

  const s1 = generateCloudSyncSecret();
  const s2 = generateCloudSyncSecret();
  assert.ok(s1.length >= 24);
  assert.notEqual(s1, s2);
});

test('appsScriptTemplate.ts matches apps-script/Code.gs and enforces sender allowlist + SYNC_TOKEN check', () => {
  const filePath = join(process.cwd(), 'apps-script', 'Code.gs');
  const onDisk = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(APPS_SCRIPT_CODE.replace(/\r\n/g, '\n'), onDisk);
  assert.ok(onDisk.includes('safeEqual_'), 'Apps Script must verify SYNC_TOKEN with constant-time compare');
  assert.ok(onDisk.includes("getProp_('STUDENT_EMAIL')"), 'Apps Script must enforce STUDENT_EMAIL sender allowlist');
  assert.ok(onDisk.includes('isExcludedSubject_'), 'Apps Script must exclude Technical Communication');
});

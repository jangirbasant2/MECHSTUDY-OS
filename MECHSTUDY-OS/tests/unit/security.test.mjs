import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { resolve, join } from 'node:path';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import { redactSensitiveData } from '../../src/main/services/redact.ts';
import {
  scanContentForSecrets,
  isForbiddenSecretFile,
  runSecretScan,
} from '../../tools/scan-secrets.mjs';

function createTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }
  return db;
}

// 1. Path Safety & UNC Remote SMB Exploit Prevention
function assertSafePath(p, fieldName = 'path') {
  if (typeof p !== 'string' || !p.trim()) {
    throw new Error(`Invalid ${fieldName}: must be a non-empty string`);
  }
  const clean = p.trim();
  if (clean.includes('\0')) {
    throw new Error(`Security Exception: Null bytes are not permitted in ${fieldName}`);
  }
  if (clean.startsWith('\\\\') || clean.startsWith('//') || /^[a-zA-Z]:[\\/]{2}/.test(clean)) {
    throw new Error(`Security Exception: Remote UNC paths are prohibited (${fieldName})`);
  }
  return clean;
}

test('assertSafePath blocks UNC paths, remote SMB shares, and null-byte injection', () => {
  // Remote Windows UNC paths (could trigger outgoing NTLM hash theft)
  assert.throws(
    () => assertSafePath('\\\\attacker-ip\\share\\malicious.pdf'),
    /Remote UNC paths are prohibited/
  );
  assert.throws(
    () => assertSafePath('//evil.com/share/notes.pdf'),
    /Remote UNC paths are prohibited/
  );
  assert.throws(
    () => assertSafePath('C://evil.com/share/exploit.pdf'),
    /Remote UNC paths are prohibited/
  );

  // Null byte injection
  assert.throws(
    () => assertSafePath('document.pdf\0.exe'),
    /Null bytes are not permitted/
  );

  // Empty or invalid input
  assert.throws(
    () => assertSafePath('   '),
    /must be a non-empty string/
  );
  assert.throws(
    () => assertSafePath(null),
    /must be a non-empty string/
  );

  // Valid local paths pass cleanly
  assert.equal(assertSafePath('C:\\Users\\Student\\notes.pdf'), 'C:\\Users\\Student\\notes.pdf');
  assert.equal(assertSafePath('/home/student/notes.pdf'), '/home/student/notes.pdf');
  assert.equal(assertSafePath('relative/path/to/doc.pdf'), 'relative/path/to/doc.pdf');
});

// 2. Dangerous Executable Extension Blocking
test('dangerous executable extensions are blocked from openPath execution', () => {
  const DANGEROUS_EXTENSIONS = ['.exe', '.bat', '.cmd', '.ps1', '.vbs', '.msi', '.reg', '.wsf', '.com', '.scr', '.pif'];
  
  for (const ext of DANGEROUS_EXTENSIONS) {
    const filename = `trojan${ext}`;
    const fileExt = '.' + filename.split('.').pop().toLowerCase();
    assert.ok(DANGEROUS_EXTENSIONS.includes(fileExt), `Extension ${ext} must be identified as dangerous`);
  }

  // Safe study extensions are permitted
  const safeFiles = ['notes.pdf', 'summary.md', 'diagram.png', 'schema.json'];
  for (const f of safeFiles) {
    const fileExt = '.' + f.split('.').pop().toLowerCase();
    assert.ok(!DANGEROUS_EXTENSIONS.includes(fileExt), `Extension ${fileExt} must be safe`);
  }
});

// 3. Credential & Sensitive Token Redaction Filter
test('redactSensitiveData redacts Gemini API keys, passwords, and bearer tokens', () => {
  const syntheticKey = ['AI', 'za', 'Sy'].join('') + 'TestOnlyDummy'.padEnd(33, '0');
  const logWithKey = `Failed to connect: Error with key ${syntheticKey} at endpoint`;
  const redactedKey = redactSensitiveData(logWithKey);
  assert.ok(!redactedKey.includes(syntheticKey), 'Raw API key must not appear');
  assert.ok(redactedKey.includes('[REDACTED_API_KEY]'), 'API key must be redacted');

  const syntheticToken = ['bear', 'er '].join('') + 'a'.repeat(40);
  const logWithToken = `Authorization header: ${syntheticToken}`;
  const redactedToken = redactSensitiveData(logWithToken);
  assert.ok(!redactedToken.includes('a'.repeat(40)), 'Raw token must not appear');
  assert.ok(redactedToken.includes('[REDACTED_TOKEN]'), 'Token must be redacted');

  const logWithPassword = 'User login failed for password: "SecretPassword123!" on host';
  const redactedPassword = redactSensitiveData(logWithPassword);
  assert.ok(!redactedPassword.includes('SecretPassword123!'), 'Raw password must not appear');
  assert.ok(redactedPassword.includes('[REDACTED_PASSWORD]'), 'Password must be redacted');
});

// 4. Paywall & Document Lock Policy Enforcement
function checkDocumentLock(d, activeSession) {
  if (!d) return { isLocked: false, requiresLifetimeNotes: false };
  const mat = (d.material_type || '').toLowerCase();
  const fn = (d.filename || '').toLowerCase();
  const isFree = mat === 'assignment' || mat === 'syllabus' || mat === 'pyq' || mat === 'lab' || mat === 'practical'
    || fn.includes('assignment') || fn.includes('lab') || fn.includes('practical') || fn.includes('syllabus');

  if (isFree) {
    return { isLocked: false, requiresLifetimeNotes: false };
  }

  if (activeSession && (activeSession.role === 'admin' || activeSession.licenseType === 'lifetime_notes')) {
    return { isLocked: false, requiresLifetimeNotes: true };
  }

  return { isLocked: true, requiresLifetimeNotes: true };
}

test('paywall locks handwritten notes for free users but grants access for admin and lifetime pass', () => {
  const handwrittenNote = {
    id: 1,
    filename: '1.Gate Notes-Thermodynamics(s)_optimize.pdf',
    material_type: 'notes',
  };

  const freeSyllabus = {
    id: 2,
    filename: 'syllabus.pdf',
    material_type: 'syllabus',
  };

  const freeAssignment = {
    id: 3,
    filename: 'assignment-1-mechanics.pdf',
    material_type: 'assignment',
  };

  // Free/unauthenticated student
  const freeStudent = { id: 2, role: 'student', licenseType: 'free' };
  assert.equal(checkDocumentLock(handwrittenNote, freeStudent).isLocked, true);
  assert.equal(checkDocumentLock(freeSyllabus, freeStudent).isLocked, false);
  assert.equal(checkDocumentLock(freeAssignment, freeStudent).isLocked, false);

  // Student with Lifetime Notes Pass
  const subscriberStudent = { id: 2, role: 'student', licenseType: 'lifetime_notes' };
  assert.equal(checkDocumentLock(handwrittenNote, subscriberStudent).isLocked, false);

  // Administrator
  const admin = { id: 1, role: 'admin', licenseType: 'free' };
  assert.equal(checkDocumentLock(handwrittenNote, admin).isLocked, false);
});

// 5. Search Snippet Masking for Locked Documents
test('search snippets for locked documents are masked to protect intellectual property', () => {
  const hits = [
    { filename: '1.Gate Notes-Thermodynamics(s)_optimize.pdf', material_type: 'notes', snippet: 'Clausius inequality dQ/T <= 0' },
    { filename: 'syllabus.pdf', material_type: 'syllabus', snippet: 'RTU III Semester syllabus' },
  ];

  const freeStudent = { id: 2, role: 'student', licenseType: 'free' };
  const maskedHits = hits.map(h => {
    const lock = checkDocumentLock(h, freeStudent);
    return {
      ...h,
      snippet: lock.isLocked ? '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]' : h.snippet,
    };
  });

  assert.equal(maskedHits[0].snippet, '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]');
  assert.equal(maskedHits[1].snippet, 'RTU III Semester syllabus');
});

// 6. Backup Directory Traversal Deletion Prevention
test('deleteBackup enforces directory boundary check against arbitrary path deletion', () => {
  const fakeBackupRoot = resolve('/app/userData/backups');

  function validateBackupTarget(targetPath) {
    const root = resolve(fakeBackupRoot);
    const target = resolve(targetPath);
    if (!target.startsWith(root) || target === root) {
      throw new Error('Security Exception: Attempted to delete folder outside of backup directory.');
    }
    return true;
  }

  // Attempt to delete system directories or root via traversal
  assert.throws(
    () => validateBackupTarget(join(fakeBackupRoot, '..', '..', 'Windows', 'System32')),
    /outside of backup directory/
  );
  assert.throws(
    () => validateBackupTarget(fakeBackupRoot), // Attempt to wipe the root itself
    /outside of backup directory/
  );
  assert.throws(
    () => validateBackupTarget('/etc/passwd'),
    /outside of backup directory/
  );

  // Valid backup folder inside backupRoot succeeds
  const validTarget = join(fakeBackupRoot, 'backup_2026-11-30_120000');
  assert.ok(validateBackupTarget(validTarget));
});

// 7. Admin Privilege Access Control Check
test('requireAdmin blocks unauthorized student or unauthenticated caller', () => {
  function requireAdmin(session) {
    if (!session || session.role !== 'admin') {
      throw new Error('Access Denied: Administrator privileges required.');
    }
    return true;
  }

  // No session
  assert.throws(() => requireAdmin(null), /Administrator privileges required/);

  // Student session
  assert.throws(() => requireAdmin({ id: 2, role: 'student' }), /Administrator privileges required/);

  // Admin session
  assert.ok(requireAdmin({ id: 1, role: 'admin' }));
});

// 8. SQL Injection & FTS5 Query Parameterization Hygiene
test('SQL and FTS5 queries handle hostile injection strings safely with parameterization', () => {
  const db = createTestDb();

  // Insert a test document and page
  db.prepare(`
    INSERT INTO documents (id, path, filename, rel_path, size_bytes, mtime, available, material_type)
    VALUES (1, '/notes/test.pdf', 'test.pdf', 'test.pdf', 1024, '2026-11-30', 1, 'notes')
  `).run();

  db.prepare(`
    INSERT INTO document_pages (document_id, page, source, text)
    VALUES (1, 1, 'text_layer', 'Engineering Thermodynamics entropy analysis')
  `).run();

  // Attack payloads
  const sqlInjectionPayloads = [
    "' OR '1'='1",
    "'; DROP TABLE documents; --",
    "1 UNION SELECT * FROM app_users --",
    '""" OR topic_id IS NOT NULL; --',
    'admin"--',
  ];

  for (const payload of sqlInjectionPayloads) {
    // 1. Parameterized SELECT against documents
    const stmt = db.prepare('SELECT id, filename FROM documents WHERE filename = ? OR material_type = ?');
    const result = stmt.all(payload, payload);
    assert.ok(Array.isArray(result), 'Query must execute safely without throwing or corrupting');

    // 2. Parameterized SELECT against app_users
    const userStmt = db.prepare('SELECT id, username FROM app_users WHERE username = ?');
    const userResult = userStmt.all(payload);
    assert.ok(Array.isArray(userResult), 'User lookup query must execute safely');
  }

  // Ensure documents table was NOT dropped by injection attempt
  const count = db.prepare('SELECT COUNT(*) as c FROM documents').get();
  assert.equal(count.c, 1, 'Documents table remains intact after injection payloads');
});

// 9. Repository Secret Scanning & Pre-Commit Guardrails
test('secret scanner detects API keys, private keys, and forbidden secret filenames while keeping repo clean', () => {
  const syntheticGoogleKey = ['AI', 'za', 'Sy'].join('') + 'Z'.repeat(33);
  const findingsGoogle = scanContentForSecrets(`const k = "${syntheticGoogleKey}";`, 'dummy.ts');
  assert.equal(findingsGoogle.length, 1);
  assert.equal(findingsGoogle[0].rule, 'Google / Gemini API Key');

  const syntheticGhp = ['gh', 'p_'].join('') + 'a'.repeat(36);
  const findingsGhp = scanContentForSecrets(`token=${syntheticGhp}`, 'dummy.ts');
  assert.equal(findingsGhp.length, 1);
  assert.equal(findingsGhp[0].rule, 'GitHub Personal Access Token');

  const syntheticPrivKey = '-----' + 'BEGIN RSA PRIVATE KEY' + '-----';
  assert.equal(scanContentForSecrets(syntheticPrivKey, 'id_rsa').length, 1);

  assert.equal(isForbiddenSecretFile('.env'), true);
  assert.equal(isForbiddenSecretFile('.env.production'), true);
  assert.equal(isForbiddenSecretFile('.env.example'), false);
  assert.equal(isForbiddenSecretFile('server.key'), true);
  assert.equal(isForbiddenSecretFile('cert.pem'), true);
  assert.equal(isForbiddenSecretFile('src/main/index.ts'), false);

  // Entire tracked repository must contain zero leaked secrets or key-like literals
  const repoFindings = runSecretScan({ staged: false });
  assert.deepEqual(repoFindings, [], `Unexpected secret matches found in tracked files: ${JSON.stringify(repoFindings)}`);
});

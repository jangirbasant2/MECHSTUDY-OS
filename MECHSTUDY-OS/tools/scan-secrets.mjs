#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SECRET_PATTERNS = [
  {
    name: 'Google / Gemini API Key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    name: 'OpenAI / Anthropic API Key',
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{24,}\b/g,
  },
  {
    name: 'GitHub Personal Access Token',
    regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/g,
  },
  {
    name: 'GitHub Fine-Grained Token',
    regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  },
  {
    name: 'AWS Access Key ID',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    name: 'Slack Token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    name: 'Private Key Block',
    regex: new RegExp('-{5}BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE ' + 'KEY-{5}', 'g'),
  },
  {
    name: 'Google Service Account Private Key JSON Field',
    regex: new RegExp('"private_key"\\s*:\\s*"-{5}BEGIN PRIVATE ' + 'KEY-{5}', 'g'),
  },
];

const FORBIDDEN_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  'credentials.json',
  'service-account.json',
  'client_secret.json',
]);

const FORBIDDEN_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore']);

export function isForbiddenSecretFile(filePath) {
  const base = basename(filePath).toLowerCase();
  const ext = extname(base);
  if (base.startsWith('.env.') && base !== '.env.example') return true;
  if (FORBIDDEN_FILENAMES.has(base)) return true;
  if (FORBIDDEN_EXTENSIONS.has(ext)) return true;
  return false;
}

export function maskSecret(value) {
  if (!value || value.length < 10) return '[REDACTED]';
  return `${value.slice(0, 4)}****${value.slice(-2)}`;
}

export function scanContentForSecrets(content, filePath = '<memory>') {
  const findings = [];
  if (!content || typeof content !== 'string') return findings;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of SECRET_PATTERNS) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        findings.push({
          file: filePath,
          line: i + 1,
          rule: rule.name,
          masked: maskSecret(match[0]),
        });
      }
    }
  }
  return findings;
}

function gitRoot() {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
}

function listFiles(stagedOnly, root) {
  const args = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['ls-files'];
  const out = execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function readGitFile(stagedOnly, filePath, root) {
  if (stagedOnly) {
    // Read staged blob directly from git index so unstaged edits aren't bypassed
    return execFileSync('git', ['show', `:${filePath}`], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    });
  }
  return readFileSync(resolve(root, filePath), 'utf8');
}

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.woff', '.woff2', '.ttf',
  '.eot', '.pdf', '.exe', '.dll', '.node', '.zip', '.7z', '.db', '.sqlite',
]);

export function runSecretScan({ staged = false } = {}) {
  const root = gitRoot();
  const files = listFiles(staged, root);
  const findings = [];

  for (const filePath of files) {
    if (isForbiddenSecretFile(filePath)) {
      findings.push({
        file: filePath,
        line: 0,
        rule: 'Forbidden Secret / Environment File',
        masked: basename(filePath),
      });
      continue;
    }

    const ext = extname(filePath).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;

    try {
      const content = readGitFile(staged, filePath, root);
      findings.push(...scanContentForSecrets(content, filePath));
    } catch {
      // Skip deleted/unreadable submodules or binary blobs
    }
  }

  return findings;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isCli) {
  const staged = process.argv.includes('--staged');
  const findings = runSecretScan({ staged });
  if (findings.length > 0) {
    console.error('\n[SECURITY BLOCK] Potential secret or API key detected in repository:');
    for (const f of findings) {
      const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
      console.error(`  - ${loc} [${f.rule}] (${f.masked})`);
    }
    console.error('\nRemove the secret before committing/pushing. Never hardcode API keys or .env files.\n');
    process.exit(1);
  }
  console.log(`[security:scan-secrets] Clean (${staged ? 'staged files' : 'all tracked files'} scanned, 0 secrets found).`);
}

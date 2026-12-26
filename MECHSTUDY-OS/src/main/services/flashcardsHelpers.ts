import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

export const ALLOWED_FLASHCARD_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export interface ParsedDiagramAssetResult {
  ok: true;
  filename: string;
  extension: string;
}

export interface RejectedDiagramAssetResult {
  ok: false;
  status: 400 | 403;
  error: string;
}

/**
 * Strictly parse a `mechstudy://flashcard-diagram/<filename>` or
 * `mechstudy://pyq-figure/<filename>` protocol URL. Rejects traversal segments,
 * encoded dot sequences (`%2e`), backslashes, null bytes, and non-image extensions.
 */
export function parseSafeImageProtocolFilename(
  rawUrl: string,
  expectedHost: 'flashcard-diagram' | 'pyq-figure' = 'flashcard-diagram',
): ParsedDiagramAssetResult | RejectedDiagramAssetResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, status: 400, error: 'Missing asset URL' };
  }
  if (
    rawUrl.includes('\0') ||
    rawUrl.includes('\\') ||
    /%5c/i.test(rawUrl) ||
    /%2e/i.test(rawUrl) ||
    /(^|[\\/])\.\.([\\/]|$)/.test(rawUrl)
  ) {
    return { ok: false, status: 403, error: 'Forbidden path traversal or encoded slash' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Invalid URL' };
  }

  if (parsed.protocol !== 'mechstudy:' || parsed.hostname !== expectedHost) {
    return { ok: false, status: 400, error: 'Unexpected protocol host' };
  }

  const cleanPath = parsed.pathname.replace(/^\/+/, '');
  if (!cleanPath || cleanPath.includes('/') || cleanPath.includes('..')) {
    return { ok: false, status: 403, error: 'Must specify a single safe image filename' };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(cleanPath);
  } catch {
    return { ok: false, status: 400, error: 'Malformed percent encoding' };
  }

  if (
    !decoded ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('..') ||
    decoded.includes('\0') ||
    !/^[a-zA-Z0-9._-]+$/.test(decoded)
  ) {
    return { ok: false, status: 403, error: 'Invalid characters in diagram filename' };
  }

  const ext = extname(decoded).toLowerCase();
  if (!ALLOWED_FLASHCARD_IMAGE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      status: 403,
      error: `Disallowed image extension "${ext || '(none)'}"`,
    };
  }

  return { ok: true, filename: decoded, extension: ext };
}

/**
 * Resolve a diagram filename inside an authorized base directory and guarantee
 * via canonicalized paths (`realpathSync` when present, `resolve` otherwise) that
 * it cannot escape the folder boundary.
 */
export function resolveAssetWithinBaseDir(baseDir: string, filename: string): string {
  const rootResolved = resolve(baseDir);
  const candidate = resolve(rootResolved, filename);
  if (candidate !== rootResolved && !candidate.startsWith(rootResolved + sep)) {
    throw new Error('Security Exception: Resolved image path escapes base directory.');
  }
  if (existsSync(rootResolved) && existsSync(candidate)) {
    const realRoot = realpathSync(rootResolved);
    const realCandidate = realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + sep)) {
      throw new Error('Security Exception: Symlink escape blocked.');
    }
  }
  return candidate;
}

/**
 * Electron-free protocol request handler for `mechstudy://flashcard-diagram/<filename>`
 * and `mechstudy://pyq-figure/<filename>` so unit tests can exercise security directly.
 */
export async function serveSafeImageProtocolRequest(
  request: Request,
  baseDir: string,
  expectedHost: 'flashcard-diagram' | 'pyq-figure' = 'flashcard-diagram',
): Promise<Response> {
  const parsed = parseSafeImageProtocolFilename(request.url, expectedHost);
  if (!parsed.ok) {
    return new Response(parsed.error, { status: parsed.status });
  }

  let targetPath: string;
  try {
    targetPath = resolveAssetWithinBaseDir(baseDir, parsed.filename);
  } catch (err) {
    return new Response(err instanceof Error ? err.message : 'Forbidden path', { status: 403 });
  }

  if (!existsSync(targetPath)) {
    return new Response('Image asset not found', { status: 404 });
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(targetPath);
  } catch {
    return new Response('Cannot inspect image asset', { status: 500 });
  }
  if (!stat.isFile()) {
    return new Response('Forbidden: Target is not a file', { status: 403 });
  }

  const mime = IMAGE_MIME_TYPES[parsed.extension] || 'image/png';
  const nodeStream = createReadStream(targetPath);
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;

  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(stat.size),
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

/**
 * Decode a `data:image/(png|jpeg|webp);base64,...` data URL safely, enforcing
 * MIME whitelist and reasonable size bounds (max 10 MB).
 */
export function decodeSafeImageDataUrl(dataUrl: string): { buffer: Buffer; ext: string } {
  const trimmed = String(dataUrl || '').trim();
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    throw new Error('Only PNG, JPEG, or WebP base64 image data URLs are permitted.');
  }
  const kind = match[1].toLowerCase();
  const ext = kind === 'jpeg' ? '.jpg' : `.${kind}`;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length < 16 || buffer.length > 10 * 1024 * 1024) {
    throw new Error('Cropped image payload size is invalid.');
  }
  return { buffer, ext };
}

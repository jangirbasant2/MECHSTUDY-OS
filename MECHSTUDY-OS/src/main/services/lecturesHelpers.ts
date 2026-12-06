import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { Readable } from 'node:stream';

export const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v']);

export const VIDEO_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
};

export function assertValidVideoPath(rawPath: unknown, fieldName = 'video file path'): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Invalid ${fieldName}: must be a non-empty path string.`);
  }
  const clean = rawPath.trim();
  if (clean.includes('\0')) {
    throw new Error(`Security Exception: Null bytes are not permitted in ${fieldName}.`);
  }
  if (clean.startsWith('\\\\') || clean.startsWith('//') || /^[a-zA-Z]:[\\/]{2}/.test(clean)) {
    throw new Error(`Security Exception: Remote UNC paths are prohibited (${fieldName}).`);
  }

  const ext = extname(clean).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    throw new Error(
      `Security Exception: Unsupported video extension "${ext || '(none)'}". Allowed formats: ${Array.from(ALLOWED_VIDEO_EXTENSIONS).join(', ')}.`,
    );
  }
  return clean;
}

export function getVideoMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return VIDEO_MIME_TYPES[ext] ?? 'application/octet-stream';
}

export type VideoProtocolIdResult =
  | { ok: true; id: number }
  | { ok: false; status: 400 | 403; error: string };

export function parseVideoIdFromProtocolUrl(rawUrl: string): VideoProtocolIdResult {
  if (
    typeof rawUrl === 'string' &&
    (rawUrl.includes('..') || /%2e/i.test(rawUrl) || /%5c/i.test(rawUrl) || rawUrl.includes('\\'))
  ) {
    return { ok: false, status: 403, error: 'Security Exception: Path traversal detected in video request' };
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Malformed video URL' };
  }

  if (url.protocol !== 'mechstudy:' || url.hostname !== 'video') {
    return { ok: false, status: 400, error: 'Invalid video protocol target' };
  }

  const rawPath = url.pathname;
  if (
    rawPath.includes('..') ||
    /%2e/i.test(rawPath) ||
    /%2f/i.test(rawPath) ||
    /%5c/i.test(rawPath) ||
    rawPath.includes('\\')
  ) {
    return { ok: false, status: 403, error: 'Security Exception: Path traversal detected in video request' };
  }

  const trimmed = rawPath.replace(/^\/+/, '');
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, status: 400, error: 'Invalid lecture video ID' };
  }

  const id = Number(trimmed);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, status: 400, error: 'Invalid lecture video ID' };
  }

  return { ok: true, id };
}

export type ParsedRange =
  | { ok: true; start: number; end: number }
  | { ok: false; status: 416 };

export function parseHttpRangeHeader(rangeHeader: string | null | undefined, fileSize: number): ParsedRange | null {
  if (!rangeHeader || !rangeHeader.trim()) return null;
  if (fileSize <= 0) return { ok: false, status: 416 };

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { ok: false, status: 416 };

  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { ok: false, status: 416 };

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    const suffixLen = Number(endStr);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { ok: false, status: 416 };
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Number(endStr) : fileSize - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= fileSize ||
      end < start
    ) {
      return { ok: false, status: 416 };
    }
    end = Math.min(end, fileSize - 1);
  }

  return { ok: true, start, end };
}

export interface VideoLookupRecord {
  id: number;
  file_path: string;
}

export async function serveLectureVideoRequest(
  request: Request,
  lookupById: (id: number) => VideoLookupRecord | undefined,
): Promise<Response> {
  const parsedId = parseVideoIdFromProtocolUrl(request.url);
  if (!parsedId.ok) {
    return new Response(parsedId.error, { status: parsedId.status });
  }

  const row = lookupById(parsedId.id);
  if (!row || !row.file_path) {
    return new Response('Lecture video not found', { status: 404 });
  }

  let safePath: string;
  try {
    safePath = assertValidVideoPath(row.file_path, 'stored lecture video');
  } catch (err) {
    return new Response(err instanceof Error ? err.message : 'Forbidden video path', { status: 403 });
  }

  if (!existsSync(safePath)) {
    return new Response('Lecture video file is missing on disk', { status: 410 });
  }

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(safePath);
  } catch {
    return new Response('Cannot read lecture video metadata', { status: 500 });
  }

  if (!stat.isFile()) {
    return new Response('Forbidden: Target is not a regular file', { status: 403 });
  }

  const fileSize = stat.size;
  const mimeType = getVideoMimeType(safePath);
  const rangeHeader = request.headers.get('range');
  const parsedRange = parseHttpRangeHeader(rangeHeader, fileSize);

  if (parsedRange && !parsedRange.ok) {
    return new Response('Requested range not satisfiable', {
      status: 416,
      headers: {
        'Content-Range': `bytes */${fileSize}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }

  if (parsedRange && parsedRange.ok) {
    const { start, end } = parsedRange;
    const chunkSize = end - start + 1;
    const nodeStream = createReadStream(safePath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;

    return new Response(webStream, {
      status: 206,
      headers: {
        'Content-Type': mimeType,
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(chunkSize),
        'Cache-Control': 'no-store',
      },
    });
  }

  const nodeStream = createReadStream(safePath);
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream;

  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(fileSize),
      'Cache-Control': 'no-store',
    },
  });
}

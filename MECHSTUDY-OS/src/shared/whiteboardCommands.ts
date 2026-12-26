import type {
  WhiteboardBoardBlock,
  WhiteboardCheckpoint,
  WhiteboardLessonPayload,
  WhiteboardStep,
} from './types';

export const WB_WIDTH = 1280;
export const WB_HEIGHT = 720;

export interface WhiteboardGridQuadrant {
  heading: string;
  points: string[];
  color?: string;
}

export type WhiteboardPencilCommand =
  | { op: 'move_to'; x: number; y: number }
  | { op: 'draw_line'; x1: number; y1: number; x2: number; y2: number; color?: string; strokeWidth?: number }
  | { op: 'draw_arrow'; x1: number; y1: number; x2: number; y2: number; label?: string; color?: string; strokeWidth?: number }
  | { op: 'draw_rect'; x: number; y: number; w: number; h: number; color?: string; fill?: string; strokeWidth?: number }
  | { op: 'draw_circle'; cx: number; cy: number; r: number; color?: string; fill?: string; strokeWidth?: number }
  | { op: 'draw_arc'; cx: number; cy: number; r: number; startAngle: number; endAngle: number; color?: string; strokeWidth?: number }
  | { op: 'draw_path'; points: Array<[number, number]>; smooth?: boolean; color?: string; strokeWidth?: number; fill?: string }
  | { op: 'write_text'; x: number; y: number; text: string; size?: number; color?: string }
  | { op: 'write_equation'; x: number; y: number; latex: string; size?: number; color?: string }
  | { op: 'highlight'; x: number; y: number; w: number; h: number; style: 'underline' | 'circle' | 'box'; color?: string }
  | { op: 'erase_region'; x: number; y: number; w: number; h: number }
  | { op: 'circle_and_link'; x1: number; y1: number; r1: number; x2: number; y2: number; color?: string; strokeWidth?: number }
  | { op: 'comparison_grid_2x2'; x?: number; y?: number; w?: number; h?: number; title?: string; quadrants: WhiteboardGridQuadrant[]; color?: string }
  | { op: 'pause_for_student'; seconds: number; promptText: string }
  | { op: 'new_page'; title: string };

export interface WhiteboardBeat {
  id: number;
  spoken_line: string;
  pencil_actions: WhiteboardPencilCommand[];
}

export interface WhiteboardPencilSegment {
  id: number;
  title: string;
  sheetRole?: 'intuition' | 'derivation' | 'formula_toolkit' | 'solved_pyq' | 'practice_pyq';
  pyqVerified?: boolean;
  pyqSourceBadge?: string;
  narration: string;
  commands: WhiteboardPencilCommand[];
  beats?: WhiteboardBeat[];
  checkpoint?: WhiteboardCheckpoint | null;
}

const VALID_OPS = new Set([
  'move_to',
  'draw_line',
  'draw_arrow',
  'draw_rect',
  'draw_circle',
  'draw_arc',
  'draw_path',
  'write_text',
  'write_equation',
  'highlight',
  'erase_region',
  'circle_and_link',
  'comparison_grid_2x2',
  'pause_for_student',
  'new_page',
]);

const FORBIDDEN_OP_NAMES = new Set([
  'image',
  'draw_image',
  'img',
  'embed',
  'embed_pdf',
  'pdf_crop',
  'paste_image',
  'screenshot',
  'html',
  'script',
  'foreignobject',
]);

const COLOR_ALIASES: Record<string, string> = {
  ink: '#38BDF8',
  primary: '#38BDF8',
  cyan: '#38BDF8',
  blue: '#60A5FA',
  amber: '#FBBF24',
  yellow: '#FACC15',
  orange: '#FB923C',
  emerald: '#34D399',
  green: '#34D399',
  red: '#FB7185',
  coral: '#FB7185',
  rose: '#FB7185',
  violet: '#A78BFA',
  purple: '#A78BFA',
  white: '#F8FAFC',
  black: '#0F172A',
  slate: '#94A3B8',
  muted: '#94A3B8',
};

function clampCoord(val: unknown, max: number, min = 0): number | null {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

function clampStroke(val: unknown, def = 2.6): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.max(1, Math.min(12, n));
}

export function containsForbiddenImageEmbed(input: unknown): boolean {
  if (input == null) return false;
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (!text) return false;
  return (
    /data:image\//i.test(text) ||
    /mechstudy:\/\//i.test(text) ||
    /https?:\/\//i.test(text) ||
    /file:\/\//i.test(text) ||
    /<script/i.test(text) ||
    /<foreignObject/i.test(text) ||
    /<img\b/i.test(text) ||
    /\bon[a-z]+\s*=/i.test(text) ||
    /\.(?:pdf|png|jpg|jpeg|webp|gif|svg)\b/i.test(text)
  );
}

export function sanitizePencilText(raw: unknown, maxLen = 280): string {
  const s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!s) return '';
  if (containsForbiddenImageEmbed(s)) return '';
  return s.slice(0, maxLen);
}

export function cleanSpokenLineForVoice(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\$\$?([^$]+)\$\$?/g, '$1')
    .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, '$1 divided by $2')
    .replace(/\\sigma/gi, 'sigma')
    .replace(/\\tau/gi, 'tau')
    .replace(/\\theta/gi, 'theta')
    .replace(/\\Delta/g, 'delta')
    .replace(/\\pi/gi, 'pi')
    .replace(/\\/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizePencilColor(color?: unknown, fallback = '#38BDF8'): string {
  const raw = String(color || '').trim();
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (COLOR_ALIASES[lower]) return COLOR_ALIASES[lower];
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?([0-9a-f]{2})?$/i.test(raw)) return raw;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.test(raw)) {
    return raw;
  }
  return fallback;
}

/**
 * Pure deterministic word-wrapper for virtual 1280x720 coordinates (used by canvas, PDF, and overflow checks).
 */
export function wrapBoardTextLines(text: string, x: number, fontSize: number, maxBoardX = 1230): string[] {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const availablePx = Math.max(180, maxBoardX - x);
  const avgCharPx = Math.max(7.2, fontSize * 0.56);
  const maxCharsPerLine = Math.max(18, Math.floor(availablePx / avgCharPx));

  const words = clean.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!word) continue;
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxCharsPerLine || !current) {
      current = next;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function validateAndNormalizePencilCommand(raw: unknown): WhiteboardPencilCommand | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const op = String(c.op || c.type || '').trim().toLowerCase();
  if (!op || FORBIDDEN_OP_NAMES.has(op) || !VALID_OPS.has(op)) {
    return null;
  }
  if (c.src || c.href || c.image || c.imageUrl || c.pdfPage || c.documentId) {
    return null;
  }

  switch (op) {
    case 'move_to': {
      const x = clampCoord(c.x, WB_WIDTH);
      const y = clampCoord(c.y, WB_HEIGHT);
      if (x === null || y === null) return null;
      return { op: 'move_to', x, y };
    }
    case 'draw_line': {
      const x1 = clampCoord(c.x1, WB_WIDTH);
      const y1 = clampCoord(c.y1, WB_HEIGHT);
      const x2 = clampCoord(c.x2, WB_WIDTH);
      const y2 = clampCoord(c.y2, WB_HEIGHT);
      if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
      return {
        op: 'draw_line',
        x1,
        y1,
        x2,
        y2,
        color: sanitizePencilColor(c.color, '#38BDF8'),
        strokeWidth: clampStroke(c.strokeWidth),
      };
    }
    case 'draw_arrow': {
      const x1 = clampCoord(c.x1, WB_WIDTH);
      const y1 = clampCoord(c.y1, WB_HEIGHT);
      const x2 = clampCoord(c.x2, WB_WIDTH);
      const y2 = clampCoord(c.y2, WB_HEIGHT);
      if (x1 === null || y1 === null || x2 === null || y2 === null) return null;
      const label = sanitizePencilText(c.label, 80);
      return {
        op: 'draw_arrow',
        x1,
        y1,
        x2,
        y2,
        ...(label ? { label } : {}),
        color: sanitizePencilColor(c.color, '#FBBF24'),
        strokeWidth: clampStroke(c.strokeWidth, 2.8),
      };
    }
    case 'draw_rect': {
      const x = clampCoord(c.x, WB_WIDTH - 2);
      const y = clampCoord(c.y, WB_HEIGHT - 2);
      const w = clampCoord(c.w, WB_WIDTH, 2);
      const h = clampCoord(c.h, WB_HEIGHT, 2);
      if (x === null || y === null || w === null || h === null) return null;
      return {
        op: 'draw_rect',
        x,
        y,
        w: Math.min(w, WB_WIDTH - x),
        h: Math.min(h, WB_HEIGHT - y),
        color: sanitizePencilColor(c.color, '#38BDF8'),
        ...(c.fill ? { fill: sanitizePencilColor(c.fill, 'rgba(56,189,248,0.1)') } : {}),
        strokeWidth: clampStroke(c.strokeWidth),
      };
    }
    case 'draw_circle': {
      const cx = clampCoord(c.cx, WB_WIDTH);
      const cy = clampCoord(c.cy, WB_HEIGHT);
      const r = clampCoord(c.r, 340, 2);
      if (cx === null || cy === null || r === null) return null;
      return {
        op: 'draw_circle',
        cx,
        cy,
        r,
        color: sanitizePencilColor(c.color, '#38BDF8'),
        ...(c.fill ? { fill: sanitizePencilColor(c.fill, 'rgba(56,189,248,0.1)') } : {}),
        strokeWidth: clampStroke(c.strokeWidth),
      };
    }
    case 'draw_arc': {
      const cx = clampCoord(c.cx, WB_WIDTH);
      const cy = clampCoord(c.cy, WB_HEIGHT);
      const r = clampCoord(c.r, 340, 2);
      const startAngle = Number(c.startAngle);
      const endAngle = Number(c.endAngle);
      if (cx === null || cy === null || r === null || !Number.isFinite(startAngle) || !Number.isFinite(endAngle)) {
        return null;
      }
      return {
        op: 'draw_arc',
        cx,
        cy,
        r,
        startAngle: Math.max(-720, Math.min(720, startAngle)),
        endAngle: Math.max(-720, Math.min(720, endAngle)),
        color: sanitizePencilColor(c.color, '#FBBF24'),
        strokeWidth: clampStroke(c.strokeWidth),
      };
    }
    case 'draw_path': {
      if (!Array.isArray(c.points) || c.points.length < 2) return null;
      const pts: Array<[number, number]> = [];
      for (const pair of c.points.slice(0, 80)) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const px = clampCoord(pair[0], WB_WIDTH);
        const py = clampCoord(pair[1], WB_HEIGHT);
        if (px !== null && py !== null) pts.push([px, py]);
      }
      if (pts.length < 2) return null;
      return {
        op: 'draw_path',
        points: pts,
        smooth: c.smooth !== false,
        color: sanitizePencilColor(c.color, '#34D399'),
        strokeWidth: clampStroke(c.strokeWidth, 2.8),
        ...(c.fill ? { fill: sanitizePencilColor(c.fill, 'rgba(52,211,153,0.1)') } : {}),
      };
    }
    case 'write_text': {
      const x = clampCoord(c.x, WB_WIDTH - 140);
      const y = clampCoord(c.y, WB_HEIGHT - 24, 24);
      const text = sanitizePencilText(c.text, 320);
      if (x === null || y === null || !text) return null;
      const size = Math.max(13, Math.min(36, Number(c.size) || 19));
      return {
        op: 'write_text',
        x,
        y,
        text,
        size,
        color: sanitizePencilColor(c.color, '#F8FAFC'),
      };
    }
    case 'write_equation': {
      const x = clampCoord(c.x, WB_WIDTH - 180);
      const y = clampCoord(c.y, WB_HEIGHT - 44, 24);
      const rawLatex = String(c.latex ?? c.equation ?? c.formula ?? c.expression ?? '').trim();
      if (x === null || y === null || !rawLatex || containsForbiddenImageEmbed(rawLatex)) return null;
      const cleanLatex = rawLatex.replace(/^\$\$|\$\$$/g, '').trim().slice(0, 320);
      if (!cleanLatex) return null;
      const size = Math.max(15, Math.min(32, Number(c.size) || 21));
      return {
        op: 'write_equation',
        x,
        y,
        latex: cleanLatex,
        size,
        color: sanitizePencilColor(c.color, '#38BDF8'),
      };
    }
    case 'highlight': {
      const x = clampCoord(c.x, WB_WIDTH - 16);
      const y = clampCoord(c.y, WB_HEIGHT - 16);
      const w = clampCoord(c.w, WB_WIDTH, 10);
      const h = clampCoord(c.h, WB_HEIGHT, 6);
      if (x === null || y === null || w === null || h === null) return null;
      const styleRaw = String(c.style || 'box').toLowerCase();
      const style: 'underline' | 'circle' | 'box' =
        styleRaw === 'underline' ? 'underline' : styleRaw === 'circle' ? 'circle' : 'box';
      return {
        op: 'highlight',
        x,
        y,
        w: Math.min(w, WB_WIDTH - x),
        h: Math.min(h, WB_HEIGHT - y),
        style,
        color: sanitizePencilColor(c.color, '#FBBF24'),
      };
    }
    case 'erase_region': {
      const x = clampCoord(c.x, WB_WIDTH - 12);
      const y = clampCoord(c.y, WB_HEIGHT - 12);
      const w = clampCoord(c.w, WB_WIDTH, 12);
      const h = clampCoord(c.h, WB_HEIGHT, 12);
      if (x === null || y === null || w === null || h === null) return null;
      return {
        op: 'erase_region',
        x,
        y,
        w: Math.min(w, WB_WIDTH - x),
        h: Math.min(h, WB_HEIGHT - y),
      };
    }
    case 'circle_and_link': {
      const x1 = clampCoord(c.x1, WB_WIDTH);
      const y1 = clampCoord(c.y1, WB_HEIGHT);
      const r1 = clampCoord(c.r1 ?? 34, 140, 12);
      const x2 = clampCoord(c.x2, WB_WIDTH);
      const y2 = clampCoord(c.y2, WB_HEIGHT);
      if (x1 === null || y1 === null || r1 === null || x2 === null || y2 === null) return null;
      return {
        op: 'circle_and_link',
        x1,
        y1,
        r1,
        x2,
        y2,
        color: sanitizePencilColor(c.color, '#FBBF24'),
        strokeWidth: clampStroke(c.strokeWidth, 2.8),
      };
    }
    case 'comparison_grid_2x2': {
      if (!Array.isArray(c.quadrants) || c.quadrants.length < 2) return null;
      if (containsForbiddenImageEmbed(c.quadrants) || containsForbiddenImageEmbed(c.title)) return null;
      const defaultCols = ['#38BDF8', '#34D399', '#FBBF24', '#FB7185'];
      const cleanedQuads: WhiteboardGridQuadrant[] = [];
      for (let qi = 0; qi < 4; qi++) {
        const q = c.quadrants[qi];
        if (q && typeof q === 'object' && !containsForbiddenImageEmbed(q)) {
          const qr = q as Record<string, unknown>;
          const heading = sanitizePencilText(qr.heading || qr.title || `Case ${qi + 1}`, 64) || `Case ${qi + 1}`;
          const ptsRaw = Array.isArray(qr.points) ? qr.points : [];
          const points = ptsRaw
            .slice(0, 4)
            .map((p: unknown) => sanitizePencilText(p, 110))
            .filter(Boolean);
          cleanedQuads.push({
            heading,
            points: points.length > 0 ? points : ['Compare governing behavior and units'],
            color: sanitizePencilColor(qr.color, defaultCols[qi]),
          });
        } else {
          cleanedQuads.push({
            heading: `Case ${qi + 1}`,
            points: ['Review summary boundary conditions'],
            color: defaultCols[qi],
          });
        }
      }
      const x = clampCoord(c.x ?? 64, 280, 32) ?? 64;
      const y = clampCoord(c.y ?? 120, 220, 92) ?? 120;
      const w = clampCoord(c.w ?? 1152, WB_WIDTH - x - 20, 680) ?? 1152;
      const h = clampCoord(c.h ?? 535, WB_HEIGHT - y - 20, 320) ?? 535;
      const title = c.title ? sanitizePencilText(c.title, 80) : undefined;
      return {
        op: 'comparison_grid_2x2',
        x,
        y,
        w: Math.min(w, WB_WIDTH - x - 20),
        h: Math.min(h, WB_HEIGHT - y - 20),
        ...(title ? { title } : {}),
        quadrants: cleanedQuads,
        color: sanitizePencilColor(c.color, '#38BDF8'),
      };
    }
    case 'pause_for_student': {
      const secsRaw = Number(c.seconds ?? 6);
      const seconds = Number.isFinite(secsRaw) ? Math.max(3, Math.min(20, Math.round(secsRaw))) : 6;
      const promptText =
        sanitizePencilText(c.promptText || c.prompt || 'Try setting up this step yourself before we solve it!', 180) ||
        'Try setting up this step yourself before we solve it!';
      return {
        op: 'pause_for_student',
        seconds,
        promptText,
      };
    }
    case 'new_page': {
      const title = sanitizePencilText(c.title, 100) || 'Next Board Sheet';
      return { op: 'new_page', title };
    }
    default:
      return null;
  }
}

export function sanitizePencilCommands(rawCommands: unknown): WhiteboardPencilCommand[] {
  if (!Array.isArray(rawCommands)) return [];
  const out: WhiteboardPencilCommand[] = [];
  for (const item of rawCommands.slice(0, 140)) {
    const valid = validateAndNormalizePencilCommand(item);
    if (valid) out.push(valid);
  }
  return out;
}

/**
 * Partition legacy flat commands into beat-aligned groups ONLY when migrating old saved
 * rows that lacked `beats[]`. Never injects fake generic graphs.
 */
function partitionCommandsIntoBeats(commands: WhiteboardPencilCommand[], fallbackNarration: string): WhiteboardBeat[] {
  const active = commands.filter(c => c.op !== 'new_page');
  if (active.length === 0) return [];

  const beats: WhiteboardBeat[] = [];
  let batch: WhiteboardPencilCommand[] = [];
  const sentences = cleanSpokenLineForVoice(fallbackNarration)
    .split(/(?<=[.!?])\s+/)
    .map(s => s.trim())
    .filter(Boolean);

  for (const cmd of active) {
    batch.push(cmd);
    if (batch.length >= 2 || cmd.op === 'write_equation' || cmd.op === 'write_text') {
      const spoken =
        sentences[beats.length] ||
        (cmd.op === 'write_text'
          ? cleanSpokenLineForVoice(cmd.text)
          : cmd.op === 'draw_arrow' && cmd.label
            ? `Notice ${cmd.label} acting on the system.`
            : cleanSpokenLineForVoice(fallbackNarration) || 'Observe this step carefully on the board.');
      beats.push({
        id: beats.length + 1,
        spoken_line: spoken,
        pencil_actions: batch,
      });
      batch = [];
    }
  }
  if (batch.length > 0) {
    beats.push({
      id: beats.length + 1,
      spoken_line: sentences[beats.length] || cleanSpokenLineForVoice(fallbackNarration) || 'Review the completed sketch.',
      pencil_actions: batch,
    });
  }
  return beats;
}

export function splitOverflowingBeatsIntoSheets(
  seg: WhiteboardPencilSegment,
): WhiteboardPencilSegment[] {
  const beats = seg.beats || [];
  if (beats.length <= 1) return [seg];

  const maxYBottom = 670;
  let overflowAt = -1;
  let textEqCount = 0;

  for (let bi = 0; bi < beats.length; bi++) {
    for (const cmd of beats[bi].pencil_actions) {
      if (cmd.op === 'write_text' || cmd.op === 'write_equation') {
        textEqCount++;
        const estLines = cmd.op === 'write_text' ? wrapBoardTextLines(cmd.text, cmd.x, cmd.size || 19).length : 2;
        const bottom = cmd.y + estLines * ((cmd.size || 19) * 1.35);
        if ((bottom > maxYBottom || textEqCount > 11) && bi > 0) {
          overflowAt = bi;
          break;
        }
      }
    }
    if (overflowAt > 0) break;
  }

  if (overflowAt <= 0) return [seg];

  const firstBeats = beats.slice(0, overflowAt);
  const restBeats = beats.slice(overflowAt).map((b, idx) => {
    const shifted = b.pencil_actions.map(c => {
      if (c.op === 'write_text' || c.op === 'write_equation') {
        return { ...c, y: Math.max(120, Math.min(620, c.y - 260)) };
      }
      return c;
    });
    return { ...b, id: idx + 1, pencil_actions: shifted };
  });

  const s1: WhiteboardPencilSegment = {
    ...seg,
    beats: firstBeats,
    narration: firstBeats.map(b => b.spoken_line).join(' '),
    commands: [
      { op: 'new_page', title: seg.title },
      ...firstBeats.flatMap(b => b.pencil_actions),
    ],
    checkpoint: null,
  };

  const s2: WhiteboardPencilSegment = {
    id: seg.id + 1,
    title: `${seg.title} (cont.)`,
    sheetRole: seg.sheetRole,
    pyqVerified: seg.pyqVerified,
    pyqSourceBadge: seg.pyqSourceBadge,
    beats: restBeats,
    narration: restBeats.map(b => b.spoken_line).join(' '),
    commands: [
      { op: 'new_page', title: `${seg.title} (cont.)` },
      ...restBeats.flatMap(b => b.pencil_actions),
    ],
    checkpoint: seg.checkpoint ?? null,
  };

  return [s1, s2];
}

function buildTextOnlyLegacyBeats(blocks: WhiteboardBoardBlock[], narration: string): WhiteboardBeat[] {
  const sentences = cleanSpokenLineForVoice(narration).split(/(?<=[.!?])\s+/).filter(Boolean);
  let y = 135;
  const beats: WhiteboardBeat[] = [];
  blocks.slice(0, 8).forEach((blk, idx) => {
    if (y > 635) return;
    if (blk.kind === 'katex') {
      beats.push({
        id: idx + 1,
        spoken_line: sentences[idx] || cleanSpokenLineForVoice(blk.label || blk.content),
        pencil_actions: [{ op: 'write_equation', x: 90, y, latex: blk.content, size: 22, color: '#38BDF8' }],
      });
      y += 78;
    } else {
      const txt = sanitizePencilText(`${blk.label ? `${blk.label}: ` : ''}${blk.content}`, 220);
      if (txt) {
        beats.push({
          id: idx + 1,
          spoken_line: sentences[idx] || cleanSpokenLineForVoice(txt),
          pencil_actions: [
            {
              op: 'write_text',
              x: 90,
              y,
              text: txt,
              size: blk.kind === 'heading' ? 22 : 18,
              color: blk.kind === 'example_step' ? '#34D399' : '#F8FAFC',
            },
          ],
        });
        y += wrapBoardTextLines(txt, 90, blk.kind === 'heading' ? 22 : 18).length * 28 + 16;
      }
    }
  });
  return beats;
}

function extractObjectOrArrayList(candidate: unknown): any[] {
  if (Array.isArray(candidate)) return candidate;
  if (candidate && typeof candidate === 'object') {
    const vals = Object.values(candidate).filter(v => Boolean(v) && typeof v === 'object' && !Array.isArray(v));
    if (vals.length > 0) return vals;
  }
  return [];
}

/**
 * Validate and normalize an OpenRouter beat-synced Whiteboard payload into strict
 * 1-to-1 `beats[]`, flattened `commands[]`, and overflow-protected sheets.
 * Zero generic "Response vs State / Axis" placeholder graphs are ever created.
 */
export function validateAndNormalizePencilLesson(
  raw: any,
  ctx: {
    subjectName: string;
    unitNumber?: number | null;
    topicTitle: string;
    sourceDoc?: { documentId: number; filename: string; pages: number[] } | null;
    defaultClosingPyq?: { question: string; sourceHint?: string; marks?: number; solution: string } | null;
    unitPlan?: { totalModules: number; loadedModules: number; topicTitles: string[]; completeUnitMode?: boolean };
  },
): WhiteboardLessonPayload {
  const unwrap =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw.lesson || raw.whiteboard || raw.data || raw
      : raw;
  let rawSegments: any[] = Array.isArray(unwrap)
    ? unwrap
    : Array.isArray(unwrap?.sheets)
      ? unwrap.sheets
      : Array.isArray(unwrap?.segments)
        ? unwrap.segments
        : Array.isArray(unwrap?.steps)
          ? unwrap.steps
          : Array.isArray(unwrap?.slides)
            ? unwrap.slides
            : Array.isArray(unwrap?.pages)
              ? unwrap.pages
              : Array.isArray(unwrap?.beats)
                ? [unwrap]
                : [];

  // Handle object-keyed sheet/segment maps: { sheets: { sheet1: {...} } } OR { sheet1: {...}, sheet2: {...} }
  if (rawSegments.length === 0 && unwrap && typeof unwrap === 'object' && !Array.isArray(unwrap)) {
    const nestedContainer = unwrap.sheets || unwrap.segments || unwrap.steps || unwrap.slides || unwrap.pages || unwrap;
    const objValues = extractObjectOrArrayList(nestedContainer);
    const sheetLikeValues = objValues.filter(
      v =>
        Array.isArray(v.beats) ||
        (v.beats && typeof v.beats === 'object') ||
        Array.isArray(v.timeline) ||
        Array.isArray(v.steps) ||
        Array.isArray(v.scenes) ||
        Array.isArray(v.frames) ||
        Array.isArray(v.commands) ||
        Array.isArray(v.actions) ||
        Array.isArray(v.pencil_actions) ||
        Array.isArray(v.pencilActions) ||
        Array.isArray(v.boardBlocks),
    );
    if (sheetLikeValues.length > 0) {
      rawSegments = sheetLikeValues;
    } else {
      const beatLikeValues = objValues.filter(
        v =>
          typeof v.spoken_line === 'string' ||
          typeof v.spokenLine === 'string' ||
          typeof v.narration === 'string' ||
          typeof v.speech === 'string' ||
          Array.isArray(v.pencil_actions) ||
          Array.isArray(v.pencilActions),
      );
      if (beatLikeValues.length > 0) {
        rawSegments = [{ title: unwrap?.title || ctx.topicTitle, beats: beatLikeValues }];
      }
    }
  }

  const preliminary: WhiteboardPencilSegment[] = [];

  rawSegments.slice(0, 30).forEach((seg, idx) => {
    const title = sanitizePencilText(seg?.title || `Sheet ${idx + 1}`, 96) || `Sheet ${idx + 1}`;
    const sheetRole =
      seg?.sheetRole === 'intuition' ||
      seg?.sheetRole === 'derivation' ||
      seg?.sheetRole === 'formula_toolkit' ||
      seg?.sheetRole === 'solved_pyq' ||
      seg?.sheetRole === 'practice_pyq'
        ? seg.sheetRole
        : undefined;

    let checkpoint: WhiteboardCheckpoint | null = null;
    if (seg?.checkpoint?.question && seg?.checkpoint?.answer) {
      checkpoint = {
        question: sanitizePencilText(seg.checkpoint.question, 220),
        options: Array.isArray(seg.checkpoint.options)
          ? seg.checkpoint.options.map((o: unknown) => sanitizePencilText(o, 100)).filter(Boolean)
          : undefined,
        answer: sanitizePencilText(seg.checkpoint.answer, 120),
        explanation: sanitizePencilText(seg.checkpoint.explanation, 280),
      };
    }

    let beats: WhiteboardBeat[] = [];
    const rawBeatsCandidate =
      seg?.beats ?? seg?.timeline ?? seg?.steps ?? seg?.scenes ?? seg?.frames ?? seg?.content;
    const rawBeats = extractObjectOrArrayList(rawBeatsCandidate);
    if (rawBeats.length > 0) {
      beats = rawBeats
        .slice(0, 14)
        .map((b: any, bIdx: number): WhiteboardBeat | null => {
          const rawActionList =
            b?.pencil_actions ||
            b?.pencilActions ||
            b?.actions ||
            b?.commands ||
            b?.strokes ||
            b?.ops ||
            b?.elements ||
            (b?.command && typeof b.command === 'object' ? [b.command] : null) ||
            (b?.action && typeof b.action === 'object' ? [b.action] : null);
          const actions = sanitizePencilCommands(rawActionList).filter(c => c.op !== 'new_page');
          const spoken = cleanSpokenLineForVoice(
            b?.spoken_line ||
              b?.spokenLine ||
              b?.narration ||
              b?.voice ||
              b?.text ||
              b?.speech ||
              b?.spokenText ||
              b?.explanation ||
              '',
          );
          if (actions.length === 0 && !spoken) return null;
          const ensuredActions: WhiteboardPencilCommand[] =
            actions.length > 0
              ? actions
              : [{ op: 'write_text', x: 76, y: Math.min(620, 140 + bIdx * 54), text: spoken.slice(0, 140), size: 19, color: '#F8FAFC' }];
          return {
            id: Number(b?.id) || bIdx + 1,
            spoken_line: spoken || cleanSpokenLineForVoice(title),
            pencil_actions: ensuredActions,
          };
        })
        .filter((b: WhiteboardBeat | null): b is WhiteboardBeat => Boolean(b));
    }

    if (beats.length === 0) {
      const flatCmds = sanitizePencilCommands(
        seg?.commands || seg?.pencil_actions || seg?.pencilActions || seg?.actions || seg?.steps,
      );
      if (flatCmds.length > 0) {
        beats = partitionCommandsIntoBeats(flatCmds, String(seg?.narration || title));
      } else if (Array.isArray(seg?.boardBlocks) && seg.boardBlocks.length > 0) {
        beats = buildTextOnlyLegacyBeats(seg.boardBlocks, String(seg?.narration || title));
      }
    }

    if (beats.length === 0) return;

    // Ensure sheet title header appears cleanly at top of the first beat if no title text exists near y < 95
    const hasTopTitle = beats.some(b => b.pencil_actions.some(a => a.op === 'write_text' && a.y < 105));
    if (!hasTopTitle) {
      beats[0] = {
        ...beats[0],
        pencil_actions: [
          { op: 'write_text', x: 56, y: 62, text: title, size: 24, color: '#38BDF8' },
          { op: 'highlight', x: 56, y: 72, w: Math.min(580, Math.max(200, title.length * 13)), h: 4, style: 'underline', color: '#FBBF24' },
          ...beats[0].pencil_actions,
        ],
      };
    }

    const narration = beats.map(b => b.spoken_line).join(' ').trim();
    const commands: WhiteboardPencilCommand[] = [
      { op: 'new_page', title },
      ...beats.flatMap(b => b.pencil_actions),
    ];

    const normalizedSeg: WhiteboardPencilSegment = {
      id: Number(seg?.id) || preliminary.length + 1,
      title,
      sheetRole,
      pyqVerified: Boolean(seg?.pyqVerified),
      pyqSourceBadge: seg?.pyqSourceBadge ? sanitizePencilText(seg.pyqSourceBadge, 80) : undefined,
      narration,
      commands,
      beats,
      checkpoint,
    };

    for (const splitSeg of splitOverflowingBeatsIntoSheets(normalizedSeg)) {
      preliminary.push({ ...splitSeg, id: preliminary.length + 1 });
    }
  });

  const steps: WhiteboardStep[] = preliminary.map(seg => ({
    id: seg.id,
    title: seg.title,
    narration: seg.narration,
    boardBlocks: seg.commands
      .filter(c => c.op === 'write_text' || c.op === 'write_equation')
      .map(c => (c.op === 'write_equation' ? { kind: 'katex' as const, content: c.latex } : { kind: 'note' as const, content: c.text })),
    svgDiagram: null,
    checkpoint: seg.checkpoint ?? null,
  }));

  const rawClosing = raw?.closingPyq;
  const closingPyq =
    rawClosing?.question && rawClosing?.solution && !containsForbiddenImageEmbed(rawClosing)
      ? {
          question: String(rawClosing.question).trim(),
          sourceHint: rawClosing.sourceHint ? sanitizePencilText(rawClosing.sourceHint, 80) : undefined,
          marks: rawClosing.marks ? Number(rawClosing.marks) : undefined,
          solution: String(rawClosing.solution).trim(),
        }
      : ctx.defaultClosingPyq ?? null;

  return {
    title: sanitizePencilText(raw?.title || `${ctx.topicTitle} — Interactive GATE/RTU Board`, 120),
    subjectName: sanitizePencilText(raw?.subjectName || ctx.subjectName || 'Mechanical Engineering', 90),
    unitNumber: raw?.unitNumber ?? ctx.unitNumber ?? null,
    topicTitle: sanitizePencilText(raw?.topicTitle || ctx.topicTitle, 110),
    sourceDoc: ctx.sourceDoc ?? null,
    steps,
    segments: preliminary,
    closingPyq,
    unitPlan: ctx.unitPlan,
  };
}

import React from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {
  WB_HEIGHT,
  WB_WIDTH,
  wrapBoardTextLines,
  type WhiteboardBeat,
  type WhiteboardPencilCommand,
  type WhiteboardPencilSegment,
} from '../../../shared/whiteboardCommands';

export interface BoardSheet {
  sheetIndex: number;
  segmentIdx: number;
  title: string;
  sheetRole?: WhiteboardPencilSegment['sheetRole'];
  pyqVerified?: boolean;
  pyqSourceBadge?: string;
  commands: WhiteboardPencilCommand[];
  beats: WhiteboardBeat[];
}

export function buildBoardSheets(segments: WhiteboardPencilSegment[]): BoardSheet[] {
  const sheets: BoardSheet[] = [];

  segments.forEach((seg, segIdx) => {
    const segBeats: WhiteboardBeat[] =
      Array.isArray(seg.beats) && seg.beats.length > 0
        ? seg.beats.map((b, idx) => ({
            id: b.id || idx + 1,
            spoken_line: b.spoken_line,
            pencil_actions: b.pencil_actions.filter(c => c.op !== 'new_page'),
          }))
        : [
            {
              id: 1,
              spoken_line: seg.narration,
              pencil_actions: seg.commands.filter(c => c.op !== 'new_page'),
            },
          ];

    const nonEmptyBeats = segBeats.filter(b => b.pencil_actions.length > 0 || b.spoken_line.trim().length > 0);
    const flatCommands = nonEmptyBeats.flatMap(b => b.pencil_actions);

    sheets.push({
      sheetIndex: sheets.length,
      segmentIdx: segIdx,
      title: seg.title || `Board Sheet ${sheets.length + 1}`,
      sheetRole: seg.sheetRole,
      pyqVerified: seg.pyqVerified,
      pyqSourceBadge: seg.pyqSourceBadge,
      commands: flatCommands,
      beats: nonEmptyBeats,
    });
  });

  if (sheets.length === 0) {
    sheets.push({
      sheetIndex: 0,
      segmentIdx: 0,
      title: 'Board Sheet 1',
      commands: [],
      beats: [],
    });
  }
  return sheets;
}

function adaptInkColor(color: string | undefined, lightSurface: boolean): string {
  const raw = String(color || '#38bdf8').trim();
  const lower = raw.toLowerCase();

  if (!lightSurface) {
    // Dark chalkboard: ensure accidental black/dark ink becomes crisp chalk white
    if (lower === '#0f172a' || lower === '#000000' || lower === '#1e293b' || lower === '#111827') {
      return '#f8fafc';
    }
    return raw;
  }

  // Light board: map chalk white / bright pastels to high-contrast dark ink
  if (lower === '#f8fafc' || lower === '#e2e8f0' || lower === '#ffffff' || lower === '#cbd5e1') {
    return '#0f172a';
  }
  if (lower === '#38bdf8') return '#0284c7';
  if (lower === '#34d399') return '#059669';
  if (lower === '#fbbf24' || lower === '#facc15') return '#d97706';
  if (lower === '#fb7185') return '#e11d48';
  return raw;
}

function baseCommandDurationMs(cmd: WhiteboardPencilCommand): number {
  switch (cmd.op) {
    case 'move_to':
      return 220;
    case 'draw_line': {
      const dist = Math.hypot(cmd.x2 - cmd.x1, cmd.y2 - cmd.y1);
      return Math.max(260, Math.min(850, dist * 1.6));
    }
    case 'draw_arrow': {
      const dist = Math.hypot(cmd.x2 - cmd.x1, cmd.y2 - cmd.y1);
      return Math.max(360, Math.min(950, dist * 1.85 + (cmd.label ? 220 : 0)));
    }
    case 'draw_rect':
      return Math.max(400, Math.min(900, (cmd.w + cmd.h) * 1.05));
    case 'draw_circle':
      return Math.max(400, Math.min(900, cmd.r * 5.0));
    case 'draw_arc':
      return 460;
    case 'draw_path':
      return Math.max(460, Math.min(1250, cmd.points.length * 70));
    case 'write_text':
      return Math.max(450, Math.min(1700, cmd.text.length * 25));
    case 'write_equation':
      return Math.max(550, Math.min(1650, cmd.latex.length * 28));
    case 'highlight':
      return 460;
    case 'erase_region':
      return Math.max(460, Math.min(920, (cmd.w + cmd.h) * 0.75));
    case 'circle_and_link':
      return Math.max(580, Math.min(1150, cmd.r1 * 4 + Math.hypot(cmd.x2 - cmd.x1, cmd.y2 - cmd.y1) * 1.4));
    case 'comparison_grid_2x2':
      return 2400;
    case 'pause_for_student':
      return 320;
    default:
      return 280;
  }
}

function sampleSmoothCurve(points: Array<[number, number]>, smooth: boolean): Array<[number, number]> {
  if (!smooth || points.length < 3) return points;
  const out: Array<[number, number]> = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const p2 = points[i + 1];
    const m0x = (p0[0] + p1[0]) / 2;
    const m0y = (p0[1] + p1[1]) / 2;
    const m1x = (p1[0] + p2[0]) / 2;
    const m1y = (p1[1] + p2[1]) / 2;
    const steps = 6;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const omt = 1 - t;
      const x = omt * omt * m0x + 2 * omt * t * p1[0] + t * t * m1x;
      const y = omt * omt * m0y + 2 * omt * t * p1[1] + t * t * m1y;
      out.push([x, y]);
    }
  }
  out.push(points[points.length - 1]);
  return out;
}

function drawCommandProgress(
  ctx: CanvasRenderingContext2D,
  cmd: WhiteboardPencilCommand,
  t: number,
  lightSurface: boolean,
  prevTip: { x: number; y: number },
): { x: number; y: number } {
  const ease = t >= 1 ? 1 : t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  const strokeColor = adaptInkColor((cmd as any).color, lightSurface);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = strokeColor;
  ctx.fillStyle = strokeColor;

  if (cmd.op === 'move_to') {
    const px = prevTip.x + (cmd.x - prevTip.x) * ease;
    const py = prevTip.y + (cmd.y - prevTip.y) * ease;
    ctx.restore();
    return { x: px, y: py };
  }

  if (cmd.op === 'draw_line') {
    ctx.lineWidth = cmd.strokeWidth || 2.6;
    const cx = cmd.x1 + (cmd.x2 - cmd.x1) * ease;
    const cy = cmd.y1 + (cmd.y2 - cmd.y1) * ease;
    ctx.beginPath();
    ctx.moveTo(cmd.x1, cmd.y1);
    ctx.lineTo(cx, cy);
    ctx.stroke();
    ctx.restore();
    return { x: cx, y: cy };
  }

  if (cmd.op === 'draw_arrow') {
    ctx.lineWidth = cmd.strokeWidth || 2.8;
    const shaftT = Math.min(1, ease / 0.78);
    const sx = cmd.x1 + (cmd.x2 - cmd.x1) * shaftT;
    const sy = cmd.y1 + (cmd.y2 - cmd.y1) * shaftT;
    ctx.beginPath();
    ctx.moveTo(cmd.x1, cmd.y1);
    ctx.lineTo(sx, sy);
    ctx.stroke();

    let tipX = sx;
    let tipY = sy;

    if (ease > 0.78) {
      const ang = Math.atan2(cmd.y2 - cmd.y1, cmd.x2 - cmd.x1);
      const headLen = 14;
      const headT = Math.min(1, (ease - 0.78) / 0.16);
      const w1x = cmd.x2 - headLen * Math.cos(ang - 0.45);
      const w1y = cmd.y2 - headLen * Math.sin(ang - 0.45);
      const w2x = cmd.x2 - headLen * Math.cos(ang + 0.45);
      const w2y = cmd.y2 - headLen * Math.sin(ang + 0.45);

      ctx.beginPath();
      ctx.moveTo(cmd.x2, cmd.y2);
      ctx.lineTo(cmd.x2 + (w1x - cmd.x2) * headT, cmd.y2 + (w1y - cmd.y2) * headT);
      ctx.moveTo(cmd.x2, cmd.y2);
      ctx.lineTo(cmd.x2 + (w2x - cmd.x2) * headT, cmd.y2 + (w2y - cmd.y2) * headT);
      ctx.stroke();
      tipX = cmd.x2 + (w2x - cmd.x2) * headT;
      tipY = cmd.y2 + (w2y - cmd.y2) * headT;
    }

    if (cmd.label && ease > 0.85) {
      ctx.font = '600 17px "Segoe UI", system-ui, sans-serif';
      const lx = Math.min(WB_WIDTH - 140, (cmd.x1 + cmd.x2) / 2 + 10);
      const ly = Math.max(24, Math.min(WB_HEIGHT - 18, (cmd.y1 + cmd.y2) / 2 - 8));
      const labelAlpha = Math.min(1, (ease - 0.85) / 0.15);
      ctx.globalAlpha = labelAlpha;
      ctx.fillText(cmd.label, lx, ly);
      tipX = lx + ctx.measureText(cmd.label).width * labelAlpha;
      tipY = ly - 4;
    }
    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'draw_rect') {
    ctx.lineWidth = cmd.strokeWidth || 2.5;
    if (cmd.fill && ease > 0.85) {
      ctx.save();
      ctx.globalAlpha = ((ease - 0.85) / 0.15) * 0.9;
      ctx.fillStyle = cmd.fill;
      ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h);
      ctx.restore();
    }
    const perim = 2 * (cmd.w + cmd.h);
    let rem = perim * ease;
    let tipX = cmd.x;
    let tipY = cmd.y;

    ctx.beginPath();
    ctx.moveTo(cmd.x, cmd.y);

    const e1 = Math.min(rem, cmd.w);
    ctx.lineTo(cmd.x + e1, cmd.y);
    tipX = cmd.x + e1;
    tipY = cmd.y;
    rem -= e1;

    if (rem > 0) {
      const e2 = Math.min(rem, cmd.h);
      ctx.lineTo(cmd.x + cmd.w, cmd.y + e2);
      tipX = cmd.x + cmd.w;
      tipY = cmd.y + e2;
      rem -= e2;
    }
    if (rem > 0) {
      const e3 = Math.min(rem, cmd.w);
      ctx.lineTo(cmd.x + cmd.w - e3, cmd.y + cmd.h);
      tipX = cmd.x + cmd.w - e3;
      tipY = cmd.y + cmd.h;
      rem -= e3;
    }
    if (rem > 0) {
      const e4 = Math.min(rem, cmd.h);
      ctx.lineTo(cmd.x, cmd.y + cmd.h - e4);
      tipX = cmd.x;
      tipY = cmd.y + cmd.h - e4;
    }
    ctx.stroke();
    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'draw_circle') {
    ctx.lineWidth = cmd.strokeWidth || 2.6;
    const endA = -Math.PI / 2 + Math.PI * 2 * ease;
    if (cmd.fill && ease >= 0.99) {
      ctx.save();
      ctx.fillStyle = cmd.fill;
      ctx.beginPath();
      ctx.arc(cmd.cx, cmd.cy, cmd.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(cmd.cx, cmd.cy, cmd.r, -Math.PI / 2, endA);
    ctx.stroke();
    const tipX = cmd.cx + cmd.r * Math.cos(endA);
    const tipY = cmd.cy + cmd.r * Math.sin(endA);
    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'draw_arc') {
    ctx.lineWidth = cmd.strokeWidth || 2.6;
    const a0 = (cmd.startAngle * Math.PI) / 180;
    const a1 = (cmd.endAngle * Math.PI) / 180;
    const curr = a0 + (a1 - a0) * ease;
    ctx.beginPath();
    ctx.arc(cmd.cx, cmd.cy, cmd.r, a0, curr, a1 < a0);
    ctx.stroke();
    const tipX = cmd.cx + cmd.r * Math.cos(curr);
    const tipY = cmd.cy + cmd.r * Math.sin(curr);
    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'draw_path' && cmd.points.length >= 2) {
    ctx.lineWidth = cmd.strokeWidth || 2.8;
    const dense = sampleSmoothCurve(cmd.points, cmd.smooth !== false);
    const segLens: number[] = [];
    let totalLen = 0;
    for (let i = 1; i < dense.length; i++) {
      const d = Math.hypot(dense[i][0] - dense[i - 1][0], dense[i][1] - dense[i - 1][1]);
      segLens.push(d);
      totalLen += d;
    }
    let target = totalLen * ease;
    let tipX = dense[0][0];
    let tipY = dense[0][1];

    ctx.beginPath();
    ctx.moveTo(dense[0][0], dense[0][1]);
    for (let i = 1; i < dense.length; i++) {
      const d = segLens[i - 1];
      if (target >= d || d === 0) {
        ctx.lineTo(dense[i][0], dense[i][1]);
        tipX = dense[i][0];
        tipY = dense[i][1];
        target -= d;
      } else {
        const frac = target / d;
        tipX = dense[i - 1][0] + (dense[i][0] - dense[i - 1][0]) * frac;
        tipY = dense[i - 1][1] + (dense[i][1] - dense[i - 1][1]) * frac;
        ctx.lineTo(tipX, tipY);
        break;
      }
    }
    ctx.stroke();
    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'write_text') {
    const fontSize = cmd.size || 20;
    ctx.font = `600 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
    const lines = wrapBoardTextLines(cmd.text, cmd.x, fontSize, WB_WIDTH - 45);
    const totalChars = Math.max(1, lines.reduce((sum, line) => sum + line.length, 0));
    let remainingChars = Math.max(1, Math.ceil(totalChars * ease));
    const lineHeight = Math.round(fontSize * 1.38);

    let tipX = cmd.x;
    let tipY = cmd.y;

    for (let i = 0; i < lines.length && remainingChars > 0; i++) {
      const drawY = Math.min(WB_HEIGHT - 18, cmd.y + i * lineHeight);
      const line = lines[i];
      const take = Math.min(line.length, remainingChars);
      const shown = line.slice(0, take);
      ctx.fillText(shown, cmd.x, drawY);
      const w = ctx.measureText(shown).width;
      const bob = ease < 1 ? Math.sin(ease * totalChars * Math.PI) * 2.5 : 0;
      tipX = Math.min(WB_WIDTH - 14, cmd.x + w + 2);
      tipY = drawY - 5 + bob;
      remainingChars -= take;
    }

    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'highlight') {
    ctx.lineWidth = 3;
    ctx.strokeStyle = adaptInkColor(cmd.color || '#fbbf24', lightSurface);
    if (cmd.style === 'underline') {
      const ex = cmd.x + cmd.w * ease;
      const y = cmd.y + cmd.h;
      ctx.beginPath();
      ctx.moveTo(cmd.x, y);
      ctx.lineTo(ex, y);
      ctx.stroke();
      ctx.restore();
      return { x: ex, y };
    }
    if (cmd.style === 'circle') {
      const cx = cmd.x + cmd.w / 2;
      const cy = cmd.y + cmd.h / 2;
      const rx = cmd.w / 2;
      const ry = cmd.h / 2;
      const endA = -Math.PI / 2 + Math.PI * 2 * ease;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, -Math.PI / 2, endA);
      ctx.stroke();
      ctx.restore();
      return { x: cx + rx * Math.cos(endA), y: cy + ry * Math.sin(endA) };
    }
    const tip = drawCommandProgress(
      ctx,
      { op: 'draw_rect', x: cmd.x, y: cmd.y, w: cmd.w, h: cmd.h, color: strokeColor, strokeWidth: 2.8 },
      ease,
      lightSurface,
      prevTip,
    );
    ctx.restore();
    return tip;
  }

  if (cmd.op === 'write_equation') {
    const estWidth = Math.min(WB_WIDTH - 50 - cmd.x, Math.max(130, cmd.latex.length * 10.5));
    const tx = Math.min(WB_WIDTH - 16, cmd.x + estWidth * ease);
    const ty = Math.min(WB_HEIGHT - 16, cmd.y + 18 + (ease < 1 ? Math.sin(ease * 18) * 2.5 : 0));
    ctx.restore();
    return { x: tx, y: ty };
  }

  if (cmd.op === 'erase_region') {
    const wipeW = cmd.w * ease;
    ctx.fillStyle = lightSurface ? '#ffffff' : '#0b1120';
    ctx.fillRect(cmd.x, cmd.y, wipeW, cmd.h);

    // Re-stamp dot grid seamlessly inside wiped area
    ctx.fillStyle = lightSurface ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.16)';
    const startGx = Math.ceil(cmd.x / 32) * 32;
    const startGy = Math.ceil(cmd.y / 32) * 32;
    for (let gx = startGx; gx < cmd.x + wipeW; gx += 32) {
      for (let gy = startGy; gy < cmd.y + cmd.h; gy += 32) {
        ctx.fillRect(gx - 1, gy - 1, 2, 2);
      }
    }

    if (ease < 0.99) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 2;
      ctx.strokeRect(Math.max(cmd.x, cmd.x + wipeW - 14), cmd.y + 2, 14, Math.max(10, cmd.h - 4));
    }

    ctx.restore();
    return { x: Math.min(WB_WIDTH - 12, cmd.x + wipeW), y: cmd.y + cmd.h / 2 };
  }

  if (cmd.op === 'circle_and_link') {
    const col = adaptInkColor(cmd.color || '#FBBF24', lightSurface);
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = cmd.strokeWidth || 2.8;

    const circleT = Math.min(1, ease / 0.45);
    const endAng = -Math.PI / 2 + Math.PI * 2 * circleT;
    ctx.beginPath();
    ctx.ellipse(cmd.x1, cmd.y1, cmd.r1, cmd.r1 * 0.65, 0, -Math.PI / 2, endAng);
    ctx.stroke();

    if (ease <= 0.45) {
      const tipX = cmd.x1 + cmd.r1 * Math.cos(endAng);
      const tipY = cmd.y1 + cmd.r1 * 0.65 * Math.sin(endAng);
      ctx.restore();
      return { x: tipX, y: tipY };
    }

    const linkT = Math.min(1, (ease - 0.45) / 0.55);
    const dx = cmd.x2 - cmd.x1;
    const dy = cmd.y2 - cmd.y1;
    const baseAng = Math.atan2(dy, dx);
    const sx = cmd.x1 + cmd.r1 * Math.cos(baseAng);
    const sy = cmd.y1 + cmd.r1 * 0.65 * Math.sin(baseAng);
    const ctrlX = (sx + cmd.x2) / 2 - dy * 0.14;
    const ctrlY = (sy + cmd.y2) / 2 + dx * 0.14;

    const steps = 16;
    const maxStep = Math.max(1, Math.floor(steps * linkT));
    let lx = sx;
    let ly = sy;
    ctx.save();
    ctx.setLineDash([7, 5]);
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    for (let s = 1; s <= maxStep; s++) {
      const u = (s / steps) * linkT;
      const omt = 1 - u;
      lx = omt * omt * sx + 2 * omt * u * ctrlX + u * u * cmd.x2;
      ly = omt * omt * sy + 2 * omt * u * ctrlY + u * u * cmd.y2;
      ctx.lineTo(lx, ly);
    }
    ctx.stroke();
    ctx.restore();

    if (linkT > 0.82) {
      const headAng = Math.atan2(cmd.y2 - ctrlY, cmd.x2 - ctrlX);
      const hLen = 13;
      const ht = Math.min(1, (linkT - 0.82) / 0.18);
      const w1x = cmd.x2 - hLen * Math.cos(headAng - 0.45);
      const w1y = cmd.y2 - hLen * Math.sin(headAng - 0.45);
      const w2x = cmd.x2 - hLen * Math.cos(headAng + 0.45);
      const w2y = cmd.y2 - hLen * Math.sin(headAng + 0.45);
      ctx.beginPath();
      ctx.moveTo(cmd.x2, cmd.y2);
      ctx.lineTo(cmd.x2 + (w1x - cmd.x2) * ht, cmd.y2 + (w1y - cmd.y2) * ht);
      ctx.moveTo(cmd.x2, cmd.y2);
      ctx.lineTo(cmd.x2 + (w2x - cmd.x2) * ht, cmd.y2 + (w2y - cmd.y2) * ht);
      ctx.stroke();
    }

    ctx.restore();
    return { x: lx, y: ly };
  }

  if (cmd.op === 'comparison_grid_2x2') {
    const gx = cmd.x ?? 64;
    const gy = cmd.y ?? 120;
    const gw = cmd.w ?? 1152;
    const gh = cmd.h ?? 535;
    const halfW = gw / 2;
    const halfH = gh / 2;

    if (cmd.title) {
      ctx.font = '700 20px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = adaptInkColor(cmd.color || '#38BDF8', lightSurface);
      ctx.fillText(cmd.title, gx, Math.max(92, gy - 14));
    }

    const borderT = Math.min(1, ease / 0.25);
    ctx.fillStyle = lightSurface ? 'rgba(248, 250, 252, 0.92)' : 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(gx, gy, gw * borderT, gh);

    ctx.strokeStyle = adaptInkColor(cmd.color || '#38BDF8', lightSurface);
    ctx.lineWidth = 2.4;
    ctx.strokeRect(gx, gy, gw * borderT, gh);

    if (borderT > 0.45) {
      const divT = Math.min(1, (borderT - 0.45) / 0.55);
      ctx.strokeStyle = lightSurface ? 'rgba(100, 116, 139, 0.45)' : 'rgba(148, 163, 184, 0.35)';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(gx + halfW, gy);
      ctx.lineTo(gx + halfW, gy + gh * divT);
      ctx.moveTo(gx, gy + halfH);
      ctx.lineTo(gx + gw * divT, gy + halfH);
      ctx.stroke();
    }

    let tipX = gx + gw * borderT;
    let tipY = gy;

    const quads = (cmd.quadrants || []).slice(0, 4);
    quads.forEach((q, qi) => {
      const qStart = 0.25 + qi * 0.1875;
      if (ease <= qStart) return;
      const qt = Math.min(1, (ease - qStart) / 0.1875);
      const colIdx = qi % 2;
      const rowIdx = Math.floor(qi / 2);
      const qx = gx + colIdx * halfW;
      const qy = gy + rowIdx * halfH;
      const qColor = adaptInkColor(q.color || '#38BDF8', lightSurface);

      ctx.save();
      ctx.globalAlpha = qt;
      ctx.fillStyle = qColor;
      ctx.font = '700 18px "Segoe UI", system-ui, sans-serif';
      const headLines = wrapBoardTextLines(q.heading, qx + 18, 18, qx + halfW - 18);
      ctx.fillText(headLines[0] || q.heading, qx + 18, qy + 30);

      ctx.fillStyle = adaptInkColor('#F8FAFC', lightSurface);
      ctx.font = '500 15px "Segoe UI", system-ui, sans-serif';
      let lineY = qy + 58;
      for (const pt of (q.points || []).slice(0, 4)) {
        const wrappedPts = wrapBoardTextLines(`- ${pt}`, qx + 18, 15, qx + halfW - 18);
        for (const wl of wrappedPts.slice(0, 2)) {
          if (lineY > qy + halfH - 14) break;
          ctx.fillText(wl, qx + 18, lineY);
          tipX = Math.min(WB_WIDTH - 14, qx + 18 + ctx.measureText(wl).width);
          tipY = lineY - 4;
          lineY += 22;
        }
        lineY += 4;
      }
      ctx.restore();
    });

    ctx.restore();
    return { x: tipX, y: tipY };
  }

  if (cmd.op === 'pause_for_student') {
    ctx.restore();
    return prevTip;
  }

  ctx.restore();
  return prevTip;
}

interface PositionedEquation {
  key: string;
  x: number;
  y: number;
  latex: string;
  size: number;
  color: string;
  progress: number;
}

function EquationOverlayItem({ eq, lightSurface }: { eq: PositionedEquation; lightSurface: boolean }) {
  const html = React.useMemo(() => {
    const clean = String(eq.latex || '').replace(/^\$\$|\$\$$/g, '').trim();
    try {
      return katex.renderToString(clean, { displayMode: false, throwOnError: false, trust: false });
    } catch {
      return clean;
    }
  }, [eq.latex]);

  const clipPct = Math.max(0, Math.min(100, (1 - eq.progress) * 100));
  const maxWidthPct = Math.max(18, ((WB_WIDTH - 40 - eq.x) / WB_WIDTH) * 100);

  return (
    <div
      className="pointer-events-none absolute select-none font-semibold"
      style={{
        left: `${(eq.x / WB_WIDTH) * 100}%`,
        top: `${(eq.y / WB_HEIGHT) * 100}%`,
        maxWidth: `${maxWidthPct}%`,
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
        lineHeight: 1.25,
        fontSize: `clamp(11px, ${(eq.size / WB_WIDTH) * 100}cqw, 26px)`,
        color: adaptInkColor(eq.color, lightSurface),
        clipPath: `inset(0 ${clipPct}% 0 0)`,
        textShadow: lightSurface ? 'none' : '0 1px 6px rgba(15,23,42,0.85)',
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function WhiteboardCanvas({
  sheets,
  activeSheetIdx,
  activeBeatIdx,
  isPlaying,
  speed,
  lightSurface,
  targetBeatDurationMs,
  doubtCommands,
  onBeatPencilComplete,
}: {
  sheets: BoardSheet[];
  activeSheetIdx: number;
  activeBeatIdx: number;
  isPlaying: boolean;
  speed: number;
  lightSurface: boolean;
  targetBeatDurationMs?: number;
  doubtCommands: WhiteboardPencilCommand[];
  onBeatPencilComplete: (sheetIdx: number, beatIdx: number) => void;
}) {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const currentSheet = sheets[activeSheetIdx] || {
    sheetIndex: 0,
    segmentIdx: 0,
    title: '',
    commands: [],
    beats: [],
  };
  const sheetBeats = currentSheet.beats || [];
  const activeBeat = activeBeatIdx < sheetBeats.length ? sheetBeats[activeBeatIdx] : null;
  const activeBeatCommands = activeBeat?.pencil_actions || [];

  const [cmdIdx, setCmdIdx] = React.useState(0);
  const [cmdProgress, setCmdProgress] = React.useState(isPlaying ? 0 : 1);
  const [pencilTip, setPencilTip] = React.useState<{ x: number; y: number; active: boolean }>({
    x: 100,
    y: 120,
    active: false,
  });

  const reportedBeatRef = React.useRef<string>('');
  const [doubtIdx, setDoubtIdx] = React.useState(0);
  const [doubtProgress, setDoubtProgress] = React.useState(1);

  // Compute proportional duration scale so pencil keeps writing across the spoken beat cleanly
  const beatDurationScale = React.useMemo(() => {
    const rawTotal = activeBeatCommands.reduce((acc, c) => acc + baseCommandDurationMs(c), 0);
    if (rawTotal <= 0) return 1;
    const goal = targetBeatDurationMs ? Math.max(1800, Math.min(13000, targetBeatDurationMs)) : rawTotal;
    const ratio = goal / rawTotal;
    return Math.max(0.65, Math.min(2.6, ratio));
  }, [activeBeatCommands, targetBeatDurationMs]);

  // Reset command cursor whenever active (sheet, beat) changes
  React.useEffect(() => {
    reportedBeatRef.current = '';
    if (!isPlaying) {
      setCmdIdx(activeBeatCommands.length);
      setCmdProgress(1);
    } else if (activeBeatCommands.length === 0) {
      setCmdIdx(0);
      setCmdProgress(1);
    } else {
      setCmdIdx(0);
      setCmdProgress(0);
    }
  }, [activeSheetIdx, activeBeatIdx, activeBeatCommands.length, isPlaying]);

  React.useEffect(() => {
    if (doubtCommands.length > 0) {
      setDoubtIdx(0);
      setDoubtProgress(0);
    } else {
      setDoubtIdx(0);
      setDoubtProgress(1);
    }
  }, [doubtCommands]);

  // 60fps requestAnimationFrame driver strictly scoped to active beat's pencil_actions
  React.useEffect(() => {
    if (!isPlaying || !activeBeat) return;
    const beatKey = `${activeSheetIdx}:${activeBeatIdx}`;

    if (activeBeatCommands.length === 0) {
      if (reportedBeatRef.current !== beatKey) {
        reportedBeatRef.current = beatKey;
        const timer = window.setTimeout(() => onBeatPencilComplete(activeSheetIdx, activeBeatIdx), 350);
        return () => window.clearTimeout(timer);
      }
      return;
    }

    if (cmdIdx >= activeBeatCommands.length) {
      if (reportedBeatRef.current !== beatKey) {
        reportedBeatRef.current = beatKey;
        onBeatPencilComplete(activeSheetIdx, activeBeatIdx);
      }
      return;
    }

    const activeCmd = activeBeatCommands[cmdIdx];
    const dur = (baseCommandDurationMs(activeCmd) * beatDurationScale) / Math.max(0.5, speed || 1);
    let startTs: number | null = null;
    let rafId = 0;

    const tick = (ts: number) => {
      if (startTs === null) startTs = ts;
      const elapsed = ts - startTs;
      const nextP = Math.min(1, elapsed / dur);
      setCmdProgress(nextP);

      if (nextP < 1) {
        rafId = requestAnimationFrame(tick);
      } else if (cmdIdx + 1 < activeBeatCommands.length) {
        setCmdIdx(cmdIdx + 1);
        setCmdProgress(0);
      } else {
        setCmdIdx(activeBeatCommands.length);
        setCmdProgress(1);
        if (reportedBeatRef.current !== beatKey) {
          reportedBeatRef.current = beatKey;
          onBeatPencilComplete(activeSheetIdx, activeBeatIdx);
        }
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    activeBeat,
    activeSheetIdx,
    activeBeatIdx,
    activeBeatCommands,
    cmdIdx,
    beatDurationScale,
    speed,
    onBeatPencilComplete,
  ]);

  // 60fps requestAnimationFrame driver for live doubt overlay
  React.useEffect(() => {
    if (doubtCommands.length === 0 || doubtIdx >= doubtCommands.length) return;
    const activeCmd = doubtCommands[doubtIdx];
    const dur = baseCommandDurationMs(activeCmd) / 1.25;
    let startTs: number | null = null;
    let rafId = 0;

    const tick = (ts: number) => {
      if (startTs === null) startTs = ts;
      const nextP = Math.min(1, (ts - startTs) / dur);
      setDoubtProgress(nextP);
      if (nextP < 1) {
        rafId = requestAnimationFrame(tick);
      } else if (doubtIdx + 1 < doubtCommands.length) {
        setDoubtIdx(doubtIdx + 1);
        setDoubtProgress(0);
      } else {
        setDoubtIdx(doubtCommands.length);
        setDoubtProgress(1);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [doubtCommands, doubtIdx]);

  // Render completed beats [0 .. activeBeatIdx - 1] + animating activeBeatIdx on Canvas
  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, WB_WIDTH, WB_HEIGHT);

    // Dark Slate Chalkboard by default; pure white board only when lightSurface === true
    ctx.fillStyle = lightSurface ? '#ffffff' : '#0b1120';
    ctx.fillRect(0, 0, WB_WIDTH, WB_HEIGHT);

    ctx.fillStyle = lightSurface ? 'rgba(148, 163, 184, 0.28)' : 'rgba(148, 163, 184, 0.16)';
    for (let gx = 32; gx < WB_WIDTH; gx += 32) {
      for (let gy = 32; gy < WB_HEIGHT; gy += 32) {
        ctx.fillRect(gx - 1, gy - 1, 2, 2);
      }
    }

    let tip = { x: 100, y: 120 };

    // Draw all completed earlier beats on this sheet in full
    const completedBeatCount = Math.min(activeBeatIdx, sheetBeats.length);
    for (let b = 0; b < completedBeatCount; b++) {
      for (const cmd of sheetBeats[b].pencil_actions) {
        tip = drawCommandProgress(ctx, cmd, 1, lightSurface, tip);
      }
    }

    // Draw current beat progressively
    if (activeBeat) {
      const limit = Math.min(cmdIdx, activeBeatCommands.length);
      for (let i = 0; i < limit; i++) {
        tip = drawCommandProgress(ctx, activeBeatCommands[i], 1, lightSurface, tip);
      }
      if (cmdIdx < activeBeatCommands.length) {
        tip = drawCommandProgress(ctx, activeBeatCommands[cmdIdx], cmdProgress, lightSurface, tip);
      }
    }

    // Doubt corner overlay rendering
    if (doubtCommands.length > 0) {
      ctx.save();
      ctx.fillStyle = lightSurface ? 'rgba(255, 251, 235, 0.94)' : 'rgba(15, 23, 42, 0.92)';
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect?.(730, 385, 515, 305, 14);
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      const dLimit = Math.min(doubtIdx, doubtCommands.length);
      for (let i = 0; i < dLimit; i++) {
        tip = drawCommandProgress(ctx, doubtCommands[i], 1, lightSurface, tip);
      }
      if (doubtIdx < doubtCommands.length) {
        tip = drawCommandProgress(ctx, doubtCommands[doubtIdx], doubtProgress, lightSurface, tip);
      }
    }

    const drawingActive =
      (isPlaying && activeBeat !== null && cmdIdx < activeBeatCommands.length) ||
      (doubtCommands.length > 0 && doubtIdx < doubtCommands.length);

    setPencilTip({ x: tip.x, y: tip.y, active: drawingActive });
  }, [
    sheetBeats,
    activeBeatIdx,
    activeBeat,
    activeBeatCommands,
    cmdIdx,
    cmdProgress,
    lightSurface,
    isPlaying,
    doubtCommands,
    doubtIdx,
    doubtProgress,
  ]);

  // Extract KaTeX equations across completed beats + active beat, clearing any inside erased regions
  const equations: PositionedEquation[] = React.useMemo(() => {
    let out: PositionedEquation[] = [];
    const applyErase = (ex: number, ey: number, ew: number, eh: number) => {
      out = out.filter(
        eq => !(eq.x >= ex - 16 && eq.x <= ex + ew && eq.y >= ey - 16 && eq.y <= ey + eh),
      );
    };

    const completedBeatCount = Math.min(activeBeatIdx, sheetBeats.length);
    for (let b = 0; b < completedBeatCount; b++) {
      sheetBeats[b].pencil_actions.forEach((cmd, idx) => {
        if (cmd.op === 'erase_region') {
          applyErase(cmd.x, cmd.y, cmd.w, cmd.h);
          return;
        }
        if (cmd.op !== 'write_equation') return;
        out.push({
          key: `sheet-${activeSheetIdx}-b-${b}-eq-${idx}`,
          x: cmd.x,
          y: cmd.y,
          latex: cmd.latex,
          size: cmd.size || 21,
          color: cmd.color || '#38bdf8',
          progress: 1,
        });
      });
    }

    if (activeBeat) {
      activeBeatCommands.forEach((cmd, idx) => {
        if (cmd.op === 'erase_region') {
          const prog = idx < cmdIdx ? 1 : idx === cmdIdx ? cmdProgress : 0;
          if (prog >= 0.45) applyErase(cmd.x, cmd.y, cmd.w, cmd.h);
          return;
        }
        if (cmd.op !== 'write_equation') return;
        const progress = idx < cmdIdx ? 1 : idx === cmdIdx ? cmdProgress : 0;
        if (progress <= 0) return;
        out.push({
          key: `sheet-${activeSheetIdx}-b-${activeBeatIdx}-eq-${idx}`,
          x: cmd.x,
          y: cmd.y,
          latex: cmd.latex,
          size: cmd.size || 21,
          color: cmd.color || '#38bdf8',
          progress,
        });
      });
    }

    doubtCommands.forEach((cmd, idx) => {
      if (cmd.op !== 'write_equation') return;
      const progress = idx < doubtIdx ? 1 : idx === doubtIdx ? doubtProgress : 0;
      if (progress <= 0) return;
      out.push({
        key: `doubt-eq-${idx}`,
        x: cmd.x,
        y: cmd.y,
        latex: cmd.latex,
        size: cmd.size || 18,
        color: cmd.color || '#38bdf8',
        progress,
      });
    });

    return out;
  }, [
    activeSheetIdx,
    activeBeatIdx,
    sheetBeats,
    activeBeat,
    activeBeatCommands,
    cmdIdx,
    cmdProgress,
    doubtCommands,
    doubtIdx,
    doubtProgress,
  ]);

  return (
    <div
      className="relative w-full overflow-hidden rounded-xl border shadow-xl"
      style={{
        aspectRatio: '16 / 9',
        containerType: 'inline-size',
        background: lightSurface ? '#ffffff' : '#0b1120',
        borderColor: lightSurface ? '#cbd5e1' : 'rgba(56, 189, 248, 0.28)',
      }}
      data-testid="whiteboard-pencil-canvas"
      data-board-theme={lightSurface ? 'light' : 'dark'}
    >
      <canvas
        ref={canvasRef}
        width={WB_WIDTH}
        height={WB_HEIGHT}
        className="h-full w-full block"
      />

      {/* Crisp Live KaTeX Equation Overlay synced left-to-right with Pencil Tip */}
      {equations.map(eq => (
        <EquationOverlayItem key={eq.key} eq={eq} lightSurface={lightSurface} />
      ))}

      {/* Realistic Animated Drafting Pencil SVG pinned at exact active tip */}
      {pencilTip.active && (
        <div
          className="pointer-events-none absolute z-20 transition-opacity duration-150"
          style={{
            left: `${(pencilTip.x / WB_WIDTH) * 100}%`,
            top: `${(pencilTip.y / WB_HEIGHT) * 100}%`,
            transform: 'translate(-2px, -42px)',
          }}
          data-testid="whiteboard-pencil-cursor"
        >
          <svg width="44" height="44" viewBox="0 0 44 44" fill="none">
            <path d="M2 42 L10 38 L6 34 Z" fill="#0f172a" />
            <path d="M6 34 L10 38 L15 33 L11 29 Z" fill="#fde68a" />
            <path d="M11 29 L15 33 L38 10 L34 6 Z" fill="#f59e0b" stroke="#78350f" strokeWidth="1" />
            <path d="M34 6 L38 10 L41 7 L37 3 Z" fill="#fb7185" />
          </svg>
        </div>
      )}
    </div>
  );
}

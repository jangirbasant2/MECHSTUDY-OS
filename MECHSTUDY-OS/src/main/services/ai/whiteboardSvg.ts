import type {
  WhiteboardBoardBlock,
  WhiteboardLessonPayload,
  WhiteboardStep,
  WhiteboardSvgDiagram,
} from '../../../shared/types';

const ALLOWED_SVG_TAGS = new Set([
  'svg',
  'g',
  'path',
  'line',
  'rect',
  'circle',
  'ellipse',
  'polygon',
  'polyline',
  'text',
  'tspan',
  'defs',
  'marker',
  'title',
  'desc',
]);

const STRIP_WITH_BODY_TAGS = [
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'canvas',
  'style',
  'link',
  'meta',
  'animate',
  'animatetransform',
  'animatemotion',
  'set',
];

const SAFE_ATTR_NAMES = new Set([
  'viewbox',
  'width',
  'height',
  'xmlns',
  'd',
  'x',
  'y',
  'dx',
  'dy',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'points',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-opacity',
  'opacity',
  'font-size',
  'font-family',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
  'transform',
  'id',
  'class',
  'markerwidth',
  'markerheight',
  'refx',
  'refy',
  'orient',
  'markerunits',
  'marker-end',
  'marker-start',
]);

function isUnsafeAttributeValue(name: string, val: string): boolean {
  const lower = val.toLowerCase().trim();
  if (name.startsWith('on')) return true;
  if (name === 'href' || name === 'xlink:href' || name === 'src') return true;
  if ((name === 'marker-end' || name === 'marker-start') && /^url\(\s*#[a-zA-Z0-9_-]+\s*\)$/.test(lower)) {
    return false;
  }
  if (
    lower.includes('javascript:') ||
    lower.includes('vbscript:') ||
    lower.includes('data:text/html') ||
    /https?:\/\//i.test(lower) ||
    /url\s*\(/i.test(lower) ||
    lower.includes('expression(')
  ) {
    return true;
  }
  return false;
}

/**
 * Strict allowlist SVG sanitizer for LLM-generated mechanical engineering diagrams.
 * Strips scripts, `foreignObject`, event handlers (`on*`), animation/resource tags,
 * `href`/`xlink:href`, CSS `url(...)`, and external `http(s)` references.
 */
export function sanitizeSvgMarkup(rawSvg: string | null | undefined): string {
  const input = String(rawSvg || '').trim();
  if (!input) return '';

  const svgMatch = /<svg\b[^>]*>[\s\S]*<\/svg>/i.exec(input);
  if (!svgMatch) return '';
  let clean = svgMatch[0];

  // Remove HTML/XML comments and CDATA blocks
  clean = clean.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');

  // Strip dangerous container elements along with their inner bodies
  for (const badTag of STRIP_WITH_BODY_TAGS) {
    const pairRe = new RegExp(`<${badTag}\\b[^>]*>[\\s\\S]*?<\\/${badTag}>`, 'gi');
    const selfRe = new RegExp(`<${badTag}\\b[^>]*\\/?>`, 'gi');
    clean = clean.replace(pairRe, '').replace(selfRe, '');
  }

  // Filter every remaining tag and its attributes through strict whitelists
  clean = clean.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g, (full, slash, rawTag, rawAttrs) => {
    const tag = String(rawTag).toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(tag)) {
      return '';
    }
    if (slash) {
      return `</${tag}>`;
    }

    const attrs = String(rawAttrs || '');
    const selfClosing = /\/\s*$/.test(attrs);
    const keptAttrs: string[] = [];

    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(attrs)) !== null) {
      const attrName = m[1].toLowerCase();
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      if (!SAFE_ATTR_NAMES.has(attrName)) continue;
      if (isUnsafeAttributeValue(attrName, attrVal)) continue;
      // Preserve canonical camelCase for viewBox/marker attributes React expects or DOM accepts
      const canonicalName =
        attrName === 'viewbox' ? 'viewBox'
        : attrName === 'markerwidth' ? 'markerWidth'
        : attrName === 'markerheight' ? 'markerHeight'
        : attrName === 'refx' ? 'refX'
        : attrName === 'refy' ? 'refY'
        : attrName === 'markerunits' ? 'markerUnits'
        : attrName;
      const escapedVal = attrVal.replace(/"/g, '&quot;');
      keptAttrs.push(`${canonicalName}="${escapedVal}"`);
    }

    if (tag === 'svg') {
      if (!keptAttrs.some(a => a.startsWith('viewBox='))) {
        keptAttrs.push('viewBox="0 0 560 280"');
      }
      if (!keptAttrs.some(a => a.startsWith('xmlns='))) {
        keptAttrs.push('xmlns="http://www.w3.org/2000/svg"');
      }
    }

    const attrJoined = keptAttrs.length > 0 ? ` ${keptAttrs.join(' ')}` : '';
    return `<${tag}${attrJoined}${selfClosing ? ' /' : ''}>`;
  });

  if (!/<svg\b/i.test(clean) || !/<\/svg>\s*$/i.test(clean)) {
    return '';
  }
  return clean;
}

/**
 * Deterministic SVG fallback diagram so every engineering lesson renders a crisp
 * annotated vector sketch even if an LLM omits or mangles `<svg>`.
 */
export function buildFallbackEngineeringSvg(topicTitle: string, subjectName = ''): string {
  const hay = `${subjectName} ${topicTitle}`.toLowerCase();

  if (hay.includes('mohr') || hay.includes('principal stress')) {
    return sanitizeSvgMarkup(`<svg viewBox="0 0 520 260" xmlns="http://www.w3.org/2000/svg">
      <line x1="40" y1="130" x2="480" y2="130" stroke="#64748b" stroke-width="1.5" />
      <line x1="150" y1="20" x2="150" y2="240" stroke="#64748b" stroke-width="1.5" />
      <text x="455" y="122" fill="#94a3b8" font-size="12">σ (MPa)</text>
      <text x="158" y="34" fill="#94a3b8" font-size="12">τ (MPa)</text>
      <circle cx="290" cy="130" r="85" fill="none" stroke="#38bdf8" stroke-width="2.5" id="mohr-circle" />
      <circle cx="290" cy="130" r="4" fill="#fbbf24" id="mohr-center" />
      <line x1="230" y1="68" x2="350" y2="192" stroke="#f472b6" stroke-width="2" stroke-dasharray="4 3" id="mohr-diam" />
      <circle cx="375" cy="130" r="4.5" fill="#10b981" id="sigma-1" />
      <circle cx="205" cy="130" r="4.5" fill="#f97316" id="sigma-2" />
      <text x="295" y="146" fill="#fbbf24" font-size="11">C = (σx+σy)/2</text>
      <text x="380" y="122" fill="#10b981" font-size="11">σ₁ (max)</text>
      <text x="172" y="122" fill="#f97316" font-size="11">σ₂ (min)</text>
      <text x="275" y="40" fill="#38bdf8" font-size="11">R = τmax</text>
    </svg>`);
  }

  if (hay.includes('beam') || hay.includes('bending') || hay.includes('sfd') || hay.includes('bmd') || hay.includes('shear')) {
    return sanitizeSvgMarkup(`<svg viewBox="0 0 520 260" xmlns="http://www.w3.org/2000/svg">
      <line x1="80" y1="95" x2="440" y2="95" stroke="#e2e8f0" stroke-width="6" id="beam-axis" />
      <polygon points="80,98 66,124 94,124" fill="#38bdf8" id="support-a" />
      <polygon points="440,98 426,124 454,124" fill="#38bdf8" id="support-b" />
      <line x1="260" y1="30" x2="260" y2="85" stroke="#fbbf24" stroke-width="3" id="point-load" />
      <polygon points="260,92 254,78 266,78" fill="#fbbf24" />
      <text x="242" y="24" fill="#fbbf24" font-size="12" font-weight="bold">Load W</text>
      <text x="68" y="142" fill="#38bdf8" font-size="11">RA = W/2</text>
      <text x="415" y="142" fill="#38bdf8" font-size="11">RB = W/2</text>
      <polyline points="80,210 260,165 440,210" fill="rgba(16,185,129,0.18)" stroke="#10b981" stroke-width="2" id="bmd-curve" />
      <line x1="80" y1="210" x2="440" y2="210" stroke="#64748b" stroke-width="1" stroke-dasharray="3 3" />
      <text x="220" y="232" fill="#10b981" font-size="11">Bending Moment Mmax = W·L / 4</text>
    </svg>`);
  }

  if (hay.includes('cycle') || hay.includes('carnot') || hay.includes('rankine') || hay.includes('otto') || hay.includes('entropy') || hay.includes('thermo')) {
    return sanitizeSvgMarkup(`<svg viewBox="0 0 520 260" xmlns="http://www.w3.org/2000/svg">
      <line x1="70" y1="220" x2="460" y2="220" stroke="#64748b" stroke-width="1.5" />
      <line x1="70" y1="30" x2="70" y2="220" stroke="#64748b" stroke-width="1.5" />
      <text x="445" y="238" fill="#94a3b8" font-size="12">Volume V</text>
      <text x="36" y="42" fill="#94a3b8" font-size="12">P</text>
      <path d="M 130 68 Q 200 100 280 112 L 380 185 Q 260 155 170 140 Z" fill="rgba(56,189,248,0.16)" stroke="#38bdf8" stroke-width="2.5" id="pv-loop" />
      <circle cx="130" cy="68" r="4" fill="#fbbf24" id="state-1" />
      <circle cx="280" cy="112" r="4" fill="#10b981" id="state-2" />
      <circle cx="380" cy="185" r="4" fill="#f97316" id="state-3" />
      <circle cx="170" cy="140" r="4" fill="#a78bfa" id="state-4" />
      <text x="115" y="58" fill="#fbbf24" font-size="11">1 (TH)</text>
      <text x="285" y="106" fill="#10b981" font-size="11">2</text>
      <text x="386" y="190" fill="#f97316" font-size="11">3 (TL)</text>
      <text x="148" y="156" fill="#a78bfa" font-size="11">4</text>
      <text x="200" y="142" fill="#e2e8f0" font-size="11">Wnet = ∮ P dV</text>
    </svg>`);
  }

  return sanitizeSvgMarkup(`<svg viewBox="0 0 520 240" xmlns="http://www.w3.org/2000/svg">
    <rect x="65" y="70" width="150" height="86" rx="8" fill="rgba(56,189,248,0.14)" stroke="#38bdf8" stroke-width="2" id="control-body" />
    <text x="95" y="110" fill="#e2e8f0" font-size="12" font-weight="bold">System / Element</text>
    <text x="108" y="128" fill="#94a3b8" font-size="10.5">${topicTitle.slice(0, 26)}</text>
    <line x1="20" y1="113" x2="60" y2="113" stroke="#10b981" stroke-width="2.5" id="input-arrow" />
    <polygon points="65,113 55,107 55,119" fill="#10b981" />
    <text x="12" y="100" fill="#10b981" font-size="11">Input / Load</text>
    <line x1="218" y1="113" x2="265" y2="113" stroke="#fbbf24" stroke-width="2.5" id="output-arrow" />
    <polygon points="272,113 262,107 262,119" fill="#fbbf24" />
    <text x="225" y="100" fill="#fbbf24" font-size="11">Response</text>
    <rect x="290" y="54" width="205" height="120" rx="8" fill="rgba(16,185,129,0.08)" stroke="#10b981" stroke-width="1.5" stroke-dasharray="4 3" id="law-box" />
    <text x="305" y="80" fill="#10b981" font-size="11" font-weight="bold">Governing Balance</text>
    <text x="305" y="106" fill="#e2e8f0" font-size="11">1. Draw FBD / Control Vol.</text>
    <text x="305" y="128" fill="#e2e8f0" font-size="11">2. Convert Data to SI Units</text>
    <text x="305" y="150" fill="#e2e8f0" font-size="11">3. Solve &amp; Check Magnitude</text>
  </svg>`);
}

/**
 * Normalize & strictly sanitize an LLM or fallback WhiteboardLessonPayload so
 * renderer receives safe vector SVG markup and non-empty structured steps.
 */
export function normalizeWhiteboardLessonPayload(
  raw: any,
  ctx: {
    subjectName: string;
    unitNumber?: number | null;
    topicTitle: string;
    sourceDoc?: { documentId: number; filename: string; pages: number[] } | null;
    defaultClosingPyq?: { question: string; sourceHint?: string; marks?: number; solution: string } | null;
  },
): WhiteboardLessonPayload {
  const rawSteps = Array.isArray(raw?.steps) ? raw.steps : [];
  const steps: WhiteboardStep[] = rawSteps
    .map((s: any, idx: number): WhiteboardStep | null => {
      const title = String(s?.title || `Step ${idx + 1}`).trim();
      const narration = String(s?.narration || title).trim();
      const rawBlocks = Array.isArray(s?.boardBlocks) ? s.boardBlocks : [];
      const boardBlocks: WhiteboardBoardBlock[] = rawBlocks
        .map((b: any): WhiteboardBoardBlock | null => {
          const content = String(b?.content || '').trim();
          if (!content) return null;
          const kind =
            b?.kind === 'heading' || b?.kind === 'katex' || b?.kind === 'example_step'
              ? b.kind
              : 'note';
          return {
            kind,
            label: b?.label ? String(b.label).trim() : undefined,
            content,
          };
        })
        .filter((b: WhiteboardBoardBlock | null): b is WhiteboardBoardBlock => Boolean(b));

      if (boardBlocks.length === 0) {
        boardBlocks.push({ kind: 'note', content: narration });
      }

      let svgDiagram: WhiteboardSvgDiagram | null = null;
      if (s?.svgDiagram?.svg) {
        const sanitized = sanitizeSvgMarkup(String(s.svgDiagram.svg));
        if (sanitized) {
          svgDiagram = {
            caption: String(s.svgDiagram.caption || title).trim(),
            svg: sanitized,
            callouts: Array.isArray(s.svgDiagram.callouts)
              ? s.svgDiagram.callouts
                  .filter((c: any) => c && c.label)
                  .map((c: any) => ({
                    label: String(c.label).trim(),
                    highlightId: c.highlightId ? String(c.highlightId).replace(/[^a-zA-Z0-9_-]/g, '') : undefined,
                  }))
              : [],
          };
        }
      }

      let checkpoint = null;
      if (s?.checkpoint?.question && s?.checkpoint?.answer) {
        checkpoint = {
          question: String(s.checkpoint.question).trim(),
          options: Array.isArray(s.checkpoint.options)
            ? s.checkpoint.options.map((o: any) => String(o).trim()).filter(Boolean)
            : undefined,
          answer: String(s.checkpoint.answer).trim(),
          explanation: String(s.checkpoint.explanation || '').trim(),
        };
      }

      return {
        id: Number(s?.id) || idx + 1,
        title,
        narration,
        boardBlocks,
        svgDiagram,
        checkpoint,
      };
    })
    .filter((s: WhiteboardStep | null): s is WhiteboardStep => Boolean(s));

  if (steps.length === 0) {
    steps.push({
      id: 1,
      title: `Core Intuition: ${ctx.topicTitle}`,
      narration: `Let us understand ${ctx.topicTitle} from first principles, set up the governing equation in SI units, and verify a quick example.`,
      boardBlocks: [
        { kind: 'heading', content: ctx.topicTitle },
        { kind: 'note', content: `Subject: ${ctx.subjectName || 'Mechanical Engineering'}` },
      ],
      svgDiagram: {
        caption: `Conceptual Sketch: ${ctx.topicTitle}`,
        svg: buildFallbackEngineeringSvg(ctx.topicTitle, ctx.subjectName),
        callouts: [{ label: 'Control / Element', highlightId: 'control-body' }],
      },
      checkpoint: null,
    });
  } else if (!steps.some(s => s.svgDiagram?.svg)) {
    steps[0].svgDiagram = {
      caption: `Engineering Diagram: ${ctx.topicTitle}`,
      svg: buildFallbackEngineeringSvg(ctx.topicTitle, ctx.subjectName),
      callouts: [{ label: 'Visual Schematic', highlightId: 'law-box' }],
    };
  }

  const rawClosing = raw?.closingPyq;
  const closingPyq =
    rawClosing?.question && rawClosing?.solution
      ? {
          question: String(rawClosing.question).trim(),
          sourceHint: rawClosing.sourceHint ? String(rawClosing.sourceHint).trim() : undefined,
          marks: rawClosing.marks ? Number(rawClosing.marks) : undefined,
          solution: String(rawClosing.solution).trim(),
        }
      : ctx.defaultClosingPyq ?? null;

  return {
    title: String(raw?.title || `${ctx.topicTitle} — Live Board Lesson`).trim(),
    subjectName: String(raw?.subjectName || ctx.subjectName || 'Mechanical Engineering').trim(),
    unitNumber: raw?.unitNumber ?? ctx.unitNumber ?? null,
    topicTitle: String(raw?.topicTitle || ctx.topicTitle).trim(),
    sourceDoc: ctx.sourceDoc ?? null,
    steps,
    closingPyq,
  };
}

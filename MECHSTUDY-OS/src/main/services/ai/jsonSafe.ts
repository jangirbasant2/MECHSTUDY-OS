const LATEX_ESCAPE_PREFIXES = new Set([
  // \f...
  'frac', 'forall', 'flat', 'frown',
  // \t...
  'theta', 'vartheta', 'text', 'textbf', 'textit', 'textrm', 'times', 'tau',
  'tan', 'tanh', 'to', 'tilde', 'triangle', 'triangledown', 'therefore', 'top', 'tfrac',
  // \r...
  'rho', 'varrho', 'right', 'rightarrow', 'Rightarrow', 'rangle', 'rceil', 'rfloor', 'rm', 'Re',
  // \b...
  'beta', 'bar', 'begin', 'binom', 'boldsymbol', 'bullet', 'bot', 'bf', 'big', 'Big', 'bigg', 'bmod', 'box',
  // \n...
  'nu', 'neq', 'ne', 'nabla', 'not', 'neg', 'norm', 'natural', 'ncong', 'ni', 'nwarrow',
]);

/**
 * Repair invalid JSON escape sequences (commonly emitted when LLMs include raw LaTeX
 * like `\frac`, `\sigma`, `\alpha`, `\theta` inside JSON string literals) and literal
 * control characters or trailing commas.
 */
export function repairGeminiJson(input: string): string {
  let out = '';
  let inString = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (!inString) {
      if (ch === '"') {
        inString = true;
        out += ch;
        i += 1;
        continue;
      }
      // Strip structural ellipsis (`...`) or JSON5 comments emitted by some models outside strings
      if (ch === '.' && input.slice(i, i + 3) === '...') {
        i += 3;
        continue;
      }
      if (ch === '/' && input[i + 1] === '/') {
        const nl = input.indexOf('\n', i + 2);
        i = nl === -1 ? input.length : nl;
        continue;
      }
      // Strip trailing commas before closing } or ]
      if (ch === ',') {
        let j = i + 1;
        while (j < input.length && (/\s/.test(input[j]) || input.slice(j, j + 3) === '...')) {
          j += input.slice(j, j + 3) === '...' ? 3 : 1;
        }
        if (input[j] === '}' || input[j] === ']') {
          i += 1;
          continue;
        }
      }
      out += ch;
      // Insert missing comma when model omits ',' between } / ] and next { / [ / "
      if (ch === '}' || ch === ']') {
        let j = i + 1;
        while (j < input.length && (/\s/.test(input[j]) || input.slice(j, j + 3) === '...')) {
          j += input.slice(j, j + 3) === '...' ? 3 : 1;
        }
        if (input[j] === '{' || input[j] === '[' || input[j] === '"') {
          out += ',';
        }
      }
      i += 1;
      continue;
    }

    // Inside JSON string literal
    if (ch === '"') {
      inString = false;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '\n') {
      out += '\\n';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      i += 1;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        out += '\\\\';
        i += 1;
        continue;
      }

      if (next === '"' || next === '\\' || next === '/') {
        out += '\\' + next;
        i += 2;
        continue;
      }

      if (next === 'u') {
        const hex = input.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += '\\u' + hex;
          i += 6;
          continue;
        }
        out += '\\\\u';
        i += 2;
        continue;
      }

      if (next === 'b' || next === 'f' || next === 'n' || next === 'r' || next === 't') {
        // Distinguish real JSON control escapes from LaTeX commands like \frac, \theta, \rho, \beta, \nu
        const wordMatch = input.slice(i + 1).match(/^[a-zA-Z]+/);
        const word = wordMatch ? wordMatch[0] : '';
        if (LATEX_ESCAPE_PREFIXES.has(word)) {
          out += '\\\\' + next;
          i += 2;
          continue;
        }
        out += '\\' + next;
        i += 2;
        continue;
      }

      // Any other \X is invalid JSON (e.g. \sigma, \alpha, \int, \lambda, \sqrt, \{, \}) -> escape backslash
      out += '\\\\' + next;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function unescapeLiteralNewlinesDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n(?!(?:eq|e|ewline|u|abla|ot|eg|orm|atural|cong|i|warrow)\b)/g, '\n') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map(unescapeLiteralNewlinesDeep) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = unescapeLiteralNewlinesDeep(v);
    }
    return out as T;
  }
  return value;
}

function stripBlockCommentsAndQuoteKeysOutsideStrings(input: string): string {
  // Walk text outside "..." strings in O(N) time to strip /* ... */ comments and convert JS-style
  // unquoted keys (`key:`) or single-quoted keys (`'key':`) into valid JSON keys.
  let out = '';
  let inString = false;
  let lastNonWs = '';
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < input.length) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      i = end === -1 ? input.length : end + 2;
      continue;
    }

    // Single-quoted string/key outside double quotes -> convert to double quotes
    if (ch === "'") {
      let end = i + 1;
      let inner = '';
      while (end < input.length) {
        const c = input[end];
        if (c === '\\' && end + 1 < input.length) {
          inner += c + input[end + 1];
          end += 2;
          continue;
        }
        if (c === "'") break;
        inner += c === '"' ? '\\"' : c;
        end += 1;
      }
      if (end < input.length && input[end] === "'") {
        out += `"${inner}"`;
        lastNonWs = '"';
        i = end + 1;
        continue;
      }
    }

    // Unquoted identifier key immediately after {, [, , or start/whitespace before `:`
    if (/[A-Za-z_$]/.test(ch) && (!lastNonWs || lastNonWs === '{' || lastNonWs === ',')) {
      const match = input.slice(i, i + 80).match(/^([A-Za-z_$][A-Za-z0-9_$-]*)(\s*:)/);
      if (match) {
        out += `"${match[1]}"${match[2]}`;
        lastNonWs = ':';
        i += match[0].length;
        continue;
      }
    }

    out += ch;
    if (!/\s/.test(ch)) lastNonWs = ch;
    i += 1;
  }

  return out;
}

function extractAllBalancedObjects(text: string, requireQuotedKey = false): string[] {
  const results: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (text[start] !== '{') {
      start++;
      continue;
    }
    if (requireQuotedKey) {
      const after = text.slice(start + 1).trimStart();
      if (!after.startsWith('"') && !after.startsWith("'")) {
        start++;
        continue;
      }
    }
    let depth = 0;
    let inStr = false;
    let quoteChar = '"';
    let closedAt = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === quoteChar) inStr = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = true;
        quoteChar = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (closedAt !== -1) {
      results.push(text.slice(start, closedAt + 1));
      start = closedAt + 1;
    } else {
      if (depth > 0 && text.length - start > 24) {
        results.push(text.slice(start));
      }
      break;
    }
  }
  return results;
}

function tryParseSingleCandidate<T>(candidate: string): { parsed: T; serializedLen: number; richScore: number } {
  const parseAndScore = (obj: any): { parsed: T; serializedLen: number; richScore: number } => {
    let serializedLen = 0;
    let richScore = 0;
    try {
      const serialized = JSON.stringify(obj) || '';
      serializedLen = serialized.length;
      if (/\"beats\"|\"pencil_actions\"|\"spoken_line\"|\"calculationSteps\"|\"questions\"|\"flashcards\"/.test(serialized)) {
        richScore += 10_000;
      }
      // Penalize skeleton arrays of empty objects `[ {}, {} ]` or placeholder string arrays `["beat1"]`
      if (obj && typeof obj === 'object') {
        const sheets = Array.isArray(obj.sheets) ? obj.sheets : Array.isArray(obj.segments) ? obj.segments : null;
        if (sheets && sheets.length > 0 && sheets.every((s: any) => !s || (typeof s === 'object' && Object.keys(s).length === 0))) {
          richScore -= 20_000;
        }
      }
    } catch {
      serializedLen = candidate.length;
    }
    return {
      parsed: unescapeLiteralNewlinesDeep(obj as T),
      serializedLen,
      richScore: richScore + serializedLen,
    };
  };

  try {
    return parseAndScore(JSON.parse(candidate));
  } catch {
    const normalizedKeys = stripBlockCommentsAndQuoteKeysOutsideStrings(candidate);
    const repaired = repairGeminiJson(normalizedKeys).replace(/^(\{|\[)\s*,+/, '$1');
    try {
      return parseAndScore(JSON.parse(repaired));
    } catch (finalErr: any) {
      const quotedIdx = repaired.indexOf('{"');
      if (quotedIdx > 0) {
        try {
          return parseAndScore(JSON.parse(repaired.slice(quotedIdx)));
        } catch {
          // fall through to loose quote/truncation recovery
        }
      }
      // Fallback: escape stray unescaped inner quotes like `"say "hi" ok"` and balance truncated brackets
      try {
        let loose = '';
        let inStr = false;
        for (let k = 0; k < repaired.length; k++) {
          const c = repaired[k];
          if (!inStr) {
            if (c === '"') inStr = true;
            loose += c;
          } else if (c === '\\') {
            loose += c + (repaired[k + 1] ?? '');
            k += 1;
          } else if (c === '"') {
            let peek = k + 1;
            while (peek < repaired.length && /\s/.test(repaired[peek])) peek++;
            const nx = repaired[peek];
            if (nx === undefined || nx === ',' || nx === ':' || nx === '}' || nx === ']') {
              inStr = false;
              loose += c;
            } else {
              loose += '\\"';
            }
          } else {
            loose += c;
          }
        }
        if (inStr) loose += '"';
        loose = loose.replace(/,\s*$/, '');
        const stack: string[] = [];
        let s2 = false;
        for (let k = 0; k < loose.length; k++) {
          const c = loose[k];
          if (s2) {
            if (c === '\\') k++;
            else if (c === '"') s2 = false;
          } else if (c === '"') s2 = true;
          else if (c === '{') stack.push('}');
          else if (c === '[') stack.push(']');
          else if ((c === '}' || c === ']') && stack.length > 0 && stack[stack.length - 1] === c) {
            stack.pop();
          }
        }
        if (stack.length > 0) {
          loose = loose.replace(/,\s*$/, '') + stack.reverse().join('');
        }
        return parseAndScore(JSON.parse(loose));
      } catch {
        throw new Error(finalErr?.message || 'Malformed JSON');
      }
    }
  }
}

/**
 * Parse JSON returned by Gemini / OpenRouter, stripping <think> blocks and code fences,
 * selecting the richest/final valid JSON candidate (skipping reasoning outline stubs),
 * and repairing unescaped LaTeX backslashes, comments, unquoted keys, or truncation.
 */
export function safeParseGeminiJson<T = any>(rawText: string, errorLabel = 'AI JSON response'): T {
  let cleaned = (rawText || '').trim();
  if (!cleaned) {
    throw new Error(`Empty response while parsing ${errorLabel}.`);
  }

  // Strip reasoning/think blocks emitted by reasoning models before extracting JSON
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Fast path: pure valid JSON directly
  try {
    return unescapeLiteralNewlinesDeep(JSON.parse(cleaned) as T);
  } catch {
    // proceed to multi-block extraction
  }

  const candidateSet = new Set<string>();
  const addCandidate = (s: string | null | undefined) => {
    const trimmed = String(s || '').trim();
    if (trimmed.length >= 2) candidateSet.add(trimmed);
  };

  // Prefer LAST fenced JSON block first (LLMs put drafts early, final answer last)
  const fenceMatches = Array.from(cleaned.matchAll(/```(?:json|json5)?\s*([\s\S]*?)\s*```/gi));
  for (const m of fenceMatches.reverse()) {
    if (/^\s*[\[{]/.test(m[1])) addCandidate(m[1]);
  }
  for (const m of fenceMatches) {
    addCandidate(m[1]);
  }

  // Prefer LAST top-level balanced `{...}` object in prose/reasoning
  const balancedQuoted = extractAllBalancedObjects(cleaned, true);
  for (const b of balancedQuoted.slice(-6).reverse()) addCandidate(b);

  const balancedAny = extractAllBalancedObjects(cleaned, false);
  for (const b of balancedAny.slice(-6).reverse()) addCandidate(b);

  addCandidate(cleaned.match(/\{\s*"[\s\S]*\}/)?.[0]);
  addCandidate(cleaned.match(/\{[\s\S]*\}/)?.[0]);
  addCandidate(cleaned.match(/\[[\s\S]*\]/)?.[0]);
  addCandidate(cleaned);

  let bestResult: { parsed: T; richScore: number } | null = null;
  let lastErrorMsg = 'Malformed JSON';

  for (const cand of candidateSet) {
    try {
      const res = tryParseSingleCandidate<T>(cand);
      if (!bestResult || res.richScore > bestResult.richScore) {
        bestResult = { parsed: res.parsed, richScore: res.richScore };
      }
      // Early exit once we hit a genuinely populated payload
      if (res.richScore >= 10_200) {
        return res.parsed;
      }
    } catch (err: any) {
      lastErrorMsg = err?.message || lastErrorMsg;
    }
  }

  if (bestResult) {
    return bestResult.parsed;
  }

  throw new Error(`Failed to parse ${errorLabel}: ${lastErrorMsg}`);
}

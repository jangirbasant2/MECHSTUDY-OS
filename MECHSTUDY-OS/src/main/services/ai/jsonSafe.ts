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
      // Strip trailing commas before closing } or ]
      if (ch === ',') {
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j])) j += 1;
        if (input[j] === '}' || input[j] === ']') {
          i += 1;
          continue;
        }
      }
      out += ch;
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

/**
 * Parse JSON returned by Gemini, stripping code fences and safely repairing
 * unescaped LaTeX backslashes or control characters if strict JSON.parse fails.
 */
export function safeParseGeminiJson<T = any>(rawText: string, errorLabel = 'AI JSON response'): T {
  let cleaned = (rawText || '').trim();
  if (!cleaned) {
    throw new Error(`Empty response while parsing ${errorLabel}.`);
  }

  // Strip optional markdown ```json ... ``` fences
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return unescapeLiteralNewlinesDeep(JSON.parse(cleaned) as T);
  } catch {
    // Try extracting outermost object/array
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    const arrMatch = cleaned.match(/\[[\s\S]*\]/);
    const candidate = objMatch
      ? objMatch[0]
      : arrMatch
      ? arrMatch[0]
      : cleaned;

    try {
      return unescapeLiteralNewlinesDeep(JSON.parse(candidate) as T);
    } catch {
      const repaired = repairGeminiJson(candidate);
      try {
        return unescapeLiteralNewlinesDeep(JSON.parse(repaired) as T);
      } catch (finalErr: any) {
        throw new Error(`Failed to parse ${errorLabel}: ${finalErr?.message || 'Malformed JSON'}`);
      }
    }
  }
}

/**
 * Normalize literal `\n` sequences emitted by LLMs inside JSON strings into real
 * Markdown paragraph breaks, while preserving genuine LaTeX commands starting with `\n`
 * (such as `\neq`, `\nu`, `\nabla`, `\not`, `\neg`, `\norm`, `\natural`, `\newline`).
 */
export function formatMathMarkdown(text: string): string {
  if (!text) return '';
  return text
    .replace(/\\r\\n/g, '\n\n')
    .replace(/\\n(?!(?:eq|e|ewline|u|abla|ot|eg|orm|atural|cong|i|warrow)\b)/g, '\n\n')
    .replace(/\r\n/g, '\n');
}

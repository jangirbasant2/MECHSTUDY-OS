import type { DatabaseSync } from 'node:sqlite';

export interface PageTextSchemaInfo {
  columns: Set<string>;
  ftsTable: 'fts_pages' | 'document_pages_fts' | null;
  preferredTextColumn: string;
}

/**
 * Inspect `document_pages` columns and available FTS5 virtual table at runtime
 * via `PRAGMA table_info` + `sqlite_master` so queries never fail with
 * `no such column: ocr_text` or stale FTS table names.
 */
export function inspectPageTextSchema(db: DatabaseSync): PageTextSchemaInfo {
  const cols = new Set<string>(
    (db.prepare('PRAGMA table_info(document_pages)').all() as Array<{ name: string }>).map(c => c.name),
  );

  const tables = new Set<string>(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('fts_pages', 'document_pages_fts')").all() as Array<{
        name: string;
      }>
    ).map(t => t.name),
  );

  const ftsTable: PageTextSchemaInfo['ftsTable'] = tables.has('fts_pages')
    ? 'fts_pages'
    : tables.has('document_pages_fts')
      ? 'document_pages_fts'
      : null;

  const preferredTextColumn = cols.has('text')
    ? 'text'
    : cols.has('page_text')
      ? 'page_text'
      : cols.has('text_content')
        ? 'text_content'
        : 'text';

  return { columns: cols, ftsTable, preferredTextColumn };
}

function buildTextSelectExpr(info: PageTextSchemaInfo, alias?: string): string {
  const p = alias ? `${alias}.` : '';
  const candidates = ['text', 'page_text', 'text_content', 'ocr_text'].filter(c => info.columns.has(c));
  if (candidates.length === 0) return "''";
  if (candidates.length === 1) return `COALESCE(${p}${candidates[0]}, '')`;
  return `COALESCE(${candidates.map(c => `NULLIF(TRIM(${p}${c}), '')`).join(', ')}, '')`;
}

export function getDocumentPageText(db: DatabaseSync, documentId: number, page: number): string {
  const info = inspectPageTextSchema(db);
  if (info.columns.size === 0) return '';
  const expr = buildTextSelectExpr(info);
  const row = db
    .prepare(`SELECT ${expr} AS page_txt FROM document_pages WHERE document_id = ? AND page = ? LIMIT 1`)
    .get(Number(documentId), Number(page)) as { page_txt?: string } | undefined;
  return String(row?.page_txt || '').trim();
}

export function queryDocumentTopicPages(
  db: DatabaseSync,
  documentId: number,
  terms: string[],
  limit = 5,
): Array<{ page: number; text: string }> {
  const info = inspectPageTextSchema(db);
  if (info.columns.size === 0) return [];

  const exprDp = buildTextSelectExpr(info, 'dp');
  const exprPlain = buildTextSelectExpr(info);
  const cleanTerms = terms
    .map(t => String(t || '').toLowerCase().replace(/[^a-z0-9_]/g, '').trim())
    .filter(t => t.length > 2)
    .slice(0, 6);

  if (cleanTerms.length > 0 && info.ftsTable === 'fts_pages') {
    try {
      const ftsQuery = cleanTerms.map(t => `"${t}"*`).join(' OR ');
      const rows = db
        .prepare(
          `SELECT f.page AS page, ${exprDp} AS text
           FROM fts_pages f
           JOIN document_pages dp ON dp.document_id = f.document_id AND dp.page = f.page
           WHERE f.document_id = ? AND fts_pages MATCH ?
           LIMIT ?`,
        )
        .all(Number(documentId), ftsQuery, Number(limit)) as Array<{ page: number; text: string }>;
      if (rows.length > 0) return rows;
    } catch {
      // fall back cleanly below
    }
  }

  if (cleanTerms.length > 0) {
    try {
      const likeConds = cleanTerms.slice(0, 3).map(() => `LOWER(${exprPlain}) LIKE ?`).join(' OR ');
      const likeParams = cleanTerms.slice(0, 3).map(t => `%${t}%`);
      const likeRows = db
        .prepare(
          `SELECT page, ${exprPlain} AS text
           FROM document_pages
           WHERE document_id = ? AND (${likeConds})
           ORDER BY page ASC
           LIMIT ?`,
        )
        .all(Number(documentId), ...likeParams, Number(limit)) as Array<{ page: number; text: string }>;
      if (likeRows.length > 0) return likeRows;
    } catch {
      // fall back cleanly below
    }
  }

  return db
    .prepare(
      `SELECT page, ${exprPlain} AS text
       FROM document_pages
       WHERE document_id = ?
         AND LENGTH(TRIM(${exprPlain})) > 20
       ORDER BY page ASC
       LIMIT ?`,
    )
    .all(Number(documentId), Number(limit)) as Array<{ page: number; text: string }>;
}

import { all, get } from '../../db';
import { search } from '../search';
import { checkDocumentLock } from '../library';
import {
  parseLibraryQueryIntent,
  classifyNoteType,
  docMatchesSubjectKey,
  isDocExcludedBySubjects,
  SUBJECT_ALIAS_MAP,
} from './libraryRetrieval';
import type { AiCitation } from '../../../shared/types';

export interface RagResult {
  citations: AiCitation[];
  contextBlock: string;
}

export interface SyllabusEntityMatch {
  topicId: number;
  subjectCode: string;
  subjectName: string;
  semester: number;
  unitNumber: number;
  unitTitle: string;
  topicTitle: string;
  topicDescription: string;
  examType: string;
  rank: number;
}

export function searchSyllabusEntities(query: string, limit = 5): SyllabusEntityMatch[] {
  const intent = parseLibraryQueryIntent(query);
  const terms = extractSubstantiveTerms(query);
  if (terms.length === 0) return [];

  try {
    const fq = terms.map(t => `"${t}"*`).join(' OR ');
    const rows = all<any>(`
      SELECT topic_id, subject_code, subject_name, semester, unit_number, unit_title, topic_title, topic_description, exam_type,
             bm25(fts_syllabus) as rank
      FROM fts_syllabus
      WHERE fts_syllabus MATCH ?
      ORDER BY rank
      LIMIT ?
    `, fq, limit * 3);

    const mapped = rows
      .filter(r => {
        if (r.subject_code === '3ME1-02' || r.subject_code === '4ME1-02' || /technical\s+communication/i.test(r.subject_name || '')) {
          return false;
        }
        const fakeDoc = { subject_code: r.subject_code, subject_name: r.subject_name, filename: '', rel_path: '' };
        if (isDocExcludedBySubjects(fakeDoc, intent.excludedSubjects)) return false;
        if (intent.subjectKey) {
          return docMatchesSubjectKey(fakeDoc, intent.subjectKey);
        }
        return true;
      })
      .slice(0, limit);

    return mapped.map(r => ({
      topicId: r.topic_id,
      subjectCode: r.subject_code,
      subjectName: r.subject_name,
      semester: r.semester,
      unitNumber: r.unit_number,
      unitTitle: r.unit_title,
      topicTitle: r.topic_title,
      topicDescription: r.topic_description,
      examType: r.exam_type,
      rank: r.rank,
    }));
  } catch {
    return [];
  }
}

const QUERY_STOPWORDS = new Set([
  'make', 'create', 'build', 'generate', 'prepare', 'setup',
  'plan', 'planner', 'schedule', 'timetable', 'session', 'sessions',
  'study', 'studying', 'today', 'tomorrow', 'yesterday',
  'teach', 'teaching', 'learn', 'learning', 'lecture', 'guide', 'tutorial', 'concept', 'concepts',
  'want', 'need', 'complete', 'finish', 'start', 'begin',
  'help', 'please', 'tell', 'show', 'explain', 'give', 'summarize', 'summary',
  'what', 'when', 'where', 'which', 'with', 'from', 'about',
  'have', 'this', 'that', 'these', 'those', 'will', 'would', 'should', 'could',
  'then', 'also', 'very', 'much', 'some', 'many', 'more',
  'notes', 'book', 'books', 'pdf', 'document', 'documents', 'file',
  'unit', 'units', 'chapter', 'chapters', 'topic', 'topics',
  'page', 'pages', 'question', 'questions', 'problem', 'problems', 'for', 'the', 'and', 'are'
]);

const EXTRA_RETRIEVAL_STOPWORDS = new Set([
  'detailed', 'detail', 'short', 'formula', 'quick', 'cheat', 'revision',
  'not', 'without', 'except', 'exclude', 'excluding', 'avoid', 'instead',
]);

export function extractSubstantiveTerms(query: string): string[] {
  const intent = parseLibraryQueryIntent(query);
  const clean = intent.positiveQuery.trim().toLowerCase().replace(/["'*()^:{}[\]]/g, ' ');
  const rawTerms = clean.split(/\s+/).filter(t => t.length > 2);
  const filtered = rawTerms.filter(t => !QUERY_STOPWORDS.has(t) && !EXTRA_RETRIEVAL_STOPWORDS.has(t));
  if (intent.subjectKey === 'MOS' && !filtered.some(t => t === 'solid' || t === 'solids' || t === 'strength')) {
    filtered.push(...SUBJECT_ALIAS_MAP.MOS.defaultUnit1Terms.slice(0, 2));
  }
  return filtered.length > 0 ? filtered : rawTerms;
}

export async function retrieveRagContext(
  query: string,
  maxChunks: number = 4,
  attachedDocIds?: number[]
): Promise<RagResult> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return { citations: [], contextBlock: '' };

  const citations: AiCitation[] = [];
  const contextParts: string[] = [];

  // Check if student is asking about a specific page number (e.g. "Explain page 45", "What is on p. 12?")
  const pageMatch = cleanQuery.match(/\b(?:page|p\.?)\s*(\d+)\b/i);
  const targetPage = pageMatch ? parseInt(pageMatch[1], 10) : null;

  if (targetPage !== null && attachedDocIds && attachedDocIds.length > 0) {
    for (const docId of attachedDocIds) {
      const pageData = get<{ text: string; filename: string; source: string; material_type?: string }>(`
        SELECT dp.text, dp.source, d.filename, d.material_type
        FROM document_pages dp
        JOIN documents d ON d.id = dp.document_id
        WHERE dp.document_id = ? AND dp.page = ?
      `, docId, targetPage);

      if (pageData && pageData.text.trim()) {
        const lock = checkDocumentLock(pageData);
        if (lock.isLocked) {
          citations.push({
            documentId: docId,
            filename: pageData.filename,
            page: targetPage,
            snippet: '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]',
          });
          contextParts.push(`### Source: [${pageData.filename}] Page ${targetPage} (Locked Handwritten Note)\n"""\n[Note: Content locked — Lifetime Notes Pass required to access handwritten notes excerpt.]\n"""`);
        } else {
          const snippet = pageData.text.slice(0, 1000).trim();
          citations.push({
            documentId: docId,
            filename: pageData.filename,
            page: targetPage,
            snippet: snippet.slice(0, 200) + '…',
          });
          contextParts.push(`### Source: [${pageData.filename}] Page ${targetPage} (Direct Page Retrieval - ${pageData.source})\n"""\n${snippet}\n"""`);
        }
      }
    }
  }

  // 1. Process attached documents first if present
  if (attachedDocIds && attachedDocIds.length > 0) {
    const terms = extractSubstantiveTerms(cleanQuery);

    if (terms.length > 0) {
      try {
        const placeholders = attachedDocIds.map(() => '?').join(',');
        
        // Attempt 1: AND query across substantive terms
        let fq = terms.map(t => `"${t}"*`).join(' AND ');
        let attachedHits = all<any>(`
          SELECT f.document_id, f.page, f.source,
                 snippet(fts_pages, 0, '【', '】', '…', 14) AS snip,
                 d.filename, d.material_type, dp.text, bm25(fts_pages) as rank
          FROM fts_pages f
          JOIN documents d ON d.id = f.document_id
          JOIN document_pages dp ON dp.document_id = f.document_id AND dp.page = f.page
          WHERE f.document_id IN (${placeholders}) AND fts_pages MATCH ?
          ORDER BY rank
          LIMIT ?
        `, ...attachedDocIds, fq, maxChunks);

        // Attempt 2: If AND yielded 0 hits and multiple terms exist, use OR with BM25 ranking
        if (attachedHits.length === 0 && terms.length > 1) {
          fq = terms.map(t => `"${t}"*`).join(' OR ');
          attachedHits = all<any>(`
            SELECT f.document_id, f.page, f.source,
                   snippet(fts_pages, 0, '【', '】', '…', 14) AS snip,
                   d.filename, d.material_type, dp.text, bm25(fts_pages) as rank
            FROM fts_pages f
            JOIN documents d ON d.id = f.document_id
            JOIN document_pages dp ON dp.document_id = f.document_id AND dp.page = f.page
            WHERE f.document_id IN (${placeholders}) AND fts_pages MATCH ?
            ORDER BY rank
            LIMIT ?
          `, ...attachedDocIds, fq, maxChunks);
        }

        for (const hit of attachedHits) {
          if (citations.some(c => c.documentId === hit.document_id && c.page === hit.page)) continue;
          const lock = checkDocumentLock(hit);
          const snippet = lock.isLocked
            ? '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]'
            : (hit.text || hit.snip || '').slice(0, 1200).trim();
          citations.push({
            documentId: hit.document_id,
            filename: hit.filename,
            page: hit.page,
            snippet: snippet.slice(0, 200) + '…',
          });
          if (lock.isLocked) {
            contextParts.push(`### Source: [${hit.filename}] Page ${hit.page} (Locked Handwritten Note)\n"""\n[Note: Topic matches page ${hit.page} in ${hit.filename}, but full handwritten excerpt is protected under Lifetime Notes Pass.]\n"""`);
          } else {
            contextParts.push(`### Source: [${hit.filename}] Page ${hit.page} (Attached Study Material - ${hit.source})\n"""\n${snippet}\n"""`);
          }

          // If the hit has a TOC range like "Topic 26-44" or "26 - 44"
          if (!lock.isLocked) {
            const rangeMatch = snippet.match(/(\d{1,3})\s*[-–to]+\s*(\d{1,3})/);
            if (rangeMatch) {
              const startP = parseInt(rangeMatch[1], 10);
              if (startP > 0 && startP !== hit.page) {
                const targetPages = all<any>(`
                  SELECT dp.page, dp.source, dp.text, d.filename, d.material_type
                  FROM document_pages dp
                  JOIN documents d ON d.id = dp.document_id
                  WHERE dp.document_id = ? AND dp.page >= ? AND dp.page <= ?
                  ORDER BY dp.page ASC
                  LIMIT 3
                `, hit.document_id, startP, startP + 2);

                for (const tp of targetPages) {
                  if (citations.some(c => c.documentId === hit.document_id && c.page === tp.page)) continue;
                  if (!tp.text?.trim()) continue;
                  const tpLock = checkDocumentLock(tp);
                  const pSnippet = tpLock.isLocked
                    ? '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]'
                    : tp.text.slice(0, 1200).trim();
                  citations.push({
                    documentId: hit.document_id,
                    filename: tp.filename,
                    page: tp.page,
                    snippet: pSnippet.slice(0, 200) + '…',
                  });
                  if (tpLock.isLocked) {
                    contextParts.push(`### Source: [${tp.filename}] Page ${tp.page} (Locked Handwritten Note)\n"""\n[Note: Content locked — Lifetime Notes Pass required to access handwritten notes excerpt.]\n"""`);
                  } else {
                    contextParts.push(`### Source: [${tp.filename}] Page ${tp.page} (Grounded Topic Page)\n"""\n${pSnippet}\n"""`);
                  }
                }
              }
            }
          }
        }
      } catch { /* malformed FTS query */ }
    }

    // If still no direct hit in attached docs, include sample overview pages from the attached materials
    if (contextParts.length === 0) {
      for (const docId of attachedDocIds.slice(0, 2)) {
        const samplePages = all<any>(`
          SELECT dp.page, dp.source, dp.text, d.filename, d.material_type
          FROM document_pages dp
          JOIN documents d ON d.id = dp.document_id
          WHERE dp.document_id = ? AND LENGTH(TRIM(dp.text)) > 50
          ORDER BY dp.page ASC
          LIMIT 2
        `, docId);

        for (const sp of samplePages) {
          if (citations.some(c => c.documentId === docId && c.page === sp.page)) continue;
          const spLock = checkDocumentLock(sp);
          const snippet = spLock.isLocked
            ? '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]'
            : sp.text.slice(0, 800).trim();
          citations.push({
            documentId: docId,
            filename: sp.filename,
            page: sp.page,
            snippet: snippet.slice(0, 200) + '…',
          });
          if (spLock.isLocked) {
            contextParts.push(`### Source: [${sp.filename}] Page ${sp.page} (Locked Handwritten Note)\n"""\n[Note: Content locked — Lifetime Notes Pass required to access handwritten notes excerpt.]\n"""`);
          } else {
            contextParts.push(`### Source: [${sp.filename}] Page ${sp.page} (Attached Document Overview - ${sp.source})\n"""\n${snippet}\n"""`);
          }
        }
      }
    }
  }

  // 2. Global search if more context needed
  const ragIntent = parseLibraryQueryIntent(cleanQuery);
  if (contextParts.length < maxChunks) {
    const remaining = maxChunks - contextParts.length;
    const ftsInput = ragIntent.positiveQuery || cleanQuery;
    const hits = search(ftsInput, remaining * 4);
    const pageHits = hits.filter(h => h.kind === 'page' && h.documentId && h.page);
    const noteHits = hits.filter(h => h.kind === 'note' && h.snippet);

    for (const hit of pageHits) {
      if (contextParts.length >= maxChunks) break;
      if (!hit.documentId || !hit.page) continue;
      if (citations.some(c => c.documentId === hit.documentId && c.page === hit.page)) continue;

      const pageData = get<{
        text: string; filename: string; rel_path?: string; page_count?: number;
        source: string; material_type?: string; subject_code?: string; subject_name?: string;
      }>(`
        SELECT dp.text, dp.source, d.filename, d.rel_path, d.page_count, d.material_type,
               COALESCE(d.subject_code, s.code) AS subject_code, s.name AS subject_name
        FROM document_pages dp
        JOIN documents d ON d.id = dp.document_id
        LEFT JOIN subjects s ON s.id = d.subject_id
        WHERE dp.document_id = ? AND dp.page = ?
      `, hit.documentId, hit.page);

      if (pageData) {
        if (pageData.page_count && pageData.page_count > 0 && hit.page > pageData.page_count) continue;
        if (isDocExcludedBySubjects(pageData, ragIntent.excludedSubjects)) continue;
        if (ragIntent.subjectKey && !docMatchesSubjectKey(pageData, ragIntent.subjectKey)) continue;
        const noteType = classifyNoteType(pageData);
        if (ragIntent.excludedNoteTypes.includes(noteType)) continue;
        if (ragIntent.preferredNoteType === 'detailed' && noteType === 'short') continue;
      }

      const pageLock = checkDocumentLock(pageData || { filename: hit.title });
      const fullText = pageData?.text || hit.snippet || '';
      const trimmedSnippet = pageLock.isLocked
        ? '[🔒 Content locked — Lifetime Notes Pass required to view excerpt]'
        : fullText.slice(0, 800).trim();

      citations.push({
        documentId: hit.documentId,
        filename: hit.title || pageData?.filename || 'Document',
        page: hit.page,
        snippet: trimmedSnippet.slice(0, 200) + '…',
      });

      if (pageLock.isLocked) {
        contextParts.push(`### Source: [${hit.title || pageData?.filename}] Page ${hit.page} (Locked Handwritten Note)\n"""\n[Note: Content locked — Lifetime Notes Pass required to access handwritten notes excerpt.]\n"""`);
      } else {
        contextParts.push(`### Source: [${hit.title || pageData?.filename}] Page ${hit.page} (${hit.source || 'Library'})\n"""\n${trimmedSnippet}\n"""`);
      }
    }

    // Process personal note hits
    for (const hit of noteHits.slice(0, 2)) {
      if (!hit.snippet) continue;
      citations.push({
        documentId: 0,
        filename: hit.subtitle || 'Personal Note',
        page: 1,
        snippet: hit.snippet.slice(0, 200),
      });
      contextParts.push(`### Source: ${hit.title} (${hit.subtitle || 'Personal Note'})\n"""\n${hit.snippet}\n"""`);
    }
  }

  // 3. Search curriculum entities to ground response with official syllabus mapping
  const syllabusMatches = searchSyllabusEntities(cleanQuery, 3);
  let syllabusGroundingBlock = '';
  if (syllabusMatches.length > 0) {
    syllabusGroundingBlock = `\n[OFFICIAL SYLLABUS GROUNDING & CURRICULUM MATCHES]\n` +
      syllabusMatches.map(m => {
        const semStr = m.semester > 0 ? `Sem ${m.semester} · ` : '';
        const unitStr = m.unitNumber > 0 ? `Unit ${m.unitNumber}: ${m.unitTitle}` : m.unitTitle;
        return `- [${m.examType} · ${semStr}${m.subjectCode} ${m.subjectName}] ${unitStr} -> Topic: "${m.topicTitle}"`;
      }).join('\n') + `\nAlways anchor your technical explanations to these official curriculum topics and unit objectives.`;
  }

  if (contextParts.length === 0 && !syllabusGroundingBlock) {
    return { citations: [], contextBlock: '' };
  }

  let contextBlock = '';
  if (contextParts.length > 0) {
    contextBlock += `\n[VERIFIED RETRIEVED STUDY MATERIALS & NOTES]\nUse the following extracted study materials to answer the student's question accurately. Attribute information to the respective document and page number where appropriate. If the context does not contain the answer, rely on your engineering knowledge but clarify that it is not explicitly from the notes.\n\n` +
      contextParts.join('\n\n');
  }

  if (syllabusGroundingBlock) {
    contextBlock = contextBlock ? (contextBlock + '\n\n' + syllabusGroundingBlock) : syllabusGroundingBlock;
  }

  return { citations, contextBlock };
}

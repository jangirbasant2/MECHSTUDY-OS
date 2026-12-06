import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from '../../src/main/db/schema.ts';
import {
  classifyNoteType,
  parseLibraryQueryIntent,
  searchGroundedLibraryDocuments,
} from '../../src/main/services/ai/libraryRetrieval.ts';

function seedRetrievalTestDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of MIGRATIONS) {
    db.exec(m.sql);
  }

  db.prepare("INSERT INTO syllabus_versions (id, name, exam_type) VALUES (1, 'RTU 2026', 'RTU')").run();
  db.prepare("INSERT INTO subjects (id, version_id, code, name, semester) VALUES (10, 1, '3ME3-04', 'Engineering Mechanics', 3)").run();
  db.prepare("INSERT INTO subjects (id, version_id, code, name, semester) VALUES (11, 1, '3ME4-07', 'Mechanics of Solids', 3)").run();
  db.prepare("INSERT INTO subjects (id, version_id, code, name, semester) VALUES (12, 1, '3ME2-01', 'Advance Engineering Mathematics-I', 3)").run();
  db.prepare("INSERT INTO subjects (id, version_id, code, name, semester) VALUES (13, 1, '3ME1-02', 'Technical Communication', 3)").run();
  db.prepare("INSERT INTO subjects (id, version_id, code, name, semester) VALUES (14, 1, '4ME4-05', 'Fluid Mechanics', 4)").run();

  db.prepare("INSERT INTO units (id, subject_id, number, title) VALUES (100, 11, 1, 'Simple Stresses and Strains')").run();
  db.prepare("INSERT INTO topics (id, unit_id, title) VALUES (1000, 100, 'Hookes Law and Elastic Constants')").run();
  db.prepare("INSERT INTO topics (id, unit_id, title) VALUES (1001, 100, 'Thermal Stresses and Compound Bars')").run();

  db.prepare("INSERT INTO units (id, subject_id, number, title) VALUES (200, 10, 1, 'Statics of Coplanar Force Systems')").run();

  // Engineering Mechanics PDF (must NEVER appear for MOS/SOM queries!)
  db.prepare(`
    INSERT INTO documents (id, path, rel_path, filename, page_count, has_text_layer, material_type, subject_id, subject_code)
    VALUES (1, 'C:/notes/em.pdf', '3ME3-04 Engineering Mechanics/MADE-EASY-EM.pdf', 'MADE-EASY-EM.pdf', 110, 1, 'notes', 10, '3ME3-04')
  `).run();

  // Short notes PDF for Mechanical/MOS (must be excluded when detailed notes requested!)
  db.prepare(`
    INSERT INTO documents (id, path, rel_path, filename, page_count, has_text_layer, material_type, subject_id, subject_code)
    VALUES (2, 'C:/notes/som-short.pdf', 'Short Notes(s)/22.Mechanical-Short-Notes.pdf', '22.Mechanical-Short-Notes.pdf', 35, 1, 'short_notes', 11, '3ME4-07')
  `).run();

  // Detailed handwritten notes PDF for MOS/SOM
  db.prepare(`
    INSERT INTO documents (id, path, rel_path, filename, page_count, has_text_layer, material_type, subject_id, subject_code)
    VALUES (3, 'C:/notes/som-detailed.pdf', 'Strength of Materials/SOM-Handwritten-Full-Notes.pdf', 'SOM-Handwritten-Full-Notes.pdf', 140, 1, 'notes', 11, '3ME4-07')
  `).run();

  // Technical Communication PDF (strictly excluded everywhere)
  db.prepare(`
    INSERT INTO documents (id, path, rel_path, filename, page_count, has_text_layer, material_type, subject_id, subject_code)
    VALUES (4, 'C:/notes/tc.pdf', 'Technical Communication/TC.pdf', 'Technical Communication.pdf', 40, 1, 'notes', 13, '3ME1-02')
  `).run();

  // Fluid Mechanics ONLY has Short Notes (to verify honest "No detailed PDF" fallback)
  db.prepare(`
    INSERT INTO documents (id, path, rel_path, filename, page_count, has_text_layer, material_type, subject_id, subject_code)
    VALUES (5, 'C:/notes/fm-short.pdf', 'Fluid Mechanics/FM-Formula-Quick-Revision.pdf', 'FM-Formula-Quick-Revision.pdf', 18, 1, 'notes', 14, '4ME4-05')
  `).run();

  // Index FTS5 page text for MOS Detailed Notes Page 14 (within 1..140)
  db.prepare(`
    INSERT INTO document_pages (document_id, page, source, text)
    VALUES (3, 14, 'text_layer', 'Unit 1: Simple Stresses and Strains. Hookes law states stress is proportional to strain within elastic limit. Youngs modulus E and thermal stress.')
  `).run();
  db.prepare(`
    INSERT INTO fts_pages (text, document_id, page, source)
    VALUES ('Unit 1: Simple Stresses and Strains. Hookes law states stress is proportional to strain within elastic limit. Youngs modulus E and thermal stress.', 3, 14, 'text_layer')
  `).run();

  // Index page text for Engineering Mechanics so FTS5 could naively match "mechanics" unless properly filtered
  db.prepare(`
    INSERT INTO document_pages (document_id, page, source, text)
    VALUES (1, 5, 'text_layer', 'Engineering Mechanics coplanar forces Lamis theorem truss equilibrium.')
  `).run();
  db.prepare(`
    INSERT INTO fts_pages (text, document_id, page, source)
    VALUES ('Engineering Mechanics coplanar forces Lamis theorem truss equilibrium.', 1, 5, 'text_layer')
  `).run();

  return db;
}

test('classifyNoteType deterministically distinguishes detailed, short, pyq, and syllabus PDFs', () => {
  assert.equal(classifyNoteType({ filename: '22.Mechanical-Short-Notes.pdf', rel_path: 'Short Notes(s)/22.Mechanical-Short-Notes.pdf' }), 'short');
  assert.equal(classifyNoteType({ filename: 'FM-Formula-Quick-Revision.pdf', rel_path: 'Fluid Mechanics/' }), 'short');
  assert.equal(classifyNoteType({ filename: 'SOM-Handwritten-Full-Notes.pdf', rel_path: 'Strength of Materials/', material_type: 'notes' }), 'detailed');
  assert.equal(classifyNoteType({ filename: 'GATE-ME-2024-PYQ-Paper.pdf', rel_path: 'PYQs/' }), 'pyq');
  assert.equal(classifyNoteType({ filename: 'RTU-Syllabus-2026.pdf', rel_path: '/' }), 'syllabus');
});

test('Query "give me detailed notes of unit 1 for mos not short notes" returns ONLY detailed MOS PDFs with grounded FTS5 pages', () => {
  const db = seedRetrievalTestDb();
  const res = searchGroundedLibraryDocuments(db, 'give me detailed notes of unit 1 for mos not short notes');

  assert.equal(res.intent.subjectKey, 'MOS');
  assert.equal(res.intent.preferredNoteType, 'detailed');
  assert.ok(res.intent.excludedNoteTypes.includes('short'));
  assert.equal(res.subject?.code, '3ME4-07');
  assert.equal(res.unit?.title, 'Simple Stresses and Strains');

  // Must ONLY return detailed MOS PDF (#3), excluding Short Notes (#2) and Engineering Mechanics (#1) and Tech Comm (#4)
  assert.equal(res.documents.length, 1);
  assert.equal(res.documents[0].id, 3);
  assert.equal(res.documents[0].filename, 'SOM-Handwritten-Full-Notes.pdf');
  assert.equal(res.documents[0].note_type, 'detailed');

  // Must ground page number directly in FTS5 hit (Page 14 within 1..140)
  assert.equal(res.documents[0].recommended_page, 14);
  assert.ok(res.documents[0].recommended_page >= 1 && res.documents[0].recommended_page <= res.documents[0].page_count);
  assert.ok(res.documents[0].verified_pages.some(vp => vp.page === 14));
  assert.equal(res.documents[0].clickable_link, 'mechstudy://open-doc?id=3&page=14');
});

test('Query "you gave me mechanics, I want MOS" excludes Engineering Mechanics (3ME3-04) and resolves strictly to MOS', () => {
  const db = seedRetrievalTestDb();
  const intent = parseLibraryQueryIntent('you gave me mechanics, I want MOS');
  assert.ok(intent.excludedSubjects.includes('EM'));
  assert.equal(intent.subjectKey, 'MOS');

  const res = searchGroundedLibraryDocuments(db, 'you gave me mechanics, I want MOS');
  assert.equal(res.subject?.code, '3ME4-07');
  assert.ok(res.documents.length >= 1);
  assert.ok(res.documents.every(d => d.subject_code === '3ME4-07' && d.id !== 1 && d.id !== 4));
});

test('Requesting detailed notes when only Short Notes exist returns honest missingDetailedMessage without disguising short notes', () => {
  const db = seedRetrievalTestDb();
  const res = searchGroundedLibraryDocuments(db, 'give me detailed notes for fluid mechanics');

  assert.equal(res.subject?.name, 'Fluid Mechanics');
  assert.equal(res.documents.length, 0);
  assert.equal(res.missingDetailedMessage, 'No detailed PDF for Fluid Mechanics was found in your library.');

  // Unindexed short note in fallback alternatives links to Page 1 cleanly and stays labeled 'short'
  assert.equal(res.alternativeDocuments.length, 1);
  assert.equal(res.alternativeDocuments[0].id, 5);
  assert.equal(res.alternativeDocuments[0].note_type, 'short');
  assert.equal(res.alternativeDocuments[0].recommended_page, 1);
});

import React, { useState, useEffect, useCallback } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {
  Layers, RotateCw, Sparkles, Plus, BookOpen, RefreshCw, ChevronLeft, ChevronRight,
  Zap, Download, ArrowLeft, HelpCircle, Trash2, CheckCircle2,
} from 'lucide-react';
import { api } from '../lib/api';
import { formatMathMarkdown } from '../lib/markdown';
import { useApp } from '../store';
import type {
  FlashcardDeckMode,
  FlashcardItem,
  FlashcardSubjectSheet,
} from '../../../shared/types';

function CardContent({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div className="markdown text-sm sm:text-[15px] leading-relaxed text-left max-w-2xl mx-auto space-y-2" style={{ color: 'var(--color-text)' }}>
      <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
        {formatMathMarkdown(text)}
      </ReactMarkdown>
    </div>
  );
}

export function FlashcardDeck() {
  const toast = useApp(s => s.toast);
  const activeExamMode = useApp(s => s.activeExamMode);

  const [examType, setExamType] = useState<'RTU' | 'GATE'>(activeExamMode === 'GATE' ? 'GATE' : 'RTU');
  const [semester, setSemester] = useState<number | 'ALL'>(3);
  const [sheets, setSheets] = useState<FlashcardSubjectSheet[]>([]);
  const [loadingSheets, setLoadingSheets] = useState(true);
  const [generatingSubject, setGeneratingSubject] = useState<string | null>(null);

  // Selected subject sheet + active deck mode (Concept Revision vs Question Revision)
  const [activeSubject, setActiveSubject] = useState<FlashcardSubjectSheet | null>(null);
  const [deckMode, setDeckMode] = useState<FlashcardDeckMode>('CONCEPT_REVISION');
  const [unitNumber, setUnitNumber] = useState<number | 'ALL'>('ALL');
  const [dueOnly, setDueOnly] = useState(false);

  const [cards, setCards] = useState<FlashcardItem[]>([]);
  const [loadingCards, setLoadingCards] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);
  const [reviewedInSession, setReviewedInSession] = useState(0);
  const [sessionXpEarned, setSessionXpEarned] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [exportingAnki, setExportingAnki] = useState(false);
  const [generatingAll, setGeneratingAll] = useState(false);
  const autoSeededRef = React.useRef<Set<string>>(new Set());

  // Sync Flashcard examType whenever global activeExamMode changes
  useEffect(() => {
    const nextType = activeExamMode === 'GATE' ? 'GATE' : 'RTU';
    setExamType(nextType);
    setSemester(nextType === 'RTU' ? 3 : 'ALL');
    setActiveSubject(null);
  }, [activeExamMode]);

  // Modal for creating custom flashcard
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newFront, setNewFront] = useState('');
  const [newBack, setNewBack] = useState('');
  const [newSubject, setNewSubject] = useState('');
  const [newDeckMode, setNewDeckMode] = useState<FlashcardDeckMode>('CONCEPT_REVISION');
  const [newUnit, setNewUnit] = useState<number>(1);

  const loadSheets = useCallback(async () => {
    setLoadingSheets(true);
    try {
      const list = await api.flashcards.subjectSheets({
        examType,
        semester: examType === 'RTU' && semester !== 'ALL' ? semester : undefined,
      });
      setSheets(list);
      // Keep activeSubject counts refreshed if inside a sheet
      setActiveSubject(prev => {
        if (!prev) return null;
        return list.find(s => s.subjectName === prev.subjectName) || prev;
      });
    } catch (e: any) {
      toast(`Failed to load subject sheets: ${e?.message}`, 'error');
    } finally {
      setLoadingSheets(false);
    }
  }, [examType, semester, toast]);

  useEffect(() => {
    void loadSheets();
  }, [loadSheets]);

  // Auto-populate offline starter Concept + Question sheets when an exam view has zero saved cards
  useEffect(() => {
    if (loadingSheets || activeSubject || sheets.length === 0) return;
    const scopeKey = `${examType}_${semester}`;
    if (autoSeededRef.current.has(scopeKey)) return;
    const allEmpty = sheets.every(s => s.conceptCount === 0 && s.questionCount === 0);
    if (!allEmpty) return;

    autoSeededRef.current.add(scopeKey);
    void (async () => {
      setGeneratingAll(true);
      try {
        for (const s of sheets) {
          await api.flashcards.generateSubjectSheets({
            examType,
            semester: examType === 'RTU' && s.semester ? s.semester : undefined,
            subjectName: s.subjectName,
            useAi: false,
          });
        }
        await loadSheets();
      } catch {
        // Non-fatal
      } finally {
        setGeneratingAll(false);
      }
    })();
  }, [loadingSheets, activeSubject, sheets, examType, semester, loadSheets]);

  const handleGenerateAllVisibleSheets = async (useAi = false) => {
    if (sheets.length === 0) return;
    setGeneratingAll(true);
    let totalCreated = 0;
    try {
      for (const s of sheets) {
        const res = await api.flashcards.generateSubjectSheets({
          examType,
          semester: examType === 'RTU' && s.semester ? s.semester : undefined,
          subjectName: s.subjectName,
          useAi,
        });
        totalCreated += res.totalCreated;
      }
      toast(`Saved ${totalCreated} Concept & Question revision cards across ${sheets.length} subjects!`, 'success');
      await loadSheets();
    } catch (e: any) {
      toast(`Could not generate all sheets: ${e?.message}`, 'error');
    } finally {
      setGeneratingAll(false);
    }
  };

  const loadCards = useCallback(async () => {
    if (!activeSubject) return;
    setLoadingCards(true);
    try {
      const data = await api.flashcards.list({
        examType,
        semester: examType === 'RTU' && activeSubject.semester ? activeSubject.semester : undefined,
        subjectName: activeSubject.subjectName,
        deckMode,
        unitNumber: unitNumber !== 'ALL' ? unitNumber : undefined,
        dueOnly: dueOnly || undefined,
      });
      setCards(data);
      setCurrentIndex(0);
      setIsFlipped(false);
    } catch (e: any) {
      toast(`Failed to load cards: ${e?.message}`, 'error');
    } finally {
      setLoadingCards(false);
    }
  }, [activeSubject, examType, deckMode, unitNumber, dueOnly, toast]);

  useEffect(() => {
    void loadCards();
  }, [loadCards]);

  // Keyboard navigation inside active deck
  useEffect(() => {
    if (!activeSubject || createModalOpen || cards.length === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        setIsFlipped(v => !v);
      } else if (e.key === 'ArrowRight') {
        setIsFlipped(false);
        setCurrentIndex(i => (i + 1) % cards.length);
      } else if (e.key === 'ArrowLeft') {
        setIsFlipped(false);
        setCurrentIndex(i => (i - 1 + cards.length) % cards.length);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSubject, createModalOpen, cards.length]);

  const handleGenerateSubjectSheets = async (
    sheet: FlashcardSubjectSheet,
    openAfter = true,
    preferredDeck: FlashcardDeckMode = 'CONCEPT_REVISION'
  ) => {
    setGeneratingSubject(sheet.subjectName);
    try {
      const res = await api.flashcards.generateSubjectSheets({
        examType,
        semester: examType === 'RTU' && sheet.semester ? sheet.semester : undefined,
        subjectName: sheet.subjectName,
        unitNumber: unitNumber !== 'ALL' ? unitNumber : undefined,
        useAi: true,
      });
      toast(
        `Saved ${res.conceptCreated} concept & ${res.questionCreated} question revision cards for ${sheet.subjectName}!`,
        'success'
      );
      await loadSheets();
      if (openAfter) {
        setActiveSubject(sheet);
        setDeckMode(preferredDeck);
        setUnitNumber('ALL');
      } else {
        await loadCards();
      }
    } catch (e: any) {
      toast(`Could not generate sheets: ${e?.message}`, 'error');
    } finally {
      setGeneratingSubject(null);
    }
  };

  const handleOpenSheet = async (sheet: FlashcardSubjectSheet, mode: FlashcardDeckMode = 'CONCEPT_REVISION') => {
    setActiveSubject(sheet);
    setDeckMode(mode);
    setUnitNumber('ALL');
    setDueOnly(false);
    // If the sheet has no cards saved yet, generate & save both Concept + Question decks automatically
    if (sheet.conceptCount === 0 && sheet.questionCount === 0) {
      await handleGenerateSubjectSheets(sheet, true, mode);
    }
  };

  const handleRate = async (rating: 'again' | 'hard' | 'good' | 'easy') => {
    const currentCard = cards[currentIndex];
    if (!currentCard) return;

    try {
      await api.flashcards.review(currentCard.id, rating);
      const newReviewed = reviewedInSession + 1;
      setReviewedInSession(newReviewed);

      if (newReviewed % 10 === 0) {
        const res = await api.flashcards.completeSession(newReviewed);
        if (res.xpAwarded > 0) {
          setSessionXpEarned(prev => prev + res.xpAwarded);
          toast('Milestone! +10 XP awarded for 10 cards reviewed!', 'success');
        }
      }

      setIsFlipped(false);
      if (currentIndex < cards.length - 1) {
        setCurrentIndex(currentIndex + 1);
      } else {
        toast('Finished reviewing this deck!', 'success');
        await loadSheets();
        await loadCards();
      }
    } catch (e: any) {
      toast(`Failed to record review: ${e?.message}`, 'error');
    }
  };

  const handleDeleteCard = async (card: FlashcardItem) => {
    try {
      await api.flashcards.delete(card.id);
      toast('Flashcard removed', 'info');
      await loadSheets();
      await loadCards();
    } catch (e: any) {
      toast(`Failed to delete card: ${e?.message}`, 'error');
    }
  };

  const handleSyncDecks = async () => {
    setSyncing(true);
    try {
      const [fromMistakes, fromWeak] = await Promise.all([
        api.flashcards.syncMistakes(),
        api.flashcards.syncWeakTopics(),
      ]);
      toast(`Synced ${fromMistakes} mistake cards & ${fromWeak} weak-topic question cards!`, 'success');
      await loadSheets();
      if (activeSubject) await loadCards();
    } catch (e: any) {
      toast(`Sync failed: ${e?.message}`, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const handleExportAnki = async () => {
    if (!activeSubject) return;
    setExportingAnki(true);
    try {
      const defaultName = `MECHSTUDY_${activeSubject.subjectName.replace(/[^a-z0-9]+/gi, '_')}_${deckMode}.tsv`;
      const savePath = await api.flashcards.pickAnkiPath(defaultName);
      if (!savePath) return;

      const res = await api.flashcards.exportAnki({
        examType,
        semester: examType === 'RTU' && activeSubject.semester ? activeSubject.semester : undefined,
        subjectName: activeSubject.subjectName,
        unitNumber: unitNumber !== 'ALL' ? unitNumber : undefined,
        deckMode,
        outPath: savePath,
      });

      toast(`Exported ${res.cardCount} cards to Anki (.tsv)!`, 'success');
    } catch (e: any) {
      toast(`Failed to export Anki deck: ${e?.message}`, 'error');
    } finally {
      setExportingAnki(false);
    }
  };

  const handleCreateCustom = async () => {
    const subj = newSubject.trim() || activeSubject?.subjectName || sheets[0]?.subjectName || 'Engineering Thermodynamics';
    if (!newTitle.trim() || !newFront.trim() || !newBack.trim()) {
      toast('Please fill in title, front prompt, and back answer.', 'info');
      return;
    }

    try {
      await api.flashcards.create({
        source_type: newDeckMode === 'QUESTION_REVISION' ? 'SUBJECT_QUESTION' : 'CUSTOM',
        deck_mode: newDeckMode,
        title: newTitle.trim(),
        front: newFront.trim(),
        back: newBack.trim(),
        subject_name: subj,
        exam_type: examType,
        semester: examType === 'RTU' ? (activeSubject?.semester || (semester === 'ALL' ? 3 : semester)) : undefined,
        unit_number: newUnit,
      });
      toast('Saved flashcard to subject sheet!', 'success');
      setCreateModalOpen(false);
      setNewTitle('');
      setNewFront('');
      setNewBack('');
      await loadSheets();
      if (activeSubject) {
        setDeckMode(newDeckMode);
        await loadCards();
      }
    } catch (e: any) {
      toast(`Error saving card: ${e?.message}`, 'error');
    }
  };

  const currentCard = cards[currentIndex];

  return (
    <div className="space-y-5">
      {/* Top Controls Bar */}
      <div
        className="rounded-2xl border p-4 space-y-3"
        style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
              <Layers size={16} style={{ color: 'var(--color-accent)' }} />
              <span>
                {activeSubject
                  ? `${activeSubject.subjectName} — Revision Sheets`
                  : 'Subject Flashcard Sheets'}
              </span>
            </h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-muted)' }}>
              {activeSubject
                ? 'Switch between Concept & Formula Revision and Question Revision for this subject.'
                : 'Pick a subject to generate and save two decks: one for Concept Revision and one for Question Revision.'}
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {activeSubject && (
              <button
                type="button"
                onClick={() => {
                  setActiveSubject(null);
                  setCards([]);
                }}
                className="btn btn-sm"
              >
                <ArrowLeft size={13} />
                <span>All Subjects</span>
              </button>
            )}

            {!activeSubject && (
              <button
                type="button"
                disabled={generatingAll || sheets.length === 0}
                onClick={() => void handleGenerateAllVisibleSheets(false)}
                className="btn btn-sm"
                title="Generate & save Concept + Question decks for all shown subjects"
              >
                <Sparkles size={12} className={generatingAll ? 'animate-spin' : ''} />
                <span>{generatingAll ? 'Preparing Sheets…' : 'Generate All Sheets'}</span>
              </button>
            )}

            <button
              type="button"
              disabled={syncing}
              onClick={handleSyncDecks}
              className="btn btn-sm"
              title="Import saved mistakes and failed quiz items into Question Revision decks"
            >
              <RefreshCw size={12} className={syncing ? 'animate-spin' : ''} />
              <span>Sync Mistakes</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setNewSubject(activeSubject?.subjectName || sheets[0]?.subjectName || 'Engineering Thermodynamics');
                setNewDeckMode(activeSubject ? deckMode : 'CONCEPT_REVISION');
                setCreateModalOpen(true);
              }}
              className="btn btn-sm btn-primary"
            >
              <Plus size={13} />
              <span>New Card</span>
            </button>
          </div>
        </div>

        {/* Filter Row (Exam + Semester when on Subject Sheets view) */}
        {!activeSubject && (
          <div className="pt-3 border-t flex flex-wrap items-center gap-3 text-xs" style={{ borderColor: 'var(--color-border)' }}>
            <div className="flex items-center gap-1 rounded-xl border p-1" style={{ background: 'var(--color-bg)', borderColor: 'var(--color-border)' }}>
              <button
                type="button"
                onClick={() => { setExamType('RTU'); setSemester(3); }}
                className={`px-2.5 py-1 rounded-lg font-semibold transition-all ${
                  examType === 'RTU' ? 'bg-blue-600 text-white' : 'text-[var(--color-muted)]'
                }`}
              >
                RTU B.Tech
              </button>
              <button
                type="button"
                onClick={() => { setExamType('GATE'); setSemester('ALL'); }}
                className={`px-2.5 py-1 rounded-lg font-semibold transition-all ${
                  examType === 'GATE' ? 'bg-cyan-600 text-white' : 'text-[var(--color-muted)]'
                }`}
              >
                GATE ME
              </button>
            </div>

            {examType === 'RTU' && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] font-semibold" style={{ color: 'var(--color-muted)' }}>Semester:</span>
                {[3, 1, 2, 4, 5, 6, 7, 8].map(s => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSemester(s)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold border transition-all ${
                      semester === s
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'bg-[var(--color-bg)] text-[var(--color-muted)] border-[var(--color-border)] hover:text-[var(--color-text)]'
                    }`}
                  >
                    Sem {s}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setSemester('ALL')}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold border transition-all ${
                    semester === 'ALL'
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-[var(--color-bg)] text-[var(--color-muted)] border-[var(--color-border)] hover:text-[var(--color-text)]'
                  }`}
                >
                  All
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* VIEW 1: SUBJECT SHEETS GRID (One card/sheet per Subject) */}
      {!activeSubject ? (
        loadingSheets ? (
          <div className="rounded-2xl border p-10 text-center text-xs" style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}>
            <RefreshCw size={18} className="animate-spin mx-auto mb-2" style={{ color: 'var(--color-accent)' }} />
            Loading subject flashcard sheets…
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4" data-testid="flashcard-subject-sheets">
            {sheets.map(sheet => {
              const totalSaved = sheet.conceptCount + sheet.questionCount;
              const isGenerating = generatingSubject === sheet.subjectName;
              return (
                <div
                  key={`${sheet.examType}-${sheet.subjectId}`}
                  className="rounded-2xl border p-4 flex flex-col justify-between gap-4 transition-all hover:shadow-md"
                  style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {sheet.subjectCode && (
                          <span className="rounded px-1.5 py-0.5 text-[10px] font-mono font-bold bg-blue-500/10 text-blue-400 border border-blue-500/20">
                            {sheet.subjectCode}
                          </span>
                        )}
                        {Boolean(sheet.semester && sheet.semester > 0) && (
                          <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: 'var(--color-panel2)', color: 'var(--color-muted)' }}>
                            Sem {sheet.semester}
                          </span>
                        )}
                        <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--color-panel2)', color: 'var(--color-faint)' }}>
                          {sheet.unitCount} Units
                        </span>
                      </div>
                      {sheet.dueCount > 0 && (
                        <span className="rounded-full px-2 py-0.5 text-[10px] font-bold bg-amber-500/15 text-amber-400">
                          {sheet.dueCount} due
                        </span>
                      )}
                    </div>

                    <h4 className="text-[14px] font-bold leading-snug" style={{ color: 'var(--color-text)' }}>
                      {sheet.subjectName}
                    </h4>

                    {/* Dual Deck Saved Counts */}
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => void handleOpenSheet(sheet, 'CONCEPT_REVISION')}
                        className="rounded-xl border p-2.5 text-left transition-colors hover:border-[var(--color-accent)]"
                        style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)' }}
                      >
                        <div className="flex items-center gap-1 text-[10.5px] font-semibold text-sky-400">
                          <BookOpen size={12} />
                          <span>Concept Sheet</span>
                        </div>
                        <div className="mt-1 text-base font-bold tabular-nums" style={{ color: 'var(--color-text)' }}>
                          {sheet.conceptCount} <span className="text-[10px] font-normal" style={{ color: 'var(--color-muted)' }}>cards</span>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleOpenSheet(sheet, 'QUESTION_REVISION')}
                        className="rounded-xl border p-2.5 text-left transition-colors hover:border-[var(--color-accent)]"
                        style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)' }}
                      >
                        <div className="flex items-center gap-1 text-[10.5px] font-semibold text-emerald-400">
                          <HelpCircle size={12} />
                          <span>Question Sheet</span>
                        </div>
                        <div className="mt-1 text-base font-bold tabular-nums" style={{ color: 'var(--color-text)' }}>
                          {sheet.questionCount} <span className="text-[10px] font-normal" style={{ color: 'var(--color-muted)' }}>cards</span>
                        </div>
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-2 border-t" style={{ borderColor: 'var(--color-border)' }}>
                    {totalSaved > 0 ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleOpenSheet(sheet, 'CONCEPT_REVISION')}
                          className="btn btn-sm btn-primary flex-1"
                        >
                          <CheckCircle2 size={12} />
                          <span>Open Saved Sheet</span>
                        </button>
                        <button
                          type="button"
                          disabled={isGenerating}
                          onClick={() => void handleGenerateSubjectSheets(sheet, true, deckMode)}
                          className="btn btn-sm"
                          title="Generate & save additional Concept & Question cards"
                        >
                          <Sparkles size={12} className={isGenerating ? 'animate-spin' : ''} />
                          <span>{isGenerating ? 'Saving…' : 'Add More'}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isGenerating}
                        onClick={() => void handleGenerateSubjectSheets(sheet, true, 'CONCEPT_REVISION')}
                        className="btn btn-sm btn-primary w-full"
                      >
                        <Sparkles size={13} className={isGenerating ? 'animate-spin' : ''} />
                        <span>{isGenerating ? 'Generating & Saving Both Decks…' : 'Generate Concept & Question Sheets'}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        /* VIEW 2: INSIDE A SUBJECT SHEET (Concept Revision vs Question Revision Switcher) */
        <div className="space-y-4">
          {/* Dual Deck Mode Switcher + Unit Filter */}
          <div
            className="rounded-2xl border p-3.5 flex flex-wrap items-center justify-between gap-3"
            style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
          >
            <div className="flex items-center gap-1.5 rounded-xl border p-1" style={{ background: 'var(--color-bg)', borderColor: 'var(--color-border)' }}>
              <button
                type="button"
                onClick={() => setDeckMode('CONCEPT_REVISION')}
                className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all ${
                  deckMode === 'CONCEPT_REVISION'
                    ? 'bg-sky-600 text-white shadow-xs'
                    : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                }`}
              >
                <BookOpen size={13} />
                <span>Concept Revision ({activeSubject.conceptCount})</span>
              </button>
              <button
                type="button"
                onClick={() => setDeckMode('QUESTION_REVISION')}
                className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all ${
                  deckMode === 'QUESTION_REVISION'
                    ? 'bg-emerald-600 text-white shadow-xs'
                    : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
                }`}
              >
                <HelpCircle size={13} />
                <span>Question Revision ({activeSubject.questionCount})</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={unitNumber}
                onChange={e => setUnitNumber(e.target.value === 'ALL' ? 'ALL' : Number(e.target.value))}
                className="input w-auto text-xs py-1"
                aria-label="Filter by unit"
              >
                <option value="ALL">All Units</option>
                {[1, 2, 3, 4, 5].map(u => (
                  <option key={u} value={u}>Unit {u}</option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setDueOnly(v => !v)}
                className={`btn btn-sm ${dueOnly ? 'btn-primary' : ''}`}
              >
                <Zap size={12} />
                <span>{dueOnly ? 'Due Only' : 'All Saved'}</span>
              </button>

              <button
                type="button"
                disabled={generatingSubject === activeSubject.subjectName}
                onClick={() => void handleGenerateSubjectSheets(activeSubject, false, deckMode)}
                className="btn btn-sm"
              >
                <Sparkles size={12} className={generatingSubject === activeSubject.subjectName ? 'animate-spin' : ''} />
                <span>{generatingSubject === activeSubject.subjectName ? 'Generating…' : 'Generate More'}</span>
              </button>

              <button
                type="button"
                disabled={exportingAnki || cards.length === 0}
                onClick={handleExportAnki}
                className="btn btn-sm"
              >
                <Download size={12} />
                <span>Export Anki</span>
              </button>
            </div>
          </div>

          {/* Session Counter */}
          <div className="flex items-center justify-between text-xs px-1" style={{ color: 'var(--color-muted)' }}>
            <span>
              Card <strong>{cards.length > 0 ? currentIndex + 1 : 0}</strong> of <strong>{cards.length}</strong>
              {' · '}
              {deckMode === 'CONCEPT_REVISION' ? 'Concept & Formula Revision' : 'Question Revision'}
            </span>
            <div className="flex items-center gap-3">
              <span>Space to flip · ← / → to browse</span>
              <span>Reviewed: <strong style={{ color: 'var(--color-text)' }}>{reviewedInSession}</strong></span>
              {sessionXpEarned > 0 && (
                <span className="flex items-center gap-1 text-amber-400 font-bold">
                  <Sparkles size={12} /> +{sessionXpEarned} XP
                </span>
              )}
            </div>
          </div>

          {/* Card Stage */}
          {loadingCards ? (
            <div className="rounded-2xl border p-12 text-center text-xs" style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}>
              <RefreshCw size={20} className="animate-spin mx-auto mb-2" style={{ color: 'var(--color-accent)' }} />
              Loading saved cards…
            </div>
          ) : !currentCard ? (
            <div className="rounded-2xl border border-dashed p-10 text-center space-y-3" style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}>
              <BookOpen size={28} className="mx-auto opacity-60" style={{ color: 'var(--color-accent)' }} />
              <h4 className="text-sm font-bold" style={{ color: 'var(--color-text)' }}>
                {dueOnly
                  ? 'No cards due right now in this deck!'
                  : `No saved cards yet in ${deckMode === 'CONCEPT_REVISION' ? 'Concept Revision' : 'Question Revision'}`}
              </h4>
              <div className="flex items-center justify-center gap-2">
                {dueOnly && (
                  <button type="button" onClick={() => setDueOnly(false)} className="btn btn-sm">
                    Show All Saved Cards
                  </button>
                )}
                <button
                  type="button"
                  disabled={generatingSubject === activeSubject.subjectName}
                  onClick={() => void handleGenerateSubjectSheets(activeSubject, false, deckMode)}
                  className="btn btn-sm btn-primary"
                >
                  <Sparkles size={12} />
                  <span>Generate &amp; Save Both Decks</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Flip Card */}
              <div
                onClick={() => setIsFlipped(v => !v)}
                className="cursor-pointer select-none rounded-3xl border p-6 sm:p-10 min-h-[300px] sm:min-h-[340px] flex flex-col justify-between transition-all shadow-md hover:shadow-lg"
                style={{
                  background: isFlipped ? 'var(--color-panel2)' : 'var(--color-panel)',
                  borderColor: isFlipped ? 'var(--color-accent)' : 'var(--color-border)',
                }}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`rounded-md px-2 py-0.5 text-[10.5px] font-bold ${
                        deckMode === 'CONCEPT_REVISION'
                          ? 'bg-sky-500/15 text-sky-400'
                          : 'bg-emerald-500/15 text-emerald-400'
                      }`}
                    >
                      {deckMode === 'CONCEPT_REVISION' ? 'CONCEPT REVISION' : 'QUESTION REVISION'}
                    </span>
                    {currentCard.unit_number && (
                      <span className="rounded-md px-2 py-0.5 text-[10.5px] font-semibold" style={{ background: 'var(--color-bg)', color: 'var(--color-muted)' }}>
                        Unit {currentCard.unit_number}
                      </span>
                    )}
                    {currentCard.topic_name && (
                      <span className="text-[11px] truncate max-w-[260px]" style={{ color: 'var(--color-muted)' }}>
                        {currentCard.topic_name}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2" onClick={e => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => void handleDeleteCard(currentCard)}
                      className="btn btn-ghost btn-icon h-7 w-7 text-[var(--color-faint)] hover:text-rose-400"
                      title="Delete this card"
                      aria-label="Delete flashcard"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                <div className="my-auto py-5">
                  <div className="text-[10.5px] font-bold uppercase tracking-wider text-center mb-3" style={{ color: 'var(--color-faint)' }}>
                    {isFlipped
                      ? (deckMode === 'QUESTION_REVISION' ? 'Solution & Answer (Back)' : 'Formula, Concept & Exam Notes (Back)')
                      : (deckMode === 'QUESTION_REVISION' ? 'Practice Question (Front)' : 'Revision Prompt (Front)')}
                  </div>
                  {currentCard.diagram_path && ((currentCard.diagram_side || 'front') === (isFlipped ? 'back' : 'front')) && (
                    <div className="mb-4 flex justify-center">
                      <img
                        src={currentCard.diagram_path}
                        alt={currentCard.title}
                        className="max-h-56 rounded-xl border border-[var(--color-border)] bg-black/25 object-contain p-1.5 shadow-sm"
                        data-testid="flashcard-diagram-img"
                      />
                    </div>
                  )}
                  <CardContent text={isFlipped ? currentCard.back : currentCard.front} />
                </div>

                <div className="flex items-center justify-between text-xs pt-3 border-t" style={{ borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}>
                  <span className="text-[11px] truncate max-w-[320px] font-medium">{currentCard.title}</span>
                  <span className="text-[11px] font-semibold flex items-center gap-1" style={{ color: 'var(--color-accent)' }}>
                    <RotateCw size={12} /> Click to {isFlipped ? 'see front' : 'flip answer'}
                  </span>
                </div>
              </div>

              {/* Navigation + SM-2 Confidence Controls */}
              <div
                className="rounded-2xl border p-3.5 flex flex-col md:flex-row items-center justify-between gap-3"
                style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={cards.length <= 1}
                    onClick={() => {
                      setIsFlipped(false);
                      setCurrentIndex(i => (i - 1 + cards.length) % cards.length);
                    }}
                    className="btn btn-sm"
                  >
                    <ChevronLeft size={14} /> Prev
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsFlipped(v => !v)}
                    className="btn btn-sm"
                  >
                    <RotateCw size={12} /> Flip
                  </button>
                  <button
                    type="button"
                    disabled={cards.length <= 1}
                    onClick={() => {
                      setIsFlipped(false);
                      setCurrentIndex(i => (i + 1) % cards.length);
                    }}
                    className="btn btn-sm"
                  >
                    Next <ChevronRight size={14} />
                  </button>
                </div>

                <div className="grid grid-cols-4 gap-2 w-full md:w-auto">
                  <button
                    type="button"
                    onClick={() => void handleRate('again')}
                    className="rounded-xl px-3 py-1.5 text-xs font-bold transition-all bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 flex flex-col items-center"
                  >
                    <span>Again</span>
                    <span className="text-[9px] font-normal opacity-75">1d</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRate('hard')}
                    className="rounded-xl px-3 py-1.5 text-xs font-bold transition-all bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 border border-amber-500/20 flex flex-col items-center"
                  >
                    <span>Hard</span>
                    <span className="text-[9px] font-normal opacity-75">2d</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRate('good')}
                    className="rounded-xl px-3 py-1.5 text-xs font-bold transition-all bg-blue-500/10 hover:bg-blue-500/20 text-blue-400 border border-blue-500/20 flex flex-col items-center"
                  >
                    <span>Good</span>
                    <span className="text-[9px] font-normal opacity-75">5d</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRate('easy')}
                    className="rounded-xl px-3 py-1.5 text-xs font-bold transition-all bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/20 flex flex-col items-center"
                  >
                    <span>Easy</span>
                    <span className="text-[9px] font-normal opacity-75">8d+</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create Custom Flashcard Modal */}
      {createModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            className="w-full max-w-lg rounded-2xl border p-6 space-y-4 shadow-2xl"
            style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
          >
            <h3 className="text-sm font-bold flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
              <Plus size={16} style={{ color: 'var(--color-accent)' }} />
              <span>Add Saved Flashcard</span>
            </h3>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                    Subject
                  </label>
                  <select
                    value={newSubject}
                    onChange={e => setNewSubject(e.target.value)}
                    className="input w-full text-xs"
                  >
                    {sheets.map(s => (
                      <option key={s.subjectId} value={s.subjectName}>{s.subjectName}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                    Deck Type
                  </label>
                  <select
                    value={newDeckMode}
                    onChange={e => setNewDeckMode(e.target.value as FlashcardDeckMode)}
                    className="input w-full text-xs"
                  >
                    <option value="CONCEPT_REVISION">Concept Revision</option>
                    <option value="QUESTION_REVISION">Question Revision</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                    Card Title
                  </label>
                  <input
                    type="text"
                    placeholder="e.g., Carnot Cycle Efficiency"
                    value={newTitle}
                    onChange={e => setNewTitle(e.target.value)}
                    className="input w-full text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                    Unit
                  </label>
                  <select
                    value={newUnit}
                    onChange={e => setNewUnit(Number(e.target.value))}
                    className="input w-full text-xs"
                  >
                    {[1, 2, 3, 4, 5].map(u => (
                      <option key={u} value={u}>Unit {u}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                  Front (Supports $...$ math)
                </label>
                <textarea
                  rows={3}
                  placeholder="Enter concept prompt or practice question..."
                  value={newFront}
                  onChange={e => setNewFront(e.target.value)}
                  className="input w-full text-xs"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold mb-1" style={{ color: 'var(--color-muted)' }}>
                  Back (Supports $...$ math)
                </label>
                <textarea
                  rows={4}
                  placeholder="Enter formula, derivation, or step-by-step solution..."
                  value={newBack}
                  onChange={e => setNewBack(e.target.value)}
                  className="input w-full text-xs"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t" style={{ borderColor: 'var(--color-border)' }}>
              <button type="button" onClick={() => setCreateModalOpen(false)} className="btn btn-ghost btn-sm text-xs">
                Cancel
              </button>
              <button type="button" onClick={() => void handleCreateCustom()} className="btn btn-primary btn-sm text-xs">
                Save Card
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

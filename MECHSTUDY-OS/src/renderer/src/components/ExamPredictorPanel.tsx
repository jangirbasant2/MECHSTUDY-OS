import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {
  Target, Sparkles, Printer, CheckCircle2, XCircle, Eye, EyeOff,
  Loader2, RefreshCw, Flame, ShieldAlert,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { formatMathMarkdown } from '../lib/markdown';
import { SimilarVariationModal } from './SimilarVariationModal';
import type {
  GradePredictedMockResult,
  PredictedMockPaper,
  PredictedQuestionItem,
  PredictedTierMix,
  PredictedTopicSummary,
  PredictorPattern,
  SimilarVariationRequest,
  SubjectRow,
} from '../../../shared/types';

function tierStyle(tier: PredictedQuestionItem['tier']) {
  if (tier === 'TIER_1') {
    return {
      label: 'Tier 1 · ≥90% Must-Know',
      badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  if (tier === 'TIER_2') {
    return {
      label: 'Tier 2 · 80–90% High Prob',
      badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    };
  }
  return {
    label: 'Tier 3 · Challenge',
    badgeClass: 'border-purple-500/40 bg-purple-500/15 text-purple-300',
  };
}

export function ExamPredictorPanel() {
  const activeExamMode = useApp(s => s.activeExamMode);
  const toast = useApp(s => s.toast);

  const trackMode: 'RTU' | 'GATE' = activeExamMode === 'GATE' ? 'GATE' : 'RTU';

  const [subjects, setSubjects] = React.useState<SubjectRow[]>([]);
  const [semesterFilter, setSemesterFilter] = React.useState<number | 'all'>(3);
  const [selectedSubjectId, setSelectedSubjectId] = React.useState<number | null>(null);
  const [pattern, setPattern] = React.useState<PredictorPattern>(trackMode === 'RTU' ? 'RTU_END_SEM' : 'GATE_SECTIONAL');
  const [tierMix, setTierMix] = React.useState<PredictedTierMix>('safe_pass');
  const [selectedUnits, setSelectedUnits] = React.useState<number[]>([1, 2, 3, 4, 5]);
  const [enrichWithAi, setEnrichWithAi] = React.useState<boolean>(true);

  const [previewTopics, setPreviewTopics] = React.useState<PredictedTopicSummary[]>([]);
  const [generating, setGenerating] = React.useState(false);
  const [paper, setPaper] = React.useState<PredictedMockPaper | null>(null);
  const [responses, setResponses] = React.useState<Record<string, string>>({});
  const [selfMarks, setSelfMarks] = React.useState<Record<string, 'correct' | 'wrong'>>({});
  const [showSolutions, setShowSolutions] = React.useState(false);
  const [grading, setGrading] = React.useState(false);
  const [gradeResult, setGradeResult] = React.useState<GradePredictedMockResult | null>(null);
  const [exportingPdf, setExportingPdf] = React.useState(false);
  const [variationReq, setVariationReq] = React.useState<SimilarVariationRequest | null>(null);

  React.useEffect(() => {
    setPattern(trackMode === 'RTU' ? 'RTU_END_SEM' : 'GATE_SECTIONAL');
    setPaper(null);
    setGradeResult(null);
    setResponses({});
    setSelfMarks({});
  }, [trackMode]);

  React.useEffect(() => {
    let alive = true;
    Promise.all([
      api.syllabus.subjects(trackMode),
      api.gamification.getProfile().catch(() => null),
    ]).then(([subs, prof]) => {
      if (!alive) return;
      const valid = subs.filter(
        s => !s.is_practical && s.code !== '3ME1-02' && s.code !== '4ME1-02' && !/technical\s+communication/i.test(s.name),
      );
      setSubjects(valid);
      if (trackMode === 'RTU') {
        const prefSem = prof?.current_semester && valid.some(s => s.semester === prof.current_semester)
          ? prof.current_semester
          : 3;
        setSemesterFilter(prefSem);
        const scoped = valid.filter(s => s.semester === prefSem);
        setSelectedSubjectId(scoped[0]?.id ?? valid[0]?.id ?? null);
      } else {
        setSemesterFilter('all');
        setSelectedSubjectId(valid[0]?.id ?? null);
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [trackMode]);

  const visibleSubjects = React.useMemo(() => {
    if (trackMode !== 'RTU' || semesterFilter === 'all') return subjects;
    return subjects.filter(s => s.semester === semesterFilter);
  }, [subjects, trackMode, semesterFilter]);

  const loadPreview = React.useCallback(async () => {
    try {
      const list = await api.examPredictor.preview({
        examMode: trackMode,
        subjectId: selectedSubjectId,
        selectedUnits: trackMode === 'RTU' ? selectedUnits : undefined,
      });
      setPreviewTopics(list);
    } catch {
      setPreviewTopics([]);
    }
  }, [trackMode, selectedSubjectId, selectedUnits]);

  React.useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const handleGenerateMock = async () => {
    setGenerating(true);
    setGradeResult(null);
    setResponses({});
    setSelfMarks({});
    try {
      const created = await api.examPredictor.generate({
        examMode: trackMode,
        subjectId: selectedSubjectId,
        pattern,
        tierMix,
        selectedUnits: trackMode === 'RTU' ? selectedUnits : undefined,
        enrichWithAi,
      });
      setPaper(created);
      toast(`Predicted Mock ready: ${created.questions.length} tiered questions (${created.totalMarks} marks)`, 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not generate predicted mock', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const handleExportPdf = async () => {
    if (!paper) return;
    setExportingPdf(true);
    try {
      const cleanName = paper.subjectName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const savePath = await api.examPredictor.pickSavePath(`${cleanName}_Predicted_Mock.pdf`);
      if (!savePath) return;
      await api.examPredictor.exportPdf(paper.paperId, savePath);
      toast(`Exported Predicted Mock Paper PDF to ${savePath}`, 'success');
    } catch (err: any) {
      toast(err?.message || 'Failed to export Predicted Paper PDF', 'error');
    } finally {
      setExportingPdf(false);
    }
  };

  const handleSubmitAndSync = async () => {
    if (!paper) return;
    setGrading(true);
    try {
      const res = await api.examPredictor.grade({
        paperId: paper.paperId,
        examMode: trackMode,
        subjectId: paper.subjectId,
        subjectName: paper.subjectName,
        responses: paper.questions.map(q => ({
          number: q.number,
          questionText: q.questionText,
          type: q.type,
          marks: q.marks,
          correctAnswer: q.answerKey ?? null,
          userAnswer: responses[q.number] || '',
          selfMarked: selfMarks[q.number],
          solution: q.solution,
        })),
      });
      setGradeResult(res);
      toast(
        `Graded ${res.score}/${res.maxScore} (${res.percent}%). ${res.mistakesRecorded} synced to Mistake Book!`,
        'success',
      );
    } catch (err: any) {
      toast(err?.message || 'Could not grade predicted paper', 'error');
    } finally {
      setGrading(false);
    }
  };

  return (
    <div className="space-y-5" data-testid="exam-predictor-panel">
      {/* Configuration Card */}
      <div className="rounded-2xl border p-5 space-y-4" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Target size={16} className="text-emerald-400" />
              <span>AI Exam Predictor ({trackMode} Mode — Probability-Tiered Mock Generator)</span>
            </h3>
            <p className="text-xs mt-0.5" style={{ color: 'var(--color-muted)' }}>
              Scores PYQ repetition across years, syllabus weightage, and your open Mistake Book traps into Tier 1 (≥90%), Tier 2 (80–90%), and Tier 3 challenge slots.
            </p>
          </div>
          <span className="rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
            Strict {trackMode} Isolation
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs font-semibold" style={{ color: 'var(--color-muted)' }}>
              <span>Target Subject</span>
              {trackMode === 'RTU' && (
                <select
                  value={semesterFilter}
                  onChange={e => {
                    const val = e.target.value === 'all' ? 'all' : Number(e.target.value);
                    setSemesterFilter(val);
                    const nextSubs = val === 'all' ? subjects : subjects.filter(s => s.semester === val);
                    if (nextSubs.length > 0) setSelectedSubjectId(nextSubs[0].id);
                  }}
                  className="rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg)', color: 'var(--color-text)' }}
                >
                  <option value="all">All Sems</option>
                  {[1, 2, 3, 4, 5, 6, 7, 8].map(sem => (
                    <option key={sem} value={sem}>Sem {sem}</option>
                  ))}
                </select>
              )}
            </div>
            <select
              value={selectedSubjectId ?? ''}
              onChange={e => setSelectedSubjectId(e.target.value ? Number(e.target.value) : null)}
              className="input w-full text-xs"
            >
              <option value="">All {trackMode} Subjects</option>
              {visibleSubjects.map(s => (
                <option key={s.id} value={s.id}>
                  {s.code ? `[${s.code}] ` : ''}{s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-semibold" style={{ color: 'var(--color-muted)' }}>Exam Pattern</span>
            <select
              value={pattern}
              onChange={e => {
                const nextP = e.target.value as PredictorPattern;
                setPattern(nextP);
                if (nextP === 'RTU_MT1') setSelectedUnits([1, 2]);
                else if (nextP === 'RTU_MT2') setSelectedUnits([3, 4, 5]);
                else if (nextP === 'RTU_END_SEM') setSelectedUnits([1, 2, 3, 4, 5]);
              }}
              className="input w-full text-xs"
            >
              {trackMode === 'RTU' ? (
                <>
                  <option value="RTU_END_SEM">RTU End-Sem (3 Hours / 5 Units)</option>
                  <option value="RTU_MT1">RTU Mid-Term 1 (1 Hour / Units 1–2)</option>
                  <option value="RTU_MT2">RTU Mid-Term 2 (1 Hour / Units 3–5)</option>
                </>
              ) : (
                <>
                  <option value="GATE_SECTIONAL">GATE High-Yield Sectional (15 Qs · 45m)</option>
                  <option value="GATE_FULL_SIM">GATE Multi-Tier Full Sprint (25 Qs · 90m)</option>
                </>
              )}
            </select>
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-semibold" style={{ color: 'var(--color-muted)' }}>Tier Mix Strategy</span>
            <select
              value={tierMix}
              onChange={e => setTierMix(e.target.value as PredictedTierMix)}
              className="input w-full text-xs"
              data-testid="predictor-tier-mix"
            >
              <option value="safe_pass">High-Yield Safe Pass (Tier 1 ≥90% + Tier 2)</option>
              <option value="balanced">Balanced Exam Mix (Tier 1 + 2 + 3)</option>
              <option value="full_score">Full Score / Rank-Booster (Heavy Tier 3 Challenge)</option>
            </select>
          </div>
        </div>

        {trackMode === 'RTU' && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold" style={{ color: 'var(--color-muted)' }}>Units:</span>
              {[1, 2, 3, 4, 5].map(u => {
                const active = selectedUnits.includes(u);
                return (
                  <button
                    key={u}
                    type="button"
                    onClick={() =>
                      setSelectedUnits(prev =>
                        prev.includes(u)
                          ? prev.length > 1 ? prev.filter(x => x !== u) : prev
                          : [...prev, u].sort((a, b) => a - b),
                      )
                    }
                    className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                      active ? 'bg-emerald-600 text-white' : 'border border-[var(--color-border)] text-[var(--color-muted)]'
                    }`}
                  >
                    Unit {u}
                  </button>
                );
              })}
            </div>

            <label className="inline-flex items-center gap-1.5 cursor-pointer text-[11px]" style={{ color: 'var(--color-muted)' }}>
              <input
                type="checkbox"
                checked={enrichWithAi}
                onChange={e => setEnrichWithAi(e.target.checked)}
                className="checkbox"
              />
              <span>Refine sparse questions &amp; solutions via Gemini</span>
            </label>
          </div>
        )}

        {/* Topic Likelihood Forecast Strip */}
        {previewTopics.length > 0 && (
          <div className="rounded-xl border p-3 space-y-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg)' }}>
            <div className="flex items-center gap-1.5 text-[11px] font-bold text-amber-400 uppercase tracking-wider">
              <Flame size={13} />
              <span>Top Predicted Syllabus Topics</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {previewTopics.slice(0, 8).map((tp, idx) => (
                <span
                  key={idx}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                    tp.tier === 'TIER_1'
                      ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-300'
                      : tp.tier === 'TIER_2'
                        ? 'border-amber-500/40 bg-amber-500/12 text-amber-300'
                        : 'border-purple-500/40 bg-purple-500/12 text-purple-300'
                  }`}
                  title={tp.reasons.join(' | ')}
                >
                  <span>{tp.probabilityScore}%</span>
                  <span>·</span>
                  <span className="truncate max-w-[190px]">{tp.topicTitle}</span>
                  {tp.appearances > 0 && <span className="opacity-80">({tp.appearances}x)</span>}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerateMock()}
            className="btn btn-primary btn-sm gap-2 px-4"
            data-testid="predictor-generate-btn"
          >
            {generating ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            <span>{generating ? 'Scoring PYQs & Building Mock…' : 'Generate Predicted Mock Paper'}</span>
          </button>
        </div>
      </div>

      {/* Rendered Predicted Mock Paper */}
      {paper && (
        <div className="rounded-2xl border p-5 space-y-4" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3" style={{ borderColor: 'var(--color-border)' }}>
            <div>
              <h4 className="text-sm font-bold">{paper.title}</h4>
              <p className="text-xs" style={{ color: 'var(--color-muted)' }}>
                {paper.questions.length} Questions · {paper.totalMarks} Marks · {paper.durationMinutes} min · Source: {paper.source}
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setShowSolutions(v => !v)}
                className="btn btn-sm btn-ghost gap-1.5"
              >
                {showSolutions ? <EyeOff size={13} /> : <Eye size={13} />}
                <span>{showSolutions ? 'Hide Solutions' : 'Reveal Solutions'}</span>
              </button>
              <button
                type="button"
                disabled={exportingPdf}
                onClick={() => void handleExportPdf()}
                className="btn btn-sm btn-secondary gap-1.5"
              >
                <Printer size={13} />
                <span>{exportingPdf ? 'Exporting…' : 'Export Clean PDF'}</span>
              </button>
              <button
                type="button"
                disabled={grading}
                onClick={() => void handleSubmitAndSync()}
                className="btn btn-sm btn-primary gap-1.5"
                data-testid="predictor-submit-grade-btn"
              >
                <CheckCircle2 size={13} />
                <span>{grading ? 'Syncing…' : 'Submit & Sync Mistakes'}</span>
              </button>
            </div>
          </div>

          {gradeResult && (
            <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div>
                <div className="font-bold text-emerald-300 text-sm">
                  Score: {gradeResult.score} / {gradeResult.maxScore} ({gradeResult.percent}%)
                </div>
                <div style={{ color: 'var(--color-muted)' }}>
                  Correct: {gradeResult.correctCount} · Wrong: {gradeResult.wrongCount} · Added to {trackMode} Mistake Book: {gradeResult.mistakesRecorded}
                </div>
              </div>
              {gradeResult.tasksCompleted > 0 && (
                <span className="rounded-full bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200">
                  Planner Readiness Updated (+{gradeResult.tasksCompleted} task)
                </span>
              )}
            </div>
          )}

          <div className="space-y-3">
            {paper.questions.map((q) => {
              const style = tierStyle(q.tier);
              const val = responses[q.number] || '';
              const selfMark = selfMarks[q.number];
              return (
                <div
                  key={q.number}
                  className="rounded-xl border p-4 space-y-2.5"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg)' }}
                  data-testid={`predicted-question-${q.number}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-blue-500/15 px-2 py-0.5 text-xs font-bold text-blue-300">
                        Q{q.number} · {q.marks}M
                      </span>
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-bold ${style.badgeClass}`}>
                        {q.probabilityScore}% Likely{q.appearances > 0 ? ` · Appeared ${q.appearances}x` : ''} ({style.label.split('·')[0].trim()})
                      </span>
                      {q.mistakeBoosted && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
                          <ShieldAlert size={10} /> Weak Trap Priority
                        </span>
                      )}
                      {q.unitNumber && (
                        <span className="text-[10.5px]" style={{ color: 'var(--color-faint)' }}>
                          Unit {q.unitNumber}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        setVariationReq({
                          examType: trackMode,
                          sourceKind: 'predicted',
                          subjectId: paper.subjectId,
                          subjectName: paper.subjectName,
                          questionText: q.questionText,
                          questionType: q.type,
                          optionsJson: q.options ? JSON.stringify(q.options) : null,
                          answerKey: q.answerKey ?? null,
                          solutionText: q.solution,
                        })
                      }
                      className="btn btn-xs btn-secondary gap-1"
                    >
                      <RefreshCw size={11} />
                      <span>Practice Similar Variation</span>
                    </button>
                  </div>

                  <div className="markdown text-xs leading-relaxed">
                    <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                      {formatMathMarkdown(q.questionText)}
                    </ReactMarkdown>
                  </div>

                  {q.reasons.length > 0 && (
                    <div className="text-[10.5px]" style={{ color: 'var(--color-faint)' }}>
                      Basis: {q.reasons.join(' · ')}
                    </div>
                  )}

                  {Array.isArray(q.options) && q.options.length > 0 ? (
                    <div className="grid sm:grid-cols-2 gap-1.5 pt-1">
                      {q.options.map((opt, idx) => {
                        const letter = String.fromCharCode(65 + idx);
                        const active = val.toUpperCase() === letter;
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => setResponses(prev => ({ ...prev, [q.number]: letter }))}
                            className={`rounded-lg border px-2.5 py-1.5 text-left text-xs ${
                              active ? 'border-emerald-500 bg-emerald-500/15' : 'border-[var(--color-border)] bg-[var(--color-panel)]'
                            }`}
                          >
                            <strong className="mr-1.5">{letter}.</strong>{opt}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={val}
                        onChange={e => setResponses(prev => ({ ...prev, [q.number]: e.target.value }))}
                        placeholder="Write your numerical answer or key derivation notes..."
                        className="input flex-1 text-xs py-1"
                      />
                      <button
                        type="button"
                        onClick={() => setSelfMarks(prev => ({ ...prev, [q.number]: 'correct' }))}
                        className={`btn btn-xs gap-1 ${selfMark === 'correct' ? 'btn-primary' : 'btn-ghost'}`}
                      >
                        <CheckCircle2 size={11} /> Got It
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelfMarks(prev => ({ ...prev, [q.number]: 'wrong' }))}
                        className={`btn btn-xs gap-1 ${selfMark === 'wrong' ? 'btn-danger' : 'btn-ghost'}`}
                      >
                        <XCircle size={11} /> Missed
                      </button>
                    </div>
                  )}

                  {showSolutions && (
                    <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs space-y-1">
                      <div className="font-bold text-[11px] text-emerald-300">
                        Solution{q.answerKey ? ` (Key: ${q.answerKey})` : ''}:
                      </div>
                      <div className="markdown text-[11.5px] leading-relaxed">
                        <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                          {formatMathMarkdown(q.solution)}
                        </ReactMarkdown>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {variationReq && (
        <SimilarVariationModal
          request={variationReq}
          onClose={() => setVariationReq(null)}
        />
      )}
    </div>
  );
}

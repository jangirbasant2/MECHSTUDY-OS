import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { Sparkles, CheckCircle2, XCircle, Lightbulb, RefreshCw, CalendarCheck2 } from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { Modal, Spinner } from './ui';
import { formatMathMarkdown } from '../lib/markdown';
import type {
  SimilarVariationRecord,
  SimilarVariationRequest,
  VerifyVariationAnswerResult,
} from '../../../shared/types';

export function SimilarVariationModal({
  request,
  onClose,
}: {
  request: SimilarVariationRequest;
  onClose: () => void;
}) {
  const toast = useApp(s => s.toast);

  const [loading, setLoading] = React.useState(true);
  const [variation, setVariation] = React.useState<SimilarVariationRecord | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [studentAnswer, setStudentAnswer] = React.useState('');
  const [showHint, setShowHint] = React.useState(false);
  const [verifying, setVerifying] = React.useState(false);
  const [result, setResult] = React.useState<VerifyVariationAnswerResult | null>(null);

  const generateNew = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    setVariation(null);
    setResult(null);
    setStudentAnswer('');
    setShowHint(false);
    try {
      const created = await api.variations.generate(request);
      setVariation(created);
    } catch (err: any) {
      setError(err?.message || 'Failed to generate variation');
    } finally {
      setLoading(false);
    }
  }, [request]);

  React.useEffect(() => {
    void generateNew();
  }, [generateNew]);

  const handleVerify = async () => {
    if (!variation || !studentAnswer.trim()) return;
    setVerifying(true);
    try {
      const res = await api.variations.verify(variation.id, studentAnswer.trim());
      setResult(res);
      setVariation(res.variation);
      if (res.isCorrect) {
        toast(`Verified! +${res.xpAwarded} XP${res.reviewUpdated ? ' · Spaced repetition updated' : ''}`, 'success');
      } else {
        toast('Check the step-by-step SI solution below and try another variation!', 'info');
      }
    } catch (err: any) {
      toast(err?.message || 'Verification error', 'error');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="Practice Similar Numerical Variation" width={680}>
      <div className="space-y-4 text-xs" data-testid="similar-variation-modal">
        <div className="rounded-lg border p-2.5 text-[11px]" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)', color: 'var(--color-muted)' }}>
          <strong>Original Concept ({request.subjectName || request.examType}):</strong>{' '}
          {request.questionText.slice(0, 180)}{request.questionText.length > 180 ? '…' : ''}
        </div>

        {loading ? (
          <div className="flex flex-col items-center justify-center py-12 space-y-3">
            <Spinner size={24} />
            <div className="font-semibold">Generating fresh numerical with new parameters via Gemini…</div>
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 space-y-2 text-rose-300">
            <div className="font-bold">Could not generate variation</div>
            <div>{error}</div>
            <button type="button" className="btn btn-sm btn-secondary" onClick={() => void generateNew()}>
              Retry
            </button>
          </div>
        ) : variation ? (
          <div className="space-y-3.5">
            <div className="rounded-xl border p-4 space-y-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg)' }}>
              <div className="flex items-center justify-between text-[10.5px]">
                <span className="rounded bg-cyan-500/15 px-2 py-0.5 font-bold text-cyan-400">
                  Fresh Variation #{variation.id} · {variation.question_type.toUpperCase()}
                </span>
                {variation.unit && (
                  <span className="font-mono text-[var(--color-muted)]">Expected Unit: {variation.unit}</span>
                )}
              </div>
              <div className="markdown text-[13px] leading-relaxed font-medium">
                <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                  {formatMathMarkdown(variation.question_text)}
                </ReactMarkdown>
              </div>
            </div>

            {variation.hint_text && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowHint(v => !v)}
                  className="btn btn-xs btn-ghost text-amber-400 gap-1"
                >
                  <Lightbulb size={12} />
                  <span>{showHint ? 'Hide Hint' : 'Show Unit/Formula Hint'}</span>
                </button>
                {showHint && (
                  <div className="mt-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                    {variation.hint_text}
                  </div>
                )}
              </div>
            )}

            {variation.options.length > 0 ? (
              <div className="space-y-1.5">
                {variation.options.map((opt, idx) => {
                  const letter = String.fromCharCode(65 + idx);
                  const active = studentAnswer.toUpperCase() === letter;
                  return (
                    <button
                      key={idx}
                      type="button"
                      disabled={Boolean(result)}
                      onClick={() => setStudentAnswer(letter)}
                      className={`w-full rounded-lg border px-3 py-2 text-left flex items-center gap-2 ${
                        active ? 'border-cyan-500 bg-cyan-500/15' : 'border-[var(--color-border)] bg-[var(--color-panel)]'
                      }`}
                    >
                      <span className="font-mono font-bold text-cyan-400">{letter}.</span>
                      <span>{opt}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={studentAnswer}
                  disabled={Boolean(result)}
                  onChange={e => setStudentAnswer(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && !result) void handleVerify(); }}
                  placeholder={`Enter numerical answer${variation.unit ? ` in ${variation.unit}` : ''}...`}
                  className="input flex-1 text-xs"
                />
                {!result && (
                  <button
                    type="button"
                    disabled={verifying || !studentAnswer.trim()}
                    onClick={() => void handleVerify()}
                    className="btn btn-sm btn-primary gap-1.5"
                  >
                    <Sparkles size={13} />
                    <span>{verifying ? 'Checking…' : 'Verify Answer'}</span>
                  </button>
                )}
              </div>
            )}

            {variation.options.length > 0 && !result && (
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={verifying || !studentAnswer.trim()}
                  onClick={() => void handleVerify()}
                  className="btn btn-sm btn-primary gap-1.5"
                >
                  <Sparkles size={13} />
                  <span>{verifying ? 'Checking…' : 'Verify Answer'}</span>
                </button>
              </div>
            )}

            {result && (
              <div
                className={`rounded-xl border p-3.5 space-y-2 ${
                  result.isCorrect ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-amber-500/40 bg-amber-500/10'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className={`font-bold flex items-center gap-1.5 ${result.isCorrect ? 'text-emerald-300' : 'text-amber-300'}`}>
                    {result.isCorrect ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                    <span>{result.feedback}</span>
                  </span>
                  {result.reviewUpdated && (
                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-200">
                      <CalendarCheck2 size={11} /> review_schedule updated
                    </span>
                  )}
                </div>

                <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-3 markdown text-xs leading-relaxed">
                  <div className="font-bold text-[11px] mb-1 text-sky-400">Step-by-Step Solution:</div>
                  <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]}>
                    {formatMathMarkdown(variation.solution_text)}
                  </ReactMarkdown>
                </div>
              </div>
            )}
          </div>
        ) : null}

        <div className="flex items-center justify-between border-t pt-3" style={{ borderColor: 'var(--color-border)' }}>
          <button
            type="button"
            disabled={loading}
            onClick={() => void generateNew()}
            className="btn btn-sm btn-secondary gap-1.5"
          >
            <RefreshCw size={12} />
            <span>New Variation</span>
          </button>
          <button type="button" onClick={onClose} className="btn btn-sm btn-ghost">
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}

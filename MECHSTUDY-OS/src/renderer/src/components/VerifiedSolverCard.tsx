import React from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { CheckCircle2, AlertTriangle, Calculator, Scale, ShieldCheck } from 'lucide-react';
import type { VerifiedSolverResult } from '../../../shared/types';

function InlineOrBlockLatex({ latex, displayMode = false }: { latex: string; displayMode?: boolean }) {
  const html = React.useMemo(() => {
    const clean = String(latex || '').replace(/^\$+|\$+$/g, '').trim();
    try {
      return katex.renderToString(clean, { displayMode, throwOnError: false, trust: false });
    } catch {
      return clean;
    }
  }, [latex, displayMode]);

  return displayMode ? (
    <div className="overflow-x-auto py-1 text-center text-xs" dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span className="inline-block align-baseline text-xs" dangerouslySetInnerHTML={{ __html: html }} />
  );
}

export function VerifiedSolverCard({ result }: { result: VerifiedSolverResult }) {
  const isVerified = result.verification.status === 'verified';

  return (
    <div
      className="rounded-xl border p-3.5 space-y-3 text-xs shadow-sm"
      style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}
      data-testid="verified-solver-card"
    >
      {/* Header + Independent Verification Verdict Badge */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5" style={{ borderColor: 'var(--color-border)' }}>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-bold text-[11px] uppercase tracking-wider text-cyan-400">
            <Calculator size={13} />
            <span>Verified Engineering Numerical Solution</span>
          </div>
          <p className="mt-0.5 text-xs font-medium">{result.problemSummary}</p>
        </div>

        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-bold shrink-0 ${
            isVerified
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
          }`}
          data-testid="verified-solver-badge"
        >
          {isVerified ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
          <span>{isVerified ? 'Verified ✓' : 'Check Warning ⚠'}</span>
        </span>
      </div>

      {/* Block 1: Governing Laws & Formulas */}
      <div className="rounded-lg border p-2.5 space-y-1.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
        <div className="text-[10.5px] font-bold uppercase tracking-wider text-sky-400">
          1. Governing Laws &amp; Formulas
        </div>
        {result.governingLaws.map((law, idx) => (
          <div key={idx} className="space-y-1">
            <div className="font-semibold text-[11px]">{law.name} {law.note ? <span className="font-normal text-[var(--color-muted)]">— {law.note}</span> : null}</div>
            <InlineOrBlockLatex latex={law.formulaLatex} displayMode={true} />
          </div>
        ))}
      </div>

      {/* Block 2: Assumptions & Idealizations */}
      <div className="rounded-lg border p-2.5 space-y-1" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
        <div className="text-[10.5px] font-bold uppercase tracking-wider text-purple-400">
          2. Assumptions &amp; Idealizations
        </div>
        <ul className="list-disc list-inside space-y-0.5 text-[11px]" style={{ color: 'var(--color-muted)' }}>
          {result.assumptions.map((a, i) => <li key={i}>{a}</li>)}
        </ul>
      </div>

      {/* Block 3: Given Data & SI Unit Conversions */}
      <div className="rounded-lg border p-2.5 space-y-1.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
        <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-amber-400">
          <Scale size={12} />
          <span>3. Given Data &amp; SI Unit Conversions</span>
        </div>
        {result.givenAndConversions.length === 0 ? (
          <div className="text-[11px]" style={{ color: 'var(--color-muted)' }}>All quantities interpreted directly in SI base units.</div>
        ) : (
          <div className="grid gap-1">
            {result.givenAndConversions.map((g, idx) => (
              <div key={idx} className="flex flex-wrap items-center justify-between gap-2 rounded bg-[var(--color-bg)] px-2 py-1 text-[11px]">
                <span className="font-mono font-bold text-cyan-300">{g.symbol} = {g.rawValue}</span>
                <span className="font-mono text-emerald-300">→ {g.siValue}</span>
                <span className="text-[10px]" style={{ color: 'var(--color-faint)' }}>({g.unitConversionNote})</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Block 4: Labeled Step-by-Step Calculation */}
      <div className="rounded-lg border p-2.5 space-y-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
        <div className="text-[10.5px] font-bold uppercase tracking-wider text-emerald-400">
          4. Labeled Step-by-Step Calculation
        </div>
        {result.calculationSteps.map((st, idx) => (
          <div key={idx} className="rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-semibold">
              <span>Step {st.stepNumber}: {st.label}</span>
              {st.resultWithUnit && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10.5px] text-emerald-300">
                  {st.resultWithUnit}
                </span>
              )}
            </div>
            <InlineOrBlockLatex latex={st.equationLatex} displayMode={true} />
            {st.substitutionLatex && <InlineOrBlockLatex latex={st.substitutionLatex} displayMode={true} />}
          </div>
        ))}
      </div>

      {/* Block 5: Independent Verification Pass & Final Answer */}
      <div
        className={`rounded-lg border p-3 space-y-2 ${
          isVerified ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-amber-500/45 bg-amber-500/5'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider">
            <ShieldCheck size={13} className={isVerified ? 'text-emerald-400' : 'text-amber-400'} />
            <span>5. Final Answer &amp; Independent Verification Pass</span>
          </div>
          <span className="font-mono font-bold text-sm text-white">
            {result.finalAnswer.value} {result.finalAnswer.unit}
          </span>
        </div>

        <InlineOrBlockLatex latex={result.finalAnswer.summaryLatex} displayMode={true} />
        <p className="text-[11px]" style={{ color: 'var(--color-muted)' }}>{result.verification.summary}</p>
        {result.verification.correctedAnswer && (
          <div className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200 font-semibold">
            Verifier Note — Corrected Answer: {result.verification.correctedAnswer}
          </div>
        )}
        <div className="space-y-1">
          {result.verification.checks.map((chk, idx) => (
            <div key={idx} className="flex items-start gap-1.5 text-[10.5px]">
              <span className={chk.passed ? 'text-emerald-400' : 'text-amber-400'}>
                {chk.passed ? '✓' : '⚠'}
              </span>
              <span>
                <strong>{chk.name}:</strong> <span style={{ color: 'var(--color-muted)' }}>{chk.detail}</span>
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

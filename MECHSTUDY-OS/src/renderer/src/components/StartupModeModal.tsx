import React from 'react';
import { GraduationCap, Target, ArrowRight } from 'lucide-react';
import { useApp } from '../store';

export function StartupModeModal() {
  const booted = useApp(s => s.booted);
  const page = useApp(s => s.page);
  const authLoading = useApp(s => s.authLoading);
  const examModeChosenThisLaunch = useApp(s => s.examModeChosenThisLaunch);
  const activeExamMode = useApp(s => s.activeExamMode);
  const confirmStartupMode = useApp(s => s.confirmStartupMode);

  if (!booted || authLoading || examModeChosenThisLaunch || page === 'login') {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-6 backdrop-blur-md"
      style={{ background: 'rgba(8, 12, 22, 0.78)' }}
      data-testid="startup-mode-modal"
    >
      <div
        className="w-full max-w-2xl rounded-2xl border p-6 shadow-2xl"
        style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
      >
        <div className="text-center mb-6">
          <div className="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-medium mb-3"
            style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}>
            MECHSTUDY OS
          </div>
          <h2 className="text-xl font-bold tracking-tight" style={{ color: 'var(--color-text)' }}>
            Which exam are you studying for right now?
          </h2>
          <p className="mt-1.5 text-xs" style={{ color: 'var(--color-muted)' }}>
            Pick a workspace to load its syllabus, flashcards, and practice tools. You can switch anytime from the top bar.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => confirmStartupMode('RTU')}
            data-testid="choose-rtu-mode"
            className="group relative flex flex-col justify-between rounded-xl border p-5 text-left transition-all hover:-translate-y-0.5 hover:border-blue-500/70 hover:bg-blue-500/10"
            style={{
              background: activeExamMode === 'RTU' ? 'rgba(59, 130, 246, 0.08)' : 'var(--color-panel2)',
              borderColor: activeExamMode === 'RTU' ? 'rgba(59, 130, 246, 0.45)' : 'var(--color-border)',
            }}
          >
            <div>
              <div className="flex items-center justify-between mb-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-500/15 text-blue-400 border border-blue-500/30">
                  <GraduationCap size={22} />
                </div>
                {activeExamMode === 'RTU' && (
                  <span className="rounded-full bg-blue-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-blue-300 border border-blue-500/30">
                    Last used
                  </span>
                )}
              </div>
              <h3 className="text-base font-semibold text-[var(--color-text)] group-hover:text-blue-300 transition-colors">
                RTU B.Tech Mechanical
              </h3>
              <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--color-muted)' }}>
                Semester subjects, unit-wise syllabus, RTU mock exam papers, and formula sheets.
              </p>
            </div>
            <div className="mt-5 inline-flex items-center gap-1.5 text-xs font-semibold text-blue-400">
              <span>Start in RTU Mode</span>
              <ArrowRight size={14} className="transition-transform group-hover:translate-x-0.5" />
            </div>
          </button>

          <button
            type="button"
            onClick={() => confirmStartupMode('GATE')}
            data-testid="choose-gate-mode"
            className="group relative flex flex-col justify-between rounded-xl border p-5 text-left transition-all hover:-translate-y-0.5 hover:border-amber-500/70 hover:bg-amber-500/10"
            style={{
              background: activeExamMode === 'GATE' ? 'rgba(245, 158, 11, 0.08)' : 'var(--color-panel2)',
              borderColor: activeExamMode === 'GATE' ? 'rgba(245, 158, 11, 0.45)' : 'var(--color-border)',
            }}
          >
            <div>
              <div className="flex items-center justify-between mb-3">
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400 border border-amber-500/30">
                  <Target size={22} />
                </div>
                {activeExamMode === 'GATE' && (
                  <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300 border border-amber-500/30">
                    Last used
                  </span>
                )}
              </div>
              <h3 className="text-base font-semibold text-[var(--color-text)] group-hover:text-amber-300 transition-colors">
                GATE Mechanical
              </h3>
              <p className="mt-1.5 text-xs leading-relaxed" style={{ color: 'var(--color-muted)' }}>
                GATE sections, PYQ question sheets, full-length mock tests, and virtual calculator.
              </p>
            </div>
            <div className="mt-5 inline-flex items-center gap-1.5 text-xs font-semibold text-amber-400">
              <span>Start in GATE Mode</span>
              <ArrowRight size={14} className="transition-transform group-hover:translate-x-0.5" />
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}

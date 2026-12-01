import React from 'react';
import { BookOpen, Bot, GraduationCap, Award, X, ArrowRight } from 'lucide-react';
import { useApp } from '../store';

export function QuickGuideModal() {
  const open = useApp(s => s.guideOpen);
  const setOpen = useApp(s => s.setGuideOpen);
  const setPage = useApp(s => s.setPage);
  const activeExamMode = useApp(s => s.activeExamMode);

  if (!open) return null;

  const cards = [
    {
      icon: BookOpen,
      color: 'text-sky-400',
      bg: 'bg-sky-500/10',
      title: '1. Study Library & PDFs',
      desc: 'Add your study folder once, then read and highlight PDFs without modifying originals.',
      action: 'Open Library',
      target: 'library' as const,
    },
    {
      icon: Bot,
      color: 'text-cyan-400',
      bg: 'bg-cyan-500/10',
      title: '2. AI Tutor',
      desc: 'Ask syllabus questions by text or voice and open the exact recommended PDF page.',
      action: 'Ask AI Tutor',
      target: 'ai' as const,
    },
    {
      icon: GraduationCap,
      color: 'text-indigo-400',
      bg: 'bg-indigo-500/10',
      title: '3. Syllabus & Formulas',
      desc: 'Track unit progress for RTU or GATE and review formulas in one place.',
      action: 'View Syllabus',
      target: (activeExamMode === 'GATE' ? 'gate' : 'rtu') as 'gate' | 'rtu',
    },
    {
      icon: Award,
      color: 'text-emerald-400',
      bg: 'bg-emerald-500/10',
      title: '4. Practice & Mock Tests',
      desc: 'Solve past questions, take timed tests, and revise with flashcards.',
      action: 'Start Practice',
      target: 'practice' as const,
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="How MECHSTUDY OS works"
      onClick={() => setOpen(false)}
    >
      <div
        className="w-full max-w-[680px] rounded-2xl border p-5 shadow-2xl"
        style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 pb-3 border-b" style={{ borderColor: 'var(--color-border)' }}>
          <div>
            <h2 className="text-base font-semibold" style={{ color: 'var(--color-text)' }}>
              How MECHSTUDY OS works
            </h2>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--color-muted)' }}>
              A quick 4-part map so you can find anything in seconds.
            </p>
          </div>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => setOpen(false)}
            aria-label="Close quick guide"
          >
            <X size={16} />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {cards.map(c => {
            const Icon = c.icon;
            return (
              <div
                key={c.title}
                className="flex flex-col justify-between rounded-xl border p-3.5"
                style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)' }}
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className={`flex h-7 w-7 items-center justify-center rounded-lg ${c.bg} ${c.color}`}>
                      <Icon size={15} />
                    </span>
                    <div className="text-[13px] font-semibold" style={{ color: 'var(--color-text)' }}>
                      {c.title}
                    </div>
                  </div>
                  <p className="mt-2 text-[11.5px] leading-relaxed" style={{ color: 'var(--color-muted)' }}>
                    {c.desc}
                  </p>
                </div>
                <button
                  className="mt-3 inline-flex items-center gap-1 self-start text-[11.5px] font-medium hover:underline"
                  style={{ color: 'var(--color-accent)' }}
                  onClick={() => {
                    setPage(c.target);
                    setOpen(false);
                  }}
                >
                  <span>{c.action}</span>
                  <ArrowRight size={12} />
                </button>
              </div>
            );
          })}
        </div>

        <div
          className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-[11px]"
          style={{ background: 'var(--color-bg)', borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}
        >
          <span><kbd className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--color-panel3)' }}>Ctrl K</kbd> Search anything</span>
          <span><kbd className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--color-panel3)' }}>Ctrl Shift N</kbd> Quick note</span>
          <span><kbd className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--color-panel3)' }}>Alt C</kbd> Calculator</span>
          <button className="btn btn-sm btn-primary ml-auto" onClick={() => setOpen(false)}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}

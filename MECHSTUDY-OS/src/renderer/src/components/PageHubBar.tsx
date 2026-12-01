import React from 'react';
import { ArrowRight, BookOpen } from 'lucide-react';
import { useApp, type PageId } from '../store';

interface HubTab {
  id: PageId;
  label: string;
}

export function PageHubBar() {
  const page = useApp(s => s.page);
  const setPage = useApp(s => s.setPage);
  const simpleSidebar = useApp(s => s.simpleSidebar);
  const activeExamMode = useApp(s => s.activeExamMode);
  const readerDocId = useApp(s => s.readerDocId);

  if (!simpleSidebar) return null;

  const syllabusPage: PageId =
    activeExamMode === 'GATE' ? 'gate' : activeExamMode === 'IIT' ? 'iit' : 'rtu';
  const syllabusLabel =
    activeExamMode === 'GATE'
      ? 'GATE Syllabus'
      : activeExamMode === 'IIT'
      ? 'IIT Syllabus'
      : 'RTU Syllabus';

  let tabs: HubTab[] | null = null;
  let showResumePdf = false;

  if (page === 'library' || page === 'import' || page === 'notes') {
    tabs = [
      { id: 'library', label: 'My PDFs' },
      { id: 'import', label: 'Add Study PDFs' },
      { id: 'notes', label: 'My Notes' },
    ];
    showResumePdf = !!readerDocId;
  } else if (page === 'rtu' || page === 'gate' || page === 'iit' || page === 'formulas') {
    tabs = [
      { id: syllabusPage, label: syllabusLabel },
      { id: 'formulas', label: 'Formula Sheet' },
    ];
  } else if (page === 'practice' || page === 'exam' || page === 'revision') {
    tabs = [
      { id: 'practice', label: 'Question Bank' },
      { id: 'exam', label: 'Mock Tests' },
      { id: 'revision', label: 'Flashcards' },
    ];
  } else if (page === 'planner' || page === 'analytics' || page === 'profile') {
    tabs = [
      { id: 'planner', label: 'Study Planner' },
      { id: 'analytics', label: 'Analytics' },
      { id: 'profile', label: 'Profile & Trophies' },
    ];
  }

  if (!tabs) return null;

  return (
    <div
      className="no-select flex shrink-0 items-center justify-between gap-2 border-b px-5 py-1.5"
      style={{ background: 'var(--color-panel)', borderColor: 'var(--color-border)' }}
      data-testid="page-hub-bar"
    >
      <div className="flex items-center gap-1 overflow-x-auto">
        {tabs.map(t => {
          const active = page === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setPage(t.id)}
              className="rounded-md px-3 py-1 text-[12px] font-medium whitespace-nowrap transition-colors"
              style={{
                background: active
                  ? 'color-mix(in srgb, var(--color-accent) 16%, transparent)'
                  : 'transparent',
                color: active ? 'var(--color-accent)' : 'var(--color-muted)',
                fontWeight: active ? 600 : 500,
              }}
              aria-current={active ? 'page' : undefined}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {showResumePdf && (
        <button
          onClick={() => setPage('reader')}
          className="btn btn-sm gap-1 text-[11px] shrink-0"
          title="Return to your last open PDF"
        >
          <BookOpen size={12} />
          <span>Resume PDF</span>
          <ArrowRight size={11} />
        </button>
      )}
    </div>
  );
}

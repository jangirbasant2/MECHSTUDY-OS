import React from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import {
  Sparkles, Send, Square, Trash2, Camera, X, Lightbulb,
  FileText, Brain, Scan,
  BookOpen, ExternalLink, Presentation, Calculator, Layers,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useApp } from '../../store';
import { Spinner } from '../../components/ui';
import { VoiceInputButton } from '../../components/VoiceInputButton';
import { VerifiedSolverCard } from '../../components/VerifiedSolverCard';
import type {
  AiMessage,
  TemporaryScreenshotRecord,
  VerifiedSolverResult,
} from '../../../../shared/types';

interface ReaderAiPanelProps {
  documentId: number;
  docFilename: string;
  docSubjectName?: string | null;
  pageNum: number;
  selectedText: string | null;
  onClearSelection: () => void;
  onJumpPage: (page: number) => void;
  pendingScreenshot: string | null;
  onClearScreenshot: () => void;
  onSaveScreenshotToFlashcard?: (dataUrl: string) => void;
}

export function ReaderAiPanel({
  documentId,
  docFilename,
  docSubjectName,
  pageNum,
  selectedText,
  onClearSelection,
  onJumpPage,
  pendingScreenshot,
  onClearScreenshot,
  onSaveScreenshotToFlashcard,
}: ReaderAiPanelProps) {
  const [conversationId, setConversationId] = React.useState<number | null>(null);
  const [messages, setMessages] = React.useState<AiMessage[]>([]);
  const [input, setInput] = React.useState('');
  const [streaming, setStreaming] = React.useState(false);
  const [streamDelta, setStreamDelta] = React.useState('');
  const [activeModel, setActiveModel] = React.useState('gemini-2.5-flash');
  const [ocrRunning, setOcrRunning] = React.useState(false);
  const [tempScreenshots, setTempScreenshots] = React.useState<TemporaryScreenshotRecord[]>([]);
  const [verifiedSolverMode, setVerifiedSolverMode] = React.useState(false);
  const [solverCards, setSolverCards] = React.useState<Array<{ id: number; prompt: string; result: VerifiedSolverResult }>>([]);

  const chatBottomRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const openDocument = useApp(s => s.openDocument);
  const openWhiteboardTutor = useApp(s => s.openWhiteboardTutor);
  const activeExamMode = useApp(s => s.activeExamMode);

  const customUrlTransform = React.useCallback((url: string) => {
    if (
      url.startsWith('mechstudy://') ||
      url.startsWith('mechstudy-doc://') ||
      url.startsWith('#') ||
      url.startsWith('file://')
    ) {
      return url;
    }
    return defaultUrlTransform(url);
  }, []);

  const renderMarkdownComponents = React.useMemo(() => ({
    a: ({ href, children, ...props }: any) => {
      const rawHref = String(href || '');
      let docId = 0;
      let targetPage = 1;

      if (rawHref) {
        if (rawHref.includes('id=')) {
          try {
            const url = new URL(rawHref.replace(/^(mechstudy|mechstudy-doc|app):\/\//, 'http://localhost/'));
            docId = Number(url.searchParams.get('id') || url.searchParams.get('documentId') || url.searchParams.get('docId') || 0);
            targetPage = Number(url.searchParams.get('page') || url.searchParams.get('p') || 1);
          } catch {
            const m = rawHref.match(/[?&](?:id|documentId|docId)=(\d+)/);
            if (m) docId = Number(m[1]);
            const p = rawHref.match(/[?&](?:page|p)=(\d+)/);
            if (p) targetPage = Number(p[1]);
          }
        } else {
          const match = rawHref.match(/open-doc[/-](\d+)(?:[/-](\d+))?/i);
          if (match) {
            docId = Number(match[1]);
            targetPage = match[2] ? Number(match[2]) : 1;
          }
        }
      }

      if (docId === 0 && rawHref.startsWith('#')) {
        const hashMatch = rawHref.match(/#(\d+)(?:[-/p](\d+))?/);
        if (hashMatch) {
          docId = Number(hashMatch[1]);
          targetPage = hashMatch[2] ? Number(hashMatch[2]) : 1;
        }
      }

      if (docId > 0) {
        return (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (docId === documentId) {
                onJumpPage(targetPage);
              } else {
                openDocument(docId, targetPage);
              }
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 my-1 rounded bg-amber-500/15 hover:bg-amber-500/25 active:bg-amber-500/35 text-amber-300 hover:text-amber-200 border border-amber-500/30 hover:border-amber-500/50 text-[11px] font-semibold transition-all cursor-pointer shadow-sm hover:scale-[1.02] active:scale-[0.98]"
            title={`Open document #${docId} directly at page ${targetPage}`}
          >
            <BookOpen size={12} className="shrink-0 text-amber-400" />
            <span className="underline underline-offset-2">{children}</span>
            <ExternalLink size={10} className="shrink-0 opacity-70" />
          </button>
        );
      }

      return (
        <a href={href} target="_blank" rel="noopener noreferrer" className="text-cyan-400 hover:underline font-medium" {...props}>
          {children}
        </a>
      );
    }
  }), [documentId, onJumpPage, openDocument]);

  // Initialize or load reader conversation
  React.useEffect(() => {
    let alive = true;
    async function initConversation() {
      try {
        const [settings, allConvs] = await Promise.all([
          api.ai.settings(),
          api.ai.conversations('chat'),
        ]);
        if (!alive) return;
        const orModel = settings.openrouterModel || 'openrouter/free';
        setActiveModel(orModel);

        // Find existing reader conversation for this document, or create one
        const titleTarget = `Reader Tutor: ${docFilename}`;
        const existing = allConvs.find(c => c.title === titleTarget);
        let cid: number;
        if (existing) {
          cid = existing.id;
        } else {
          const created = await api.ai.createConversation(titleTarget, orModel, 'tutor');
          cid = created.id;
          // Attach current document
          await api.ai.attachDocument(cid, documentId);
        }

        setConversationId(cid);
        const detail = await api.ai.getConversation(cid);
        if (alive && detail) {
          setMessages(detail.messages || []);
        }

        // Fetch any existing temporary screenshots for countdown
        const ss = await api.ai.getTemporaryScreenshots(cid).catch(() => []);
        if (alive) setTempScreenshots(ss);
      } catch (err) {
        console.error('Failed to init reader AI conversation:', err);
      }
    }

    void initConversation();
    return () => { alive = false; };
  }, [documentId, docFilename]);

  // Listen to streaming chunks
  React.useEffect(() => {
    const unsub = api.ai.onStream((chunk) => {
      if (chunk.conversationId === conversationId) {
        if (chunk.done || chunk.error) {
          setStreaming(false);
          setStreamDelta('');
          if (conversationId) {
            void api.ai.getConversation(conversationId).then(det => {
              if (det) setMessages(det.messages || []);
            });
            void api.ai.getTemporaryScreenshots(conversationId).then(setTempScreenshots);
          }
        } else {
          setStreamDelta(prev => prev + chunk.delta);
        }
      }
    });
    return unsub;
  }, [conversationId]);

  // Scroll to bottom when new messages or stream chunks arrive
  React.useEffect(() => {
    chatBottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamDelta]);

  const isVisionModel = (modelName: string): boolean => {
    const m = modelName.toLowerCase();
    return (
      m.includes('gemini') ||
      m.includes('claude-3') ||
      m.includes('claude-sonnet') ||
      m.includes('gpt-4o') ||
      m.includes('vision') ||
      m.includes('llava') ||
      m.includes('minicpm') ||
      m.includes('moondream') ||
      m.includes('vl') ||
      m.includes('bakllava')
    );
  };

  const handleSendMessage = async (textToSend?: string) => {
    const query = (textToSend || input).trim();
    if (!query && !pendingScreenshot) return;
    if (!conversationId || streaming) return;

    if (verifiedSolverMode && !textToSend) {
      const shot = pendingScreenshot;
      setInput('');
      setStreaming(true);
      setStreamDelta('Running 2-pass Verified Engineering Solver (Laws, SI Conversions & Verification Check)…');
      try {
        if (shot) onClearScreenshot();
        const res = await api.verifiedSolver.solve({
          problemText: query || 'Solve the engineering numerical shown in this page crop.',
          images: shot ? [shot] : undefined,
          subjectName: docSubjectName || undefined,
          contextDocumentId: documentId,
          contextPage: pageNum,
          selectedText: selectedText || undefined,
          conversationId,
        });
        setSolverCards(prev => [...prev, { id: Date.now(), prompt: query || 'Screenshot Numerical', result: res }]);
        if (selectedText) onClearSelection();
      } catch (err: any) {
        setStreamDelta(`\n\n⚠️ **Verified Solver Error:** ${err?.message || 'Failed to solve'}`);
      } finally {
        setStreaming(false);
        setStreamDelta('');
      }
      return;
    }

    setInput('');
    setStreaming(true);
    setStreamDelta('');

    try {
      const images: string[] = [];
      if (pendingScreenshot) {
        images.push(pendingScreenshot);
        // Save screenshot record to DB with 5-message countdown
        await api.ai.saveTemporaryScreenshot(conversationId, pendingScreenshot);
        onClearScreenshot();
      }

      await api.ai.sendMessage({
        conversationId,
        content: query || 'Explain and analyze this screenshot diagram from the current page.',
        model: activeModel,
        mode: 'tutor',
        contextDocumentId: documentId,
        contextPage: pageNum,
        selectedText: selectedText || undefined,
        images: images.length > 0 ? images : undefined,
      });

      // Clear selection after query sent
      if (selectedText) onClearSelection();

      // Refresh screenshots list
      const ss = await api.ai.getTemporaryScreenshots(conversationId).catch(() => []);
      setTempScreenshots(ss);
    } catch (err: any) {
      setStreaming(false);
      setStreamDelta(`\n\n⚠️ **Error:** ${err?.message || 'Failed to send message'}`);
    }
  };

  const handleClearHistory = async () => {
    if (!conversationId) return;
    try {
      await api.ai.clearConversation(conversationId);
      setMessages([]);
      setTempScreenshots([]);
    } catch (e) {
      console.error('Failed to clear conversation:', e);
    }
  };

  const handleOcrScreenshot = async () => {
    if (!pendingScreenshot) return;
    setOcrRunning(true);
    try {
      // Analyze current page text for context
      const analysis = await api.ai.analyzeDocumentTopic(documentId, 'formula equation diagram');
      const snippet = analysis.pageMatches?.[0]?.snippet || analysis.contentSummary || '';
      setInput(prev => (prev ? prev + '\n' : '') + `[Page context: ${snippet.slice(0, 150)}] Explain the diagram shown in the screenshot.`);
    } catch (e) {
      setInput(prev => (prev ? prev + '\n' : '') + 'Explain the diagram in this captured region.');
    } finally {
      setOcrRunning(false);
    }
  };

  const hasVision = isVisionModel(activeModel);

  return (
    <div className="flex h-full flex-col text-xs" data-testid="reader-ai-panel">
      {/* Header Context Card */}
      <div className="border-b p-2.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-semibold text-[11.5px]">
            <Sparkles size={13} style={{ color: 'var(--color-accent)' }} />
            <span>AI Tutor</span>
          </div>
          <div className="flex items-center gap-1">
            <span className="rounded px-1.5 py-0.5 text-[10px] font-mono" style={{ background: 'var(--color-bg)', color: 'var(--color-muted)' }}>
              {activeModel}
            </span>
            <button
              className="btn btn-ghost btn-icon h-5 w-5"
              onClick={() => void handleClearHistory()}
              title="Clear conversation history"
              aria-label="Clear chat"
            >
              <Trash2 size={11} />
            </button>
          </div>
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px]">
          <span className="badge badge-sm truncate max-w-[140px]" title={docFilename}>
            📄 {docFilename}
          </span>
          <span className="badge badge-sm" style={{ background: 'var(--color-accent-dim)', color: 'var(--color-accent)' }}>
            Page {pageNum}
          </span>
        </div>

        {/* Selected text preview banner */}
        {selectedText && (
          <div className="mt-2 rounded border px-2 py-1 text-[11px] leading-snug" style={{ borderColor: 'var(--color-accent)', background: 'var(--color-bg)' }}>
            <div className="flex items-center justify-between font-medium" style={{ color: 'var(--color-accent)' }}>
              <span className="flex items-center gap-1"><Lightbulb size={11} /> Selected Text Context:</span>
              <button onClick={onClearSelection} title="Dismiss selection" className="hover:opacity-75"><X size={10} /></button>
            </div>
            <div className="mt-0.5 line-clamp-2 italic" style={{ color: 'var(--color-muted)' }}>
              "{selectedText}"
            </div>
          </div>
        )}
      </div>

      {/* Quick Action Pills */}
      <div className="scroll-x flex items-center gap-1 border-b px-2 py-1.5" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage(selectedText ? 'Explain this selected concept in clear physical detail.' : 'Explain the key concept on this page.')}
          disabled={streaming}
        >
          <Lightbulb size={10} /> Explain
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage('Simplify this with an intuitive physical analogy and plain language.')}
          disabled={streaming}
        >
          <Sparkles size={10} /> Simplify
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage('Provide a practical engineering numerical example illustrating this concept.')}
          disabled={streaming}
        >
          <FileText size={10} /> Example
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage('Walk through the derivation step-by-step with clear assumptions stated first.')}
          disabled={streaming}
        >
          📐 Derivation
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage('Generate a GATE Mechanical Engineering (GATE ME) style numerical problem based on this concept with step-by-step solution.')}
          disabled={streaming}
        >
          <Brain size={10} /> GATE Problem
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1"
          onClick={() => void handleSendMessage('Summarize the essential laws, definitions, and equations on this page in concise bullet points.')}
          disabled={streaming}
        >
          📝 Summarize Page
        </button>
        <button
          className={`btn btn-xs whitespace-nowrap gap-1 ${verifiedSolverMode ? 'btn-primary' : ''}`}
          onClick={() => setVerifiedSolverMode(v => !v)}
          title="Toggle 5-Block Verified Engineering Numerical Solver"
          data-testid="reader-verified-solver-toggle"
        >
          <Calculator size={10} /> {verifiedSolverMode ? 'Solver ON' : 'Verified Solver'}
        </button>
        <button
          className="btn btn-xs whitespace-nowrap gap-1 text-sky-300"
          onClick={() =>
            openWhiteboardTutor({
              mode: activeExamMode === 'GATE' ? 'GATE' : 'RTU',
              subjectName: docSubjectName || undefined,
              topicTitle: selectedText?.slice(0, 80) || `${docFilename.replace(/\.pdf$/i, '')} (Page ${pageNum})`,
              documentId,
              autoStart: true,
            })
          }
          title="Launch live AI Whiteboard Tutor grounded in this PDF"
          data-testid="reader-teach-whiteboard-btn"
        >
          <Presentation size={10} /> Whiteboard
        </button>
      </div>

      {/* Messages Stream */}
      <div className="scroll-y flex-1 space-y-3 p-3">
        {messages.length === 0 && !streaming && (
          <div className="py-6 text-center text-[11px]" style={{ color: 'var(--color-muted)' }}>
            <Sparkles size={24} className="mx-auto mb-2 opacity-50" style={{ color: 'var(--color-accent)' }} />
            <p className="font-semibold text-xs">AI Tutor Ready</p>
            <p className="mt-1 leading-snug">
              Ask anything about <strong>{docFilename}</strong> (Page {pageNum}).
              <br />Select text on the page or crop a screenshot diagram to ask specific questions.
            </p>
          </div>
        )}

        {messages.map((m) => {
          const isUser = m.role === 'user';
          return (
            <div
              key={m.id}
              className={`rounded-lg p-2.5 ${isUser ? 'ml-4' : 'mr-2'}`}
              style={{
                background: isUser ? 'var(--color-panel2)' : 'var(--color-bg)',
                border: `1px solid ${isUser ? 'var(--color-border)' : 'var(--color-border2)'}`,
              }}
            >
              <div className="mb-1 flex items-center justify-between text-[10px]" style={{ color: 'var(--color-muted)' }}>
                <span className="font-semibold">{isUser ? 'You' : 'MECHSTUDY AI Tutor'}</span>
              </div>
              <div className="prose-mech text-[11.5px] leading-relaxed break-words">
                <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]} urlTransform={customUrlTransform} components={renderMarkdownComponents}>
                  {m.content}
                </ReactMarkdown>
              </div>
            </div>
          );
        })}

        {/* Live streaming bubble */}
        {streaming && (
          <div
            className="rounded-lg border p-2.5 mr-2"
            style={{ background: 'var(--color-bg)', borderColor: 'var(--color-accent)' }}
          >
            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold" style={{ color: 'var(--color-accent)' }}>
              <Spinner size={10} /> Generating explanation…
            </div>
            <div className="prose-mech text-[11.5px] leading-relaxed break-words">
              <ReactMarkdown remarkPlugins={[remarkMath]} rehypePlugins={[[rehypeKatex, { trust: false }]]} urlTransform={customUrlTransform} components={renderMarkdownComponents}>
                {streamDelta || 'Thinking…'}
              </ReactMarkdown>
            </div>
          </div>
        )}

        <div ref={chatBottomRef} />
        {solverCards.map(sc => (
          <div key={sc.id} className="space-y-1.5 pt-1">
            <div className="text-[10px] font-semibold text-cyan-300">Solver Prompt: {sc.prompt}</div>
            <VerifiedSolverCard result={sc.result} />
          </div>
        ))}
      </div>

      {/* Pending Screenshot Thumbnail Banner */}
      {pendingScreenshot && (
        <div className="border-t p-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
          <div className="flex items-start gap-2">
            <div className="relative shrink-0 overflow-hidden rounded border" style={{ borderColor: 'var(--color-accent)', width: 72, height: 50 }}>
              <img src={pendingScreenshot} alt="Cropped PDF Region" className="h-full w-full object-cover" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[11px] flex items-center gap-1">
                  <Camera size={11} style={{ color: 'var(--color-accent)' }} /> Screenshot Captured
                </span>
                <button onClick={onClearScreenshot} title="Remove screenshot" className="btn btn-ghost btn-icon h-4 w-4">
                  <X size={10} />
                </button>
              </div>
              <div className="mt-0.5 text-[10px] text-amber-500 font-medium">
                ⏳ Temporary screenshot — expires after 5 messages
              </div>

              {onSaveScreenshotToFlashcard && (
                <button
                  type="button"
                  onClick={() => onSaveScreenshotToFlashcard(pendingScreenshot)}
                  className="btn btn-xs btn-secondary gap-1 mt-1.5 text-[10px]"
                  data-testid="save-diagram-flashcard-btn"
                >
                  <Layers size={10} className="text-sky-400" />
                  <span>Crop Diagram → Flashcard</span>
                </button>
              )}

              {!hasVision && (
                <div className="mt-1 flex items-center gap-1">
                  <span className="text-[9.5px]" style={{ color: 'var(--color-muted)' }}>
                    Text-only model active:
                  </span>
                  <button
                    className="btn btn-xs gap-1 py-0 px-1 text-[9.5px]"
                    onClick={() => void handleOcrScreenshot()}
                    disabled={ocrRunning}
                    title="Extract text from screenshot with OCR"
                  >
                    {ocrRunning ? <Spinner size={8} /> : <Scan size={8} />} Run OCR
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Active Temporary Screenshots Countdown Status */}
      {tempScreenshots.length > 0 && !pendingScreenshot && (
        <div className="border-t px-2.5 py-1 text-[10px] flex items-center justify-between" style={{ borderColor: 'var(--color-border)', color: 'var(--color-muted)' }}>
          <span>📸 Active screenshot in chat:</span>
          <span className="font-semibold text-amber-500">
            {tempScreenshots[0].messagesRemaining} message(s) until auto-delete
          </span>
        </div>
      )}

      {/* Input box */}
      <div className="border-t p-2" style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel)' }}>
        <div className="flex gap-1.5">
          <textarea
            ref={inputRef}
            className="input min-h-[38px] max-h-24 flex-1 resize-none py-1.5 text-xs leading-snug"
            placeholder={
              pendingScreenshot
                ? 'Ask a question about this screenshot diagram… (Enter to send)'
                : selectedText
                ? 'Ask about this selected text… (Enter to send)'
                : `Ask about Page ${pageNum} or this document… (Enter to send)`
            }
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSendMessage();
              }
            }}
            disabled={streaming}
            rows={2}
          />
          <VoiceInputButton
            disabled={streaming}
            className="self-end px-2 py-1.5"
            size={13}
            showTimer={false}
            onTranscript={(transcribedText) => {
              setInput(prev => {
                const trimmed = prev.trim();
                return trimmed ? `${trimmed} ${transcribedText}` : transcribedText;
              });
            }}
            onInterimTranscript={(interim) => {
              setInput(prev => {
                const trimmed = prev.trim();
                return trimmed ? `${trimmed} ${interim}` : interim;
              });
            }}
          />
          {streaming ? (
            <button
              className="btn btn-danger self-end px-2 py-1.5"
              onClick={() => void api.ai.stopGeneration()}
              title="Stop generation"
            >
              <Square size={13} />
            </button>
          ) : (
            <button
              className="btn btn-accent self-end px-2 py-1.5"
              onClick={() => void handleSendMessage()}
              disabled={(!input.trim() && !pendingScreenshot) || streaming}
              title="Send to AI Tutor (Enter)"
            >
              <Send size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

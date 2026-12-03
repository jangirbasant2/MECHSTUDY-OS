import React from 'react';
import {
  AlertTriangle, CheckCircle, Cloud, Copy, Eye, Key, RefreshCw, Send, Sparkles,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { Modal, Spinner } from './ui';
import type {
  CloudEmailSyncSettings,
  EmailSettings,
  TodayPlanEmailContent,
} from '../../../shared/types';

type TabMode = 'local' | 'cloud';

export function EmailPlanModal({
  open,
  initialError,
  defaultEmail,
  onClose,
  onSynced,
}: {
  open: boolean;
  initialError: string | null;
  defaultEmail: string;
  onClose: () => void;
  onSynced?: () => void;
}) {
  const toast = useApp(s => s.toast);
  const [tab, setTab] = React.useState<TabMode>('local');

  // Local SMTP tab state
  const [settings, setSettings] = React.useState<EmailSettings | null>(null);
  const [preview, setPreview] = React.useState<TodayPlanEmailContent | null>(null);
  const [recipientEmail, setRecipientEmail] = React.useState('');
  const [smtpUser, setSmtpUser] = React.useState('');
  const [smtpPass, setSmtpPass] = React.useState('');
  const [smtpHost, setSmtpHost] = React.useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = React.useState(465);
  const [showPass, setShowPass] = React.useState(false);
  const [showAdvanced, setShowAdvanced] = React.useState(false);

  // 24/7 Cloud Auto-Reply tab state
  const [cloud, setCloud] = React.useState<CloudEmailSyncSettings | null>(null);
  const [webhookUrl, setWebhookUrl] = React.useState('');
  const [syncToken, setSyncToken] = React.useState('');
  const [cloudEnabled, setCloudEnabled] = React.useState(false);
  const [showToken, setShowToken] = React.useState(false);
  const [botStatusText, setBotStatusText] = React.useState<string | null>(null);

  const [loading, setLoading] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [cloudBusy, setCloudBusy] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setErrorMsg(initialError);
    setBotStatusText(null);
    setLoading(true);
    Promise.all([
      api.email.getSettings(),
      api.email.previewTodayPlan(),
      api.email.getCloudSettings(),
    ])
      .then(async ([s, p, c]) => {
        setSettings(s);
        setPreview(p);
        const initialRecip = s.recipientEmail || defaultEmail || '';
        setRecipientEmail(initialRecip);
        setSmtpUser(s.smtpUser || initialRecip);
        setSmtpPass(s.smtpPass || '');
        setSmtpHost(s.smtpHost || 'smtp.gmail.com');
        setSmtpPort(s.smtpPort || 465);

        let effectiveCloud = c;
        if (!c.syncToken) {
          effectiveCloud = await api.email.regenerateCloudToken();
        }
        setCloud(effectiveCloud);
        setWebhookUrl(effectiveCloud.webhookUrl || '');
        setSyncToken(effectiveCloud.syncToken || '');
        setCloudEnabled(effectiveCloud.enabled);
      })
      .catch(err => setErrorMsg((err as Error).message))
      .finally(() => setLoading(false));
  }, [open, initialError, defaultEmail]);

  const persistLocalFields = async (): Promise<EmailSettings> => {
    const cleanEmail = recipientEmail.trim();
    const cleanUser = (smtpUser || cleanEmail).trim();
    const updated = await api.email.updateSettings({
      recipientEmail: cleanEmail,
      smtpUser: cleanUser,
      smtpPass,
      smtpHost: smtpHost.trim() || 'smtp.gmail.com',
      smtpPort: Number(smtpPort) || 465,
      smtpSecure: (Number(smtpPort) || 465) === 465,
    });
    setSettings(updated);
    setSmtpPass(updated.smtpPass);
    return updated;
  };

  const persistCloudFields = async (forceEnable?: boolean): Promise<CloudEmailSyncSettings> => {
    const updated = await api.email.updateCloudSettings({
      webhookUrl: webhookUrl.trim(),
      syncToken: syncToken.trim(),
      enabled: forceEnable !== undefined ? forceEnable : cloudEnabled,
    });
    setCloud(updated);
    setWebhookUrl(updated.webhookUrl);
    setSyncToken(updated.syncToken);
    setCloudEnabled(updated.enabled);
    return updated;
  };

  const handleSaveAndSend = async () => {
    setErrorMsg(null);
    if (!recipientEmail.trim()) {
      setErrorMsg('Please enter your email address first.');
      return;
    }
    setSending(true);
    try {
      const updated = await persistLocalFields();
      if (!updated.smtpPass) {
        toast(`Saved email (${updated.recipientEmail}). Add a 16-char Gmail App Password below to send directly, or use 24/7 Cloud Auto-Reply.`, 'info');
        return;
      }
      const res = await api.email.sendTodayPlan(true);
      if (res.success && !res.previewOnly) {
        toast(`Today's plan emailed to ${res.recipient}!`, 'success');
        onClose();
      } else {
        setErrorMsg(res.message);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send email.');
    } finally {
      setSending(false);
    }
  };

  const handleTestLocal = async () => {
    setErrorMsg(null);
    if (!recipientEmail.trim() || !smtpPass.trim()) {
      setErrorMsg('Enter your email and 16-character Gmail App Password first.');
      return;
    }
    setTesting(true);
    try {
      await persistLocalFields();
      const res = await api.email.testConnection();
      toast(res.message, 'success');
    } catch (err: any) {
      setErrorMsg(err?.message || 'SMTP test failed.');
    } finally {
      setTesting(false);
    }
  };

  const handleCopyText = async () => {
    if (!preview?.textBody) return;
    try {
      await navigator.clipboard.writeText(preview.textBody);
      toast('Today’s study plan copied to clipboard', 'success');
    } catch {
      toast('Could not access clipboard', 'error');
    }
  };

  const handleCopyAppsScript = async () => {
    try {
      const code = await api.email.getAppsScriptCode();
      await navigator.clipboard.writeText(code);
      toast('Apps Script Code.gs copied! Paste it at script.google.com', 'success');
    } catch (err: any) {
      toast(err?.message || 'Could not copy Apps Script code', 'error');
    }
  };

  const handleRegenerateToken = async () => {
    setErrorMsg(null);
    try {
      const updated = await api.email.regenerateCloudToken();
      setCloud(updated);
      setSyncToken(updated.syncToken);
      setShowToken(true);
      toast('Generated new Sync Secret Token. Update SYNC_TOKEN in Google Apps Script Properties too.', 'info');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to generate token');
    }
  };

  const handleCopyToken = async () => {
    if (!syncToken) return;
    try {
      await navigator.clipboard.writeText(syncToken);
      toast('Sync Secret Token copied to clipboard', 'success');
    } catch {
      toast('Could not access clipboard', 'error');
    }
  };

  const handleTestCloud = async () => {
    setErrorMsg(null);
    setBotStatusText(null);
    setCloudBusy(true);
    try {
      await persistCloudFields();
      const res = await api.email.testCloudSync();
      setBotStatusText(res.message);
      toast(res.message, res.hasGeminiKey && res.studentEmailConfigured ? 'success' : 'info');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Cloud connection test failed.');
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSaveAndSyncCloud = async () => {
    setErrorMsg(null);
    setBotStatusText(null);
    setCloudBusy(true);
    try {
      await persistCloudFields(true);
      const res = await api.email.syncCloudNow();
      setBotStatusText(res.message);
      setCloud(await api.email.getCloudSettings());
      toast(res.message, 'success');
      if (res.appliedCount > 0 && onSynced) {
        onSynced();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Cloud sync failed.');
    } finally {
      setCloudBusy(false);
    }
  };

  const handlePollRepliesNow = async () => {
    setErrorMsg(null);
    setBotStatusText(null);
    setCloudBusy(true);
    try {
      await persistCloudFields();
      const res = await api.email.pollCloudRepliesNow();
      const msg = `Checked inbox: handled ${res.handledMessages} reply(ies), applied ${res.changesApplied} change(s).`;
      setBotStatusText(msg);
      toast(msg, 'success');
      if (res.syncResult.appliedCount > 0 && onSynced) {
        onSynced();
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Reply check failed.');
    } finally {
      setCloudBusy(false);
    }
  };

  const handleSendCloudDailyNow = async () => {
    setErrorMsg(null);
    setBotStatusText(null);
    setCloudBusy(true);
    try {
      await persistCloudFields();
      const res = await api.email.sendCloudDailyNow();
      setBotStatusText(res.message);
      toast(res.message, 'success');
    } catch (err: any) {
      setErrorMsg(err?.message || '24/7 daily email trigger failed.');
    } finally {
      setCloudBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Email Today's Study Plan"
      width={620}
      footer={tab === 'local' ? (
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            className="btn btn-sm btn-ghost gap-1.5"
            onClick={() => void handleCopyText()}
            disabled={!preview}
          >
            <Copy size={13} /> Copy Plan Text
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn btn-sm gap-1.5"
              onClick={() => void handleTestLocal()}
              disabled={testing || sending || loading}
            >
              {testing ? <Spinner size={12} /> : <CheckCircle size={13} />} Test SMTP
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary gap-1.5"
              onClick={() => void handleSaveAndSend()}
              disabled={sending || loading}
            >
              {sending ? <Spinner size={12} /> : <Send size={13} />}
              {smtpPass.trim() ? 'Save & Send Email' : 'Save Email'}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            className="btn btn-sm btn-ghost gap-1.5"
            onClick={() => void handleCopyAppsScript()}
          >
            <Copy size={13} /> Copy Code.gs
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn btn-sm gap-1.5"
              onClick={() => void handleTestCloud()}
              disabled={cloudBusy || loading || !webhookUrl.trim()}
            >
              {cloudBusy ? <Spinner size={12} /> : <CheckCircle size={13} />} Test Connection
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary gap-1.5"
              onClick={() => void handleSaveAndSyncCloud()}
              disabled={cloudBusy || loading || !webhookUrl.trim()}
            >
              {cloudBusy ? <Spinner size={12} /> : <RefreshCw size={13} />} Save & Sync Now
            </button>
          </div>
        </div>
      )}
    >
      {loading ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner size={20} />
        </div>
      ) : (
        <div className="space-y-4 text-xs">
          {/* Mode Tabs */}
          <div
            className="grid grid-cols-2 gap-1 rounded-xl border p-1"
            style={{ background: 'var(--color-panel2)', borderColor: 'var(--color-border)' }}
          >
            <button
              type="button"
              onClick={() => { setTab('local'); setErrorMsg(null); }}
              className={`rounded-lg py-1.5 px-3 text-xs font-semibold transition-all ${
                tab === 'local'
                  ? 'bg-blue-600 text-white shadow'
                  : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
              }`}
            >
              Quick Send (Desktop SMTP)
            </button>
            <button
              type="button"
              onClick={() => { setTab('cloud'); setErrorMsg(null); }}
              data-testid="tab-cloud-auto-reply"
              className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 px-3 text-xs font-semibold transition-all ${
                tab === 'cloud'
                  ? 'bg-emerald-600 text-white shadow'
                  : 'text-[var(--color-muted)] hover:text-[var(--color-text)]'
              }`}
            >
              <Cloud size={13} />
              <span>24/7 AI Auto-Reply (Laptop Off)</span>
            </button>
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-200">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-red-400" />
              <div className="leading-relaxed">{errorMsg}</div>
            </div>
          )}

          {tab === 'local' ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">
                    Your Email Address (To)
                  </label>
                  <input
                    type="email"
                    placeholder="you@gmail.com"
                    className="input w-full"
                    value={recipientEmail}
                    onChange={e => {
                      const val = e.target.value;
                      setRecipientEmail(val);
                      if (!smtpUser || smtpUser === recipientEmail) {
                        setSmtpUser(val);
                      }
                    }}
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11px] font-medium text-[var(--color-muted)] flex items-center gap-1">
                      <Key size={11} className="text-amber-400" /> Gmail App Password
                    </label>
                    <button
                      type="button"
                      className="text-[10.5px] text-blue-400 hover:underline"
                      onClick={() => setShowPass(!showPass)}
                    >
                      {showPass ? 'Hide' : 'Show'}
                    </button>
                  </div>
                  <input
                    type={showPass ? 'text' : 'password'}
                    placeholder="16-char Google App Password"
                    className="input w-full"
                    value={smtpPass}
                    onChange={e => setSmtpPass(e.target.value)}
                  />
                </div>
              </div>

              <div
                className="rounded-lg border p-2.5 text-[11px] leading-relaxed"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)', color: 'var(--color-muted)' }}
              >
                Gmail blocks normal passwords from desktop apps. Generate a 16-char <strong>App Password</strong> at{' '}
                <span className="text-[var(--color-text)] font-mono">myaccount.google.com/apppasswords</span> (spaces are stripped automatically). Want it to reply even when your laptop is off? Switch to{' '}
                <button type="button" className="text-emerald-400 hover:underline font-medium" onClick={() => setTab('cloud')}>
                  24/7 AI Auto-Reply
                </button>.
                <button
                  type="button"
                  className="ml-2 text-blue-400 hover:underline"
                  onClick={() => setShowAdvanced(!showAdvanced)}
                >
                  {showAdvanced ? 'Hide SMTP server' : 'Custom SMTP server'}
                </button>
              </div>

              {showAdvanced && (
                <div
                  className="grid gap-2.5 sm:grid-cols-3 rounded-lg border p-3"
                  style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
                >
                  <div>
                    <label className="mb-1 block text-[10.5px] text-[var(--color-muted)]">SMTP Username</label>
                    <input
                      type="text"
                      className="input w-full text-xs"
                      value={smtpUser}
                      onChange={e => setSmtpUser(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10.5px] text-[var(--color-muted)]">SMTP Host</label>
                    <input
                      type="text"
                      className="input w-full text-xs"
                      value={smtpHost}
                      onChange={e => setSmtpHost(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10.5px] text-[var(--color-muted)]">Port (SSL)</label>
                    <input
                      type="number"
                      className="input w-full text-xs"
                      value={smtpPort}
                      onChange={e => setSmtpPort(Number(e.target.value) || 465)}
                    />
                  </div>
                </div>
              )}

              {preview && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-[var(--color-text)] flex items-center gap-1.5">
                      <Eye size={12} className="text-blue-400" />
                      Today's Plan Preview ({preview.tasks.length} task{preview.tasks.length === 1 ? '' : 's'} · {preview.totalEstimatedMinutes}m)
                    </span>
                    {settings?.lastSentDate && (
                      <span className="text-[10.5px] text-[var(--color-muted)]">
                        Last sent: {settings.lastSentDate}
                      </span>
                    )}
                  </div>
                  <pre
                    className="max-h-44 overflow-y-auto whitespace-pre-wrap rounded-lg border p-3 font-sans text-[11.5px] leading-relaxed"
                    style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)', color: 'var(--color-text)' }}
                  >
                    {preview.textBody}
                  </pre>
                </div>
              )}
            </>
          ) : (
            <div className="space-y-3.5">
              <div
                className="rounded-xl border p-3 text-[11.5px] leading-relaxed"
                style={{ borderColor: 'rgba(16, 185, 129, 0.3)', background: 'rgba(16, 185, 129, 0.08)' }}
              >
                <div className="font-semibold text-emerald-300 flex items-center gap-1.5 mb-1">
                  <Sparkles size={13} /> How 24/7 Cloud Auto-Reply Works (Laptop Off)
                </div>
                <p className="text-[var(--color-muted)]">
                  A dedicated assistant Gmail runs a free Google Apps Script in Google&apos;s cloud: it sends your morning study email, reads replies from your personal email, updates tasks with Gemini, and replies right back even when your laptop is off. MECHSTUDY OS syncs automatically when opened.
                </p>
              </div>

              {botStatusText && (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-[11.5px] text-emerald-200">
                  {botStatusText}
                </div>
              )}

              {/* Step 1 */}
              <div
                className="rounded-lg border p-3 space-y-2"
                style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[var(--color-text)]">1. Deploy script inside your dedicated Gmail</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary gap-1"
                    onClick={() => void handleCopyAppsScript()}
                  >
                    <Copy size={11} /> Copy Code.gs
                  </button>
                </div>
                <ol className="list-decimal pl-4 space-y-1 text-[11px] text-[var(--color-muted)]">
                  <li>Create a separate Gmail for your study assistant and open <span className="font-mono text-[var(--color-text)]">script.google.com</span> → <strong>New Project</strong>.</li>
                  <li>Replace <span className="font-mono text-[var(--color-text)]">Code.gs</span> with the copied script.</li>
                  <li>Open <strong>Project Settings → Script Properties</strong> and add: <span className="font-mono text-[var(--color-text)]">GEMINI_API_KEY</span>, <span className="font-mono text-[var(--color-text)]">STUDENT_EMAIL</span> (your personal email), and <span className="font-mono text-[var(--color-text)]">SYNC_TOKEN</span> (copied below).</li>
                  <li>Click <strong>Run → setupTriggers</strong> once, then <strong>Deploy → New deployment → Web app</strong> (Execute as <strong>Me</strong>, Access: <strong>Anyone</strong>) and paste the <span className="font-mono text-[var(--color-text)]">/exec</span> URL below.</li>
                </ol>
              </div>

              {/* Step 2 */}
              <div className="space-y-2.5">
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11px] font-medium text-[var(--color-muted)]">
                      Sync Secret Token (paste as <span className="font-mono">SYNC_TOKEN</span> in Apps Script)
                    </label>
                    <div className="flex items-center gap-2">
                      <button type="button" className="text-[10.5px] text-blue-400 hover:underline" onClick={() => setShowToken(!showToken)}>
                        {showToken ? 'Hide' : 'Show'}
                      </button>
                      <button type="button" className="text-[10.5px] text-emerald-400 hover:underline" onClick={() => void handleCopyToken()}>
                        Copy
                      </button>
                      <button type="button" className="text-[10.5px] text-amber-400 hover:underline" onClick={() => void handleRegenerateToken()}>
                        Regenerate
                      </button>
                    </div>
                  </div>
                  <input
                    type={showToken ? 'text' : 'password'}
                    className="input w-full font-mono text-[11px]"
                    value={syncToken}
                    onChange={e => setSyncToken(e.target.value)}
                    placeholder="Random secret shared with Apps Script"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--color-muted)]">
                    Google Apps Script Web App URL (<span className="font-mono">https://script.google.com/macros/s/.../exec</span>)
                  </label>
                  <input
                    type="url"
                    className="input w-full text-xs"
                    value={webhookUrl}
                    onChange={e => setWebhookUrl(e.target.value)}
                    placeholder="https://script.google.com/macros/s/.../exec"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label className="flex cursor-pointer items-center gap-2 text-[11.5px]">
                    <input
                      type="checkbox"
                      className="checkbox"
                      checked={cloudEnabled}
                      onChange={e => setCloudEnabled(e.target.checked)}
                    />
                    <span>Auto-sync on startup &amp; task edits</span>
                  </label>

                  {webhookUrl.trim() && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        className="btn btn-xs gap-1"
                        onClick={() => void handlePollRepliesNow()}
                        disabled={cloudBusy}
                        title="Ask the cloud bot to check Gmail replies now and pull updates"
                      >
                        <RefreshCw size={11} /> Check Replies Now
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs gap-1"
                        onClick={() => void handleSendCloudDailyNow()}
                        disabled={cloudBusy}
                        title="Push latest tasks and test sending today's 24/7 AI morning email"
                      >
                        <Send size={11} /> Send 24/7 AI Mail
                      </button>
                    </div>
                  )}
                </div>

                {cloud?.lastSyncAt && (
                  <div className="text-[10.5px] text-[var(--color-muted)]">
                    Last synced: {new Date(cloud.lastSyncAt).toLocaleString()}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

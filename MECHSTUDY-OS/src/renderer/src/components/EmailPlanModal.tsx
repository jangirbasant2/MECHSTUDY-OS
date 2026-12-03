import React from 'react';
import {
  AlertTriangle, CheckCircle, Copy, Eye, Key, Send,
} from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../store';
import { Modal, Spinner } from './ui';
import type { EmailSettings, TodayPlanEmailContent } from '../../../shared/types';

export function EmailPlanModal({
  open,
  initialError,
  defaultEmail,
  onClose,
}: {
  open: boolean;
  initialError: string | null;
  defaultEmail: string;
  onClose: () => void;
}) {
  const toast = useApp(s => s.toast);
  const [settings, setSettings] = React.useState<EmailSettings | null>(null);
  const [preview, setPreview] = React.useState<TodayPlanEmailContent | null>(null);
  const [recipientEmail, setRecipientEmail] = React.useState('');
  const [smtpUser, setSmtpUser] = React.useState('');
  const [smtpPass, setSmtpPass] = React.useState('');
  const [smtpHost, setSmtpHost] = React.useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = React.useState(465);
  const [showPass, setShowPass] = React.useState(false);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setErrorMsg(initialError);
    setLoading(true);
    Promise.all([api.email.getSettings(), api.email.previewTodayPlan()])
      .then(([s, p]) => {
        setSettings(s);
        setPreview(p);
        const initialRecip = s.recipientEmail || defaultEmail || '';
        setRecipientEmail(initialRecip);
        setSmtpUser(s.smtpUser || initialRecip);
        setSmtpPass(s.smtpPass || '');
        setSmtpHost(s.smtpHost || 'smtp.gmail.com');
        setSmtpPort(s.smtpPort || 465);
      })
      .catch(err => setErrorMsg((err as Error).message))
      .finally(() => setLoading(false));
  }, [open, initialError, defaultEmail]);

  const persistFields = async (): Promise<EmailSettings> => {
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

  const handleSaveAndSend = async () => {
    setErrorMsg(null);
    if (!recipientEmail.trim()) {
      setErrorMsg('Please enter your email address first.');
      return;
    }
    setSending(true);
    try {
      const updated = await persistFields();
      if (!updated.smtpPass) {
        toast(`Saved email (${updated.recipientEmail}). Add a 16-char Gmail App Password below to send directly to your inbox, or copy the plan text.`, 'info');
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

  const handleTest = async () => {
    setErrorMsg(null);
    if (!recipientEmail.trim() || !smtpPass.trim()) {
      setErrorMsg('Enter your email and 16-character Gmail App Password first.');
      return;
    }
    setTesting(true);
    try {
      await persistFields();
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

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Email Today's Study Plan"
      width={580}
      footer={(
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
              onClick={() => void handleTest()}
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
      )}
    >
      {loading ? (
        <div className="flex h-40 items-center justify-center">
          <Spinner size={20} />
        </div>
      ) : (
        <div className="space-y-4 text-xs">
          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-red-200">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-red-400" />
              <div className="leading-relaxed">{errorMsg}</div>
            </div>
          )}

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

          <div className="rounded-lg border p-2.5 text-[11px] leading-relaxed"
            style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)', color: 'var(--color-muted)' }}>
            Gmail blocks normal account passwords from desktop apps. Turn on 2-Step Verification in Google Account → generate an <strong>App Password</strong> at <span className="text-[var(--color-text)] font-mono">myaccount.google.com/apppasswords</span> and paste it above (spaces are stripped automatically).
            <button
              type="button"
              className="ml-2 text-blue-400 hover:underline"
              onClick={() => setShowAdvanced(!showAdvanced)}
            >
              {showAdvanced ? 'Hide SMTP server' : 'Custom SMTP server'}
            </button>
          </div>

          {showAdvanced && (
            <div className="grid gap-2.5 sm:grid-cols-3 rounded-lg border p-3"
              style={{ borderColor: 'var(--color-border)', background: 'var(--color-panel2)' }}>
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
        </div>
      )}
    </Modal>
  );
}

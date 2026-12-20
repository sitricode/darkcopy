'use client';

import { useLegacyView } from '@/components/ViewMode';
import { Busy } from '@/components/LoadingSkeleton';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import {
  getAdminStats,
  getAdminPastes,
  getAdminFiles,
  deleteAdminPaste,
  deleteAdminFile,
  purgeExpired,
  getAdminReports,
  updateAdminReportStatus,
  deleteAdminReport,
  getAdminBackups,
  createAdminBackup,
  restoreRecentAdminBackup,
  restoreUploadedAdminBackup,
  getAdminBackupDownloadUrl,
} from '@/lib/api';
import { APIError, REPORT_REASONS } from '@/lib/types';
import type { AdminStats, AdminPasteItem, AdminFileItem, AdminReport, ReportStatus, AdminBackupItem, AdminRestoreResult } from '@/lib/types';
import { formatRelativeTime, formatFileSize } from '@/lib/utils';
import { AdminSettingsForm } from '@/components/AdminSettingsForm';

const TOKEN_STORAGE_KEY = 'darkcopy_admin_token';
const tokenListeners = new Set<() => void>();

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}
function subscribeToken(cb: () => void): () => void { tokenListeners.add(cb); const onS = (e: StorageEvent) => { if (e.key === TOKEN_STORAGE_KEY) cb(); }; window.addEventListener('storage', onS); return () => { tokenListeners.delete(cb); window.removeEventListener('storage', onS); }; }
function notifyTokenListeners(): void { tokenListeners.forEach((l) => l()); }
function setStoredToken(token: string): void { sessionStorage.setItem(TOKEN_STORAGE_KEY, token); notifyTokenListeners(); }
function clearStoredToken(): void { sessionStorage.removeItem(TOKEN_STORAGE_KEY); notifyTokenListeners(); }

const VISIBILITY_LABELS: Record<string, string> = { public: 'Public', unlisted: 'Unlisted', password_protected: 'Password Protected' };
const REASON_LABELS: Record<string, string> = Object.fromEntries(REPORT_REASONS.map((r) => [r.value, r.label]));
function reasonLabel(reason: string): string { return REASON_LABELS[reason] ?? reason; }
function isExpired(expiresAt: string | null): boolean { if (!expiresAt) return false; return new Date(expiresAt).getTime() < Date.now(); }

const PAGE_SIZE = 50;

function storageLabel(bytes: number) {
  if (bytes < 1024 ** 3) return formatFileSize(bytes);
  const exponent = bytes >= 1024 ** 4 ? 4 : 3;
  return `${Number((bytes / 1024 ** exponent).toFixed(2))} ${exponent === 4 ? 'TB' : 'GB'}`;
}

/** Debounced value hook — returns the value after a delay. */
function usePagedSearch(value: string, delay: number) {
  const [page, setPage] = useState(0);
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (value === debounced) return;
    const t = setTimeout(() => { setDebounced(value); setPage(0); }, delay);
    return () => clearTimeout(t);
  }, [value, delay, debounced]);
  return [debounced, page, setPage] as const;
}

const REPORT_STATUS_LABELS: Record<string, string> = { pending: 'Pending', reviewed: 'Reviewed', dismissed: 'Dismissed' };

function TabBar({ tabs, current, onChange }: { tabs: { key: string; label: string; count?: number; alert?: boolean }[]; current: string; onChange: (k: string) => void }) {
  if (useLegacyView()) return (
    <div className="dc-admin-tabs flex gap-1 border-b-2 border-surface-variant overflow-x-auto scrollbar-none whitespace-nowrap -mx-4 px-4 sm:mx-0 sm:px-0">
      {tabs.map((t) => (
        <button key={t.key} type="button" onClick={() => onChange(t.key)}
          className={`shrink-0 min-h-[44px] px-4 py-2 text-xs font-mono uppercase tracking-wider transition-colors ${
            current === t.key
              ? 'border-b-2 border-secondary text-secondary'
              : 'text-on-surface-variant hover:text-secondary'
          }`}>
          {t.label}{t.count !== undefined ? ` (${t.count})` : ''}
          {t.alert && t.count && t.count > 0 ? <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-danger-red px-1.5 py-0.5 text-[10px] leading-none text-on-fill">{t.count}</span> : ''}
        </button>
      ))}
    </div>
  );
  return (
    <nav className="dc-admin-tabs" aria-label="Admin sections">
      {tabs.map((t) => (
        <button key={t.key} type="button" onClick={() => onChange(t.key)} aria-current={current === t.key || undefined}
          className={current === t.key ? 'dc-is-active' : undefined}>
          <span>{t.label}</span>
          {t.count !== undefined && (
            <b className={t.alert && t.count > 0 ? 'dc-tab-count dc-tab-alert' : 'dc-tab-count'}>{t.count}</b>
          )}
        </button>
      ))}
    </nav>
  );
}

function StatCard({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  if (useLegacyView()) return (
    <div className="border-2 border-surface-variant bg-surface-container-lowest p-4">
      <p className="text-label-caps text-outline">{label}</p>
      <p className={`mt-1 text-xl font-mono font-bold ${highlight ? 'text-danger-red' : 'text-secondary'}`}>{value}</p>
    </div>
  );
  return (
    <div className="dc-stat-card">
      <p>{label}</p>
      <strong className={highlight ? 'dc-stat-danger' : undefined}>{value}</strong>
    </div>
  );
}

function TokenGate() {
  const legacy = useLegacyView();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || loading) return;
    setLoading(true); setError(null);
    try {
      await getAdminStats(trimmed);
      setStoredToken(trimmed);
    } catch (err) {
      setError(err instanceof APIError ? (err.status === 404 ? 'Admin API is not active on the server.' : 'Invalid admin token.') : 'An error occurred.');
      setLoading(false);
    }
  };

  return (
    <div className="dc-admin-gate mx-auto flex w-full max-w-md flex-col items-center px-4 py-12">
      <div className="w-full border-2 border-surface-variant bg-surface-container-lowest p-6 sm:p-8">
        <div className="mb-5 flex justify-center">
          {legacy ? <span className="text-3xl text-secondary font-mono">[!]</span> : (
            <svg className="dc-shield" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
              <path d="M12 2 3.5 5v6q0 7 8.5 11 8.5-4 8.5-11V5Z" />
              <path d="m8.5 12 2.3 2.3 4.8-5" />
            </svg>
          )}
        </div>
        <h1 className="mb-1 text-center font-mono text-lg text-secondary uppercase tracking-wider">Admin access</h1>
        <p className="mb-6 text-center text-xs font-mono text-on-surface-variant">Enter your admin token to continue.</p>
        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-2">
            <label htmlFor="admin-token" className="text-label-caps text-secondary">Admin token</label>
            <input type="password" id="admin-token" value={token} onChange={(e) => setToken(e.target.value)}
              disabled={loading} autoComplete="off" autoFocus placeholder={legacy ? "********" : "Enter token"}
              className="w-full min-h-[44px] border-2 border-surface-variant bg-surface-container-lowest px-3 py-2.5 text-on-surface placeholder-on-surface-variant font-mono text-sm focus:border-secondary focus:shadow-[0_0_10px_rgba(76,215,246,0.2)] disabled:cursor-not-allowed disabled:opacity-60" />
          </div>
          {error && <div role="alert" className="border-2 border-danger-red bg-error-container/20 px-4 py-3"><p className="text-sm font-mono text-error">{error}</p></div>}
          <button type="submit" disabled={loading}
            className="inline-flex min-h-[44px] w-full items-center justify-center border-2 border-secondary text-secondary px-6 py-2.5 font-mono font-bold text-sm uppercase tracking-wider transition-all duration-200 hover:bg-secondary hover:text-on-fill active:translate-y-[2px] disabled:opacity-60">
            {loading ? <Busy inline label="Verifying" /> : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}

type Tab = 'overview' | 'pastes' | 'files' | 'reports' | 'settings' | 'backups';

function Dashboard({ token, onLogout }: { token: string; onLogout: () => void }) {
  const legacy = useLegacyView();
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [pastes, setPastes] = useState<AdminPasteItem[]>([]);
  const [files, setFiles] = useState<AdminFileItem[]>([]);
  const [reports, setReports] = useState<AdminReport[]>([]);
  const [tab, setTab] = useState<Tab>('overview');
  const [loading, setLoading] = useState(true);
  const [loadingPastes, setLoadingPastes] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [loadingReports, setLoadingReports] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [busyReportId, setBusyReportId] = useState<string | null>(null);
  const [purging, setPurging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Pagination + search state for pastes and files
  const [pasteSearch, setPasteSearch] = useState('');
  const [pasteTotal, setPasteTotal] = useState(0);
  const [fileSearch, setFileSearch] = useState('');
  const [fileTotal, setFileTotal] = useState(0);

  const [debouncedPasteSearch, pastePage, setPastePage] = usePagedSearch(pasteSearch, 300);
  const [debouncedFileSearch, filePage, setFilePage] = usePagedSearch(fileSearch, 300);

  const reload = useCallback(() => { setLoading(true); setReloadKey((k) => k + 1); }, []);
  const topPastes = stats?.top_pastes || [];
  const topFiles = stats?.top_files || [];

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await getAdminStats(token); if (cancelled) return; setStats(s); setError(null);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof APIError && (err.status === 401 || err.status === 404)) { onLogout(); return; }
        setError('Failed to load admin statistics.');
      } finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [token, onLogout, reloadKey]);

  useEffect(() => {
    if (tab !== 'pastes') return; let cancelled = false;
    (async () => { try { setLoadingPastes(true); const r = await getAdminPastes(token, PAGE_SIZE, pastePage * PAGE_SIZE, debouncedPasteSearch || undefined); if (cancelled) return; setPastes(r.pastes ?? []); setPasteTotal(r.total ?? 0); setError(null); } catch (err) { if (cancelled) return; if (err instanceof APIError && (err.status === 401 || err.status === 404)) { onLogout(); return; } setError('Failed to load paste list.'); } finally { if (!cancelled) setLoadingPastes(false); } })();
    return () => { cancelled = true; };
  }, [token, onLogout, tab, reloadKey, pastePage, debouncedPasteSearch]);

  useEffect(() => {
    if (tab !== 'files') return; let cancelled = false;
    (async () => { try { setLoadingFiles(true); const r = await getAdminFiles(token, PAGE_SIZE, filePage * PAGE_SIZE, debouncedFileSearch || undefined); if (cancelled) return; setFiles(r.files ?? []); setFileTotal(r.total ?? 0); setError(null); } catch (err) { if (cancelled) return; if (err instanceof APIError && (err.status === 401 || err.status === 404)) { onLogout(); return; } setError('Failed to load file list.'); } finally { if (!cancelled) setLoadingFiles(false); } })();
    return () => { cancelled = true; };
  }, [token, onLogout, tab, reloadKey, filePage, debouncedFileSearch]);

  useEffect(() => {
    if (tab !== 'reports') return; let cancelled = false;
    (async () => { try { setLoadingReports(true); const r = await getAdminReports(token); if (cancelled) return; setReports(r.reports ?? []); setError(null); } catch (err) { if (cancelled) return; if (err instanceof APIError && (err.status === 401 || err.status === 404)) { onLogout(); return; } setError('Failed to load report list.'); } finally { if (!cancelled) setLoadingReports(false); } })();
    return () => { cancelled = true; };
  }, [token, onLogout, tab, reloadKey]);

  const handleDeletePaste = async (slug: string) => {
    if (!window.confirm(`Delete paste "${slug}"?`)) return;
    setBusySlug(slug);
    try { await deleteAdminPaste(token, slug); setPastes((p) => p.filter((x) => x.slug !== slug)); setStats((s) => s ? { ...s, total_pastes: Math.max(0, s.total_pastes - 1) } : s); } catch { setError(`Failed to delete paste "${slug}".`); } finally { setBusySlug(null); }
  };

  const handleDeleteFile = async (slug: string) => {
    if (!window.confirm(`Delete file "${slug}"?`)) return;
    setBusySlug(slug);
    try { await deleteAdminFile(token, slug); setFiles((f) => f.filter((x) => x.slug !== slug)); setStats((s) => s ? { ...s, total_files: Math.max(0, s.total_files - 1) } : s); } catch { setError(`Failed to delete file "${slug}".`); } finally { setBusySlug(null); }
  };

  const handleReportStatus = async (id: string, status: ReportStatus) => {
    setBusyReportId(id);
    try { await updateAdminReportStatus(token, id, status); setReports((prev) => prev.map((r) => (r.id === id ? { ...r, status } : r))); } catch { setError('Failed to update report status.'); } finally { setBusyReportId(null); }
  };

  const handleDeleteReportedContent = async (id: string, resourceType: 'paste' | 'file', slug: string) => {
    const label = resourceType === 'file' ? 'file' : 'paste';
    if (!window.confirm(`Delete reported ${label} "${slug}"?`)) return;
    setBusyReportId(id);
    try {
      if (resourceType === 'file') { await deleteAdminFile(token, slug); setFiles((f) => f.filter((x) => x.slug !== slug)); setStats((s) => s ? { ...s, total_files: Math.max(0, s.total_files - 1) } : s); }
      else { await deleteAdminPaste(token, slug); setPastes((p) => p.filter((x) => x.slug !== slug)); setStats((s) => s ? { ...s, total_pastes: Math.max(0, s.total_pastes - 1) } : s); }
      await deleteAdminReport(token, id).catch(() => {});
      setReports((prev) => prev.filter((r) => r.id !== id));
    } catch (err) {
      if (err instanceof APIError && err.status === 404) { await deleteAdminReport(token, id).catch(() => {}); setReports((prev) => prev.filter((r) => r.id !== id)); return; }
      setError(`Failed to delete ${label} "${slug}".`);
    } finally { setBusyReportId(null); }
  };

  const handleDeleteReport = async (id: string) => { if (!window.confirm('Delete this report?')) return; setBusyReportId(id); try { await deleteAdminReport(token, id); setReports((prev) => prev.filter((r) => r.id !== id)); } catch { setError('Failed to delete report.'); } finally { setBusyReportId(null); } };

  const handlePurge = async () => {
    if (!window.confirm('Purge all expired items?')) return;
    setPurging(true); setError(null); setNotice(null);
    try {
      const { deleted } = await purgeExpired(token);
      setNotice(deleted > 0 ? `${deleted} expired items have been purged.` : 'No expired items found.');
      reload();
    } catch (err) { if (err instanceof APIError && (err.status === 401 || err.status === 404)) { onLogout(); return; } setError('Failed to purge.'); } finally { setPurging(false); }
  };

  return (
    <div className="dc-console space-y-6">
      {legacy ? <>
      <div className="border-2 border-secondary bg-secondary/5 px-4 py-3">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1.5" aria-hidden="true"><span className="w-2.5 h-2.5 rounded-full bg-success-green animate-terminal-blink" /></div>
            <h1 className="font-mono text-sm text-secondary uppercase tracking-wider">{'>'} Admin panel</h1>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <button type="button" onClick={handlePurge} disabled={loading || purging}
              className="inline-flex min-h-[44px] items-center justify-center border-2 border-tertiary text-tertiary px-4 py-1.5 text-xs font-mono uppercase tracking-wider transition-all hover:bg-tertiary hover:text-on-fill active:translate-y-[1px] disabled:opacity-60">
              {purging ? <Busy inline label="Purging" /> : 'Purge expired'}
            </button>
            <button type="button" onClick={reload} disabled={loading}
              className="inline-flex min-h-[44px] items-center justify-center border-2 border-surface-variant text-on-surface-variant px-4 py-1.5 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary active:translate-y-[1px] disabled:opacity-60">
              Reload
            </button>
            <button type="button" onClick={onLogout}
              className="inline-flex min-h-[44px] items-center justify-center border-2 border-hot-pink text-hot-pink px-4 py-1.5 text-xs font-mono uppercase tracking-wider transition-all hover:bg-hot-pink hover:text-on-fill active:translate-y-[1px]">
              Log out
            </button>
          </div>
        </div>
      </div>

      {notice && <div role="status" className="border-2 border-success-green bg-success-green/10 px-4 py-3"><p className="text-sm font-mono text-success-green">✓ {notice}</p></div>}
      {error && <div role="alert" className="border-2 border-danger-red bg-error-container/20 px-4 py-3"><p className="text-sm font-mono text-error">{error}</p></div>}
      </> : <>
      <div className="dc-admin-head">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="dc-admin-dot" aria-hidden="true" />
            <h1>Admin panel</h1>
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <button type="button" onClick={handlePurge} disabled={loading || purging} className="dc-btn">
              {purging ? <Busy inline label="Purging" /> : 'Purge expired'}
            </button>
            <button type="button" onClick={reload} disabled={loading} className="dc-btn">
              Reload
            </button>
            <button type="button" onClick={onLogout} className="dc-btn dc-btn-danger">
              Log out
            </button>
          </div>
        </div>
      </div>

      {notice && <div role="status" className="dc-notice dc-notice-ok"><p>{notice}</p></div>}
      {error && <div role="alert" className="dc-notice dc-notice-error"><p>{error}</p></div>}
      </>}

      <TabBar
        tabs={[
          { key: 'overview', label: 'Overview' },
          { key: 'pastes', label: 'Pastes', count: stats ? stats.total_pastes : undefined },
          { key: 'files', label: 'Files', count: stats ? stats.total_files : undefined },
          { key: 'reports', label: 'Reports', count: stats ? stats.pending_reports : undefined, alert: true },
          { key: 'settings', label: 'Settings' },
          { key: 'backups', label: legacy ? 'Backup & Restore' : 'Backups' },
        ]}
        current={tab} onChange={(k) => setTab(k as Tab)}
      />

      {tab === 'settings' ? (
        <AdminSettingsForm token={token} onUnauthorized={onLogout} />
      ) : tab === 'backups' ? (
        <AdminBackupSection token={token} onUnauthorized={onLogout} />
      ) : loading ? (
        <Busy label="Loading" />
      ) : tab === 'overview' ? (
        <div className="dc-overview space-y-6">
          {/* Stats grid */}
          <div className={legacy ? "grid grid-cols-2 gap-3 sm:grid-cols-4" : "dc-stat-grid"}>
            <StatCard label="Pastes" value={stats ? String(stats.total_pastes) : '...'} />
            <StatCard label="Files" value={stats ? String(stats.total_files) : '...'} />
            <StatCard label="Storage" value={stats && stats.total_bytes !== undefined ? (legacy ? formatFileSize : storageLabel)(stats.total_bytes) : '...'} />
            <StatCard label="Pending reports" value={stats ? String(stats.pending_reports) : '...'} highlight={!!(stats && stats.pending_reports > 0)} />
          </div>

          {/* S3 Sharding */}
          {stats && stats.provider_stats && stats.provider_stats.length > 0 && (
            <div className="border-2 border-surface-variant bg-surface-container-lowest">
              <div className="flex items-center gap-2 px-4 py-2 bg-surface-container-low border-b-2 border-surface-variant">
                {legacy ? <span className="text-label-caps text-secondary">S3 DISTRIBUTION MONITOR</span> : <h2>Storage by provider</h2>}
              </div>
              <div className="dc-providers grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
                {stats.provider_stats.map((p) => {
                  const totalBytes = stats.total_bytes || 1;
                  const percentage = Math.min(100, Math.round((p.size_bytes / totalBytes) * 100));
                  return (
                    <div key={p.provider_name} className="border-2 border-surface-variant bg-terminal-bg p-4">
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="font-mono text-sm text-secondary">{legacy && '> '}{p.provider_name}</span>
                        <span className="text-label-caps text-secondary">{percentage}%</span>
                      </div>
                      <div className="space-y-1 mb-3">
                        <div className="flex justify-between text-xs font-mono text-on-surface-variant">
                          <span>{legacy ? 'STORAGE' : 'Storage'}</span><span className="text-on-surface">{(legacy ? formatFileSize : storageLabel)(p.size_bytes)}</span>
                        </div>
                        <div className="flex justify-between text-xs font-mono text-on-surface-variant">
                          <span>{legacy ? 'FILES' : 'Files'}</span><span className="text-on-surface">{p.files_count}</span>
                        </div>
                      </div>
                      <div className="h-2 border border-surface-variant bg-terminal-bg">
                        <div className="h-full bg-secondary" style={{ width: `${percentage}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Top 5 */}
          <div className="dc-ranks grid gap-6 lg:grid-cols-2">
            <div className="border-2 border-surface-variant bg-surface-container-lowest overflow-hidden">
              <div className="flex items-center gap-2 px-4 py-2 bg-surface-container-low border-b-2 border-surface-variant">
                {legacy ? <span className="text-label-caps text-secondary">TOP 5 PASTES (VIEWS)</span> : <h2>Most viewed pastes</h2>}
              </div>
              <div className="divide-y-2 divide-surface-variant">
                {topPastes.length === 0 ? (
                  <p className="p-4 text-xs font-mono text-on-surface-variant text-center">No data.</p>
                ) : topPastes.map((p, idx) => (
                  <div key={p.slug} className="flex items-center justify-between px-4 py-3 gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-mono text-outline w-4 shrink-0">#{idx + 1}</span>
                        <a href={`/${p.slug}`} target="_blank" rel="noopener noreferrer" className="truncate text-sm font-mono text-on-surface hover:text-secondary">{p.title.trim() || 'Untitled'}</a>
                      </div>
                      <p className="text-xs font-mono text-on-surface-variant pl-6 truncate"><code>{p.slug}</code> • {p.language}</p>
                    </div>
                    <span className="shrink-0 border border-secondary text-secondary px-2 py-0.5 text-[10px] font-mono">{p.views || 0}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="border-2 border-surface-variant bg-surface-container-lowest overflow-hidden">
              <div className="flex items-center gap-2 px-4 py-2 bg-surface-container-low border-b-2 border-surface-variant">
                {legacy ? <span className="text-label-caps text-secondary">TOP 5 FILES (DOWNLOADS)</span> : <h2>Most downloaded files</h2>}
              </div>
              <div className="divide-y-2 divide-surface-variant">
                {topFiles.length === 0 ? (
                  <p className="p-4 text-xs font-mono text-on-surface-variant text-center">No data.</p>
                ) : topFiles.map((f, idx) => (
                  <div key={f.slug} className="flex items-center justify-between px-4 py-3 gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-mono text-outline w-4 shrink-0">#{idx + 1}</span>
                        <a href={`/f/${f.slug}`} target="_blank" rel="noopener noreferrer" className="truncate text-sm font-mono text-on-surface hover:text-secondary">{f.filename}</a>
                      </div>
                      <p className="text-xs font-mono text-on-surface-variant pl-6 truncate"><code>{f.slug}</code> • {formatFileSize(f.size_bytes)}</p>
                    </div>
                    <span className="shrink-0 border border-secondary text-secondary px-2 py-0.5 text-[10px] font-mono">{f.downloads || 0}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : tab === 'pastes' ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <input type={legacy ? "text" : "search"} aria-label="Search pastes" value={pasteSearch} onChange={(e) => setPasteSearch(e.target.value)}
              placeholder="Search pastes by title, slug, or content..."
              className="flex-1 min-h-[44px] border-2 border-surface-variant bg-surface-container-lowest px-3 py-2 text-on-surface placeholder-on-surface-variant font-mono text-sm focus:border-secondary" />
            {pasteTotal > 0 && <span className="shrink-0 text-xs font-mono text-on-surface-variant">{pasteTotal} result{pasteTotal !== 1 ? 's' : ''}</span>}
          </div>
          {loadingPastes ? <Busy label="Loading pastes" /> : (
            <>
              <ListSection items={pastes} busySlug={busySlug} onDelete={handleDeletePaste} type="paste" />
              {pasteTotal > PAGE_SIZE && (
                <div className="flex items-center justify-between px-2">
                  <button type="button" onClick={() => setPastePage((p) => Math.max(0, p - 1))} disabled={pastePage === 0}
                    className="inline-flex min-h-[44px] items-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-40 disabled:cursor-not-allowed">
                    {legacy ? '[ PREV ]' : 'Previous'}
                  </button>
                  <span className="text-xs font-mono text-on-surface-variant">Page {pastePage + 1} of {Math.ceil(pasteTotal / PAGE_SIZE)}</span>
                  <button type="button" onClick={() => setPastePage((p) => p + 1)} disabled={(pastePage + 1) * PAGE_SIZE >= pasteTotal}
                    className="inline-flex min-h-[44px] items-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-40 disabled:cursor-not-allowed">
                    {legacy ? '[ NEXT ]' : 'Next'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ) : tab === 'files' ? (
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <input type={legacy ? "text" : "search"} aria-label="Search files" value={fileSearch} onChange={(e) => setFileSearch(e.target.value)}
              placeholder="Search files by filename or slug..."
              className="flex-1 min-h-[44px] border-2 border-surface-variant bg-surface-container-lowest px-3 py-2 text-on-surface placeholder-on-surface-variant font-mono text-sm focus:border-secondary" />
            {fileTotal > 0 && <span className="shrink-0 text-xs font-mono text-on-surface-variant">{fileTotal} result{fileTotal !== 1 ? 's' : ''}</span>}
          </div>
          {loadingFiles ? <Busy label="Loading files" /> : (
            <>
              <ListSection items={files} busySlug={busySlug} onDelete={handleDeleteFile} type="file" />
              {fileTotal > PAGE_SIZE && (
                <div className="flex items-center justify-between px-2">
                  <button type="button" onClick={() => setFilePage((p) => Math.max(0, p - 1))} disabled={filePage === 0}
                    className="inline-flex min-h-[44px] items-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-40 disabled:cursor-not-allowed">
                    {legacy ? '[ PREV ]' : 'Previous'}
                  </button>
                  <span className="text-xs font-mono text-on-surface-variant">Page {filePage + 1} of {Math.ceil(fileTotal / PAGE_SIZE)}</span>
                  <button type="button" onClick={() => setFilePage((p) => p + 1)} disabled={(filePage + 1) * PAGE_SIZE >= fileTotal}
                    className="inline-flex min-h-[44px] items-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-40 disabled:cursor-not-allowed">
                    {legacy ? '[ NEXT ]' : 'Next'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      ) : loadingReports ? <Busy label="Loading reports" /> : (
        <ReportsTableSection reports={reports} busyId={busyReportId} onStatus={handleReportStatus} onDeleteContent={handleDeleteReportedContent} onDelete={handleDeleteReport} />
      )}
    </div>
  );
}

function ListSection({ items, busySlug, onDelete, type }: { items: (AdminPasteItem | AdminFileItem)[]; busySlug: string | null; onDelete: (slug: string) => void; type: 'paste' | 'file' }) {
  const legacy = useLegacyView();
  if (items.length === 0) return <div className="border-2 border-dashed border-surface-variant bg-surface-container-low px-6 py-12 text-center"><p className="text-xs font-mono text-on-surface-variant">No {type === 'paste' ? 'pastes' : 'files'}.</p></div>;
  return (
    <div className="border-2 border-surface-variant divide-y-2 divide-surface-variant">
      {items.map((item) => {
        const expired = isExpired(item.expires_at);
        return (
          <div key={item.slug} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 bg-surface-container-lowest hover:bg-surface-container-low transition-colors">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <a href={type === 'paste' ? `/${item.slug}` : `/f/${item.slug}`} target="_blank" rel="noopener noreferrer" className="truncate font-mono text-sm text-on-surface hover:text-secondary">{'title' in item ? (item.title?.trim() || 'Untitled') : item.filename}</a>
                {expired && <span className="border border-danger-red text-danger-red px-1.5 py-0.5 text-[10px] font-mono">{legacy ? 'EXPIRED' : 'Expired'}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2 mt-1 text-xs font-mono text-on-surface-variant">
                <code>{item.slug}</code>
                <span>•</span>
                {'language' in item && <><span className="border border-secondary text-secondary px-1.5 py-0.5 text-[10px]">{item.language}</span><span>•</span></>}
                {'size_bytes' in item && <><span>{formatFileSize(item.size_bytes)}</span><span>•</span></>}
                <span>{VISIBILITY_LABELS[item.visibility] ?? item.visibility}</span>
                <span>•</span>
                <span>{formatRelativeTime(item.created_at)}</span>
              </div>
            </div>
            <button type="button" onClick={() => onDelete(item.slug)} disabled={busySlug === item.slug}
              className="inline-flex min-h-[44px] shrink-0 items-center justify-center border-2 border-danger-red text-danger-red px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:bg-danger-red hover:text-on-fill active:translate-y-[1px] disabled:opacity-60">
              {busySlug === item.slug ? '...' : legacy ? '[ DELETE ]' : 'Delete'}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function ReportsTableSection({ reports, busyId, onStatus, onDeleteContent, onDelete }: {
  reports: AdminReport[]; busyId: string | null;
  onStatus: (id: string, status: ReportStatus) => void;
  onDeleteContent: (id: string, type: 'paste' | 'file', slug: string) => void;
  onDelete: (id: string) => void;
}) {
  const legacy = useLegacyView();
  if (reports.length === 0) return <div className="border-2 border-dashed border-surface-variant bg-surface-container-low px-6 py-12 text-center"><p className="text-xs font-mono text-on-surface-variant">No reports yet.</p></div>;
  return (
    <div className="dc-reports space-y-2">
      {reports.map((r) => {
        const href = r.resource_type === 'file' ? `/f/${r.slug}` : `/${r.slug}`;
        const busy = busyId === r.id;
        return (
          <div key={r.id} className="border-2 border-surface-variant bg-surface-container-lowest p-4">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="border border-secondary text-secondary px-2 py-0.5 text-[10px] font-mono">{r.resource_type === 'file' ? 'FILE' : 'PASTE'}</span>
              <span className="border border-hot-pink text-hot-pink px-2 py-0.5 text-[10px] font-mono">{reasonLabel(r.reason)}</span>
              <span className={`border px-2 py-0.5 text-[10px] font-mono ${r.status === 'pending' ? 'border-danger-red text-danger-red' : r.status === 'reviewed' ? 'border-success-green text-success-green' : 'border-outline text-outline'}`}>{REPORT_STATUS_LABELS[r.status] ?? r.status}</span>
              <a href={href} target="_blank" rel="noopener noreferrer" className="text-xs font-mono text-secondary hover:underline">{r.slug}</a>
              <span className="ml-auto text-xs font-mono text-on-surface-variant">{formatRelativeTime(r.created_at)}</span>
            </div>
            {r.details && <p className="whitespace-pre-wrap break-words bg-terminal-bg border border-surface-variant px-3 py-2 text-xs font-mono text-on-surface mb-3">{r.details}</p>}
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {r.status !== 'reviewed' && <button type="button" onClick={() => onStatus(r.id, 'reviewed')} disabled={busy} className="inline-flex min-h-[44px] items-center justify-center border-2 border-success-green text-success-green px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:bg-success-green hover:text-on-fill disabled:opacity-60">{legacy ? 'MARK REVIEWED' : 'Mark reviewed'}</button>}
              {r.status !== 'dismissed' && <button type="button" onClick={() => onStatus(r.id, 'dismissed')} disabled={busy} className="inline-flex min-h-[44px] items-center justify-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-60">{legacy ? 'DISMISS' : 'Dismiss'}</button>}
              {r.status !== 'pending' && <button type="button" onClick={() => onStatus(r.id, 'pending')} disabled={busy} className="inline-flex min-h-[44px] items-center justify-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary disabled:opacity-60">{legacy ? 'RESTORE' : 'Reopen'}</button>}
              <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center justify-center border-2 border-surface-variant text-on-surface-variant px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:border-secondary hover:text-secondary">{legacy ? 'VIEW' : 'View'}</a>
              <button type="button" onClick={() => onDeleteContent(r.id, r.resource_type, r.slug)} disabled={busy} className="inline-flex min-h-[44px] items-center justify-center border-2 border-danger-red bg-danger-red/20 text-danger-red px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:bg-danger-red hover:text-on-fill disabled:opacity-60">{busy ? '...' : legacy ? 'DELETE CONTENT' : 'Delete content'}</button>
              <button type="button" onClick={() => onDelete(r.id)} disabled={busy} className="sm:ml-auto inline-flex min-h-[44px] items-center justify-center border-2 border-danger-red text-danger-red px-3 py-1 text-xs font-mono uppercase tracking-wider transition-all hover:bg-danger-red hover:text-on-fill disabled:opacity-60">{busy ? '...' : legacy ? 'DELETE REPORT' : 'Delete report'}</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AdminBackupSection({ token, onUnauthorized }: { token: string; onUnauthorized: () => void }) {
  const legacy = useLegacyView();
  const [backups, setBackups] = useState<AdminBackupItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [restoringFilename, setRestoringFilename] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [wipeFirst, setWipeFirst] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const fetchBackups = useCallback((signal?: AbortSignal) => {
    return getAdminBackups(token)
      .then((res) => {
        if (!signal?.aborted) setBackups(res.backups ?? []);
      })
      .catch((err) => {
        if (signal?.aborted) return;
        if (err instanceof APIError && (err.status === 401 || err.status === 404)) {
          onUnauthorized();
          return;
        }
        setError('Failed to fetch backup snapshots.');
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  }, [token, onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchBackups(controller.signal);
    return () => controller.abort();
  }, [fetchBackups]);

  const handleCreateSnapshot = async () => {
    setCreating(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await createAdminBackup(token);
      setSuccessMsg(`Backup snapshot created: ${res.backup.filename}`);
      setLoading(true);
      await fetchBackups();
    } catch (err) {
      if (err instanceof APIError && (err.status === 401 || err.status === 404)) {
        onUnauthorized();
        return;
      }
      setError('Failed to create backup snapshot.');
    } finally {
      setCreating(false);
    }
  };

  const handleRestoreSnapshot = async (filename: string) => {
    const actionLabel = wipeFirst ? 'WIPE ALL EXISTING DATABASE DATA and restore' : 'restore and merge';
    if (!window.confirm(`RESTORE WARNING: Are you sure you want to ${actionLabel} snapshot "${filename}"?`)) {
      return;
    }
    setRestoringFilename(filename);
    setError(null);
    setSuccessMsg(null);
    try {
      const res: AdminRestoreResult = await restoreRecentAdminBackup(token, filename, wipeFirst);
      setSuccessMsg(`Successfully restored snapshot (${wipeFirst ? 'Clean Restore' : 'Safe Merge'})! Pastes: ${res.restored_pastes}, Files: ${res.restored_files}, Reports: ${res.restored_reports}${res.settings_updated ? ', Settings reloaded' : ''}.`);
    } catch (err) {
      if (err instanceof APIError && (err.status === 401 || err.status === 404)) {
        onUnauthorized();
        return;
      }
      setError(err instanceof APIError ? err.message : 'Failed to restore snapshot.');
    } finally {
      setRestoringFilename(null);
    }
  };

  const handleDownloadFile = async (filename: string) => {
    try {
      const downloadUrl = getAdminBackupDownloadUrl(token, filename);
      const res = await fetch(downloadUrl, {
        headers: { 'X-Admin-Token': token },
      });
      if (!res.ok) throw new Error('Download failed');
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } catch {
      setError(`Failed to download backup file "${filename}".`);
    }
  };

  const handleUploadRestore = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const actionLabel = wipeFirst ? 'WIPE ALL EXISTING DATABASE DATA and restore' : 'restore and merge';
    if (!window.confirm(`UPLOAD RESTORE WARNING: Are you sure you want to ${actionLabel} from file "${file.name}"?`)) {
      e.target.value = '';
      return;
    }
    setUploading(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res: AdminRestoreResult = await restoreUploadedAdminBackup(token, file, wipeFirst);
      setSuccessMsg(`Successfully restored from JSON file (${wipeFirst ? 'Clean Restore' : 'Safe Merge'})! Pastes: ${res.restored_pastes}, Files: ${res.restored_files}, Reports: ${res.restored_reports}${res.settings_updated ? ', Settings reloaded' : ''}.`);
    } catch (err) {
      if (err instanceof APIError && (err.status === 401 || err.status === 404)) {
        onUnauthorized();
        return;
      }
      setError(err instanceof APIError ? err.message : 'Failed to restore uploaded JSON file.');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  return (
    <div className="dc-backups space-y-6">
      <div className="border-2 border-surface-variant bg-surface-container-lowest p-4 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b-2 border-surface-variant pb-4">
          <div>
            <h2 className="font-mono text-sm font-bold text-secondary uppercase tracking-wider">{legacy ? 'SYSTEM BACKUPS & RESTORE' : 'Backup & restore'}</h2>
            <p className="text-xs font-mono text-on-surface-variant mt-1">
              Create instant server snapshots, download backups, or restore snapshots safely.
            </p>
          </div>
          <button
            type="button"
            onClick={handleCreateSnapshot}
            disabled={creating || loading}
            className="inline-flex min-h-[44px] items-center justify-center border-2 border-secondary text-secondary px-4 py-1.5 text-xs font-mono uppercase tracking-wider transition-all hover:bg-secondary hover:text-on-fill active:translate-y-[1px] disabled:opacity-60"
          >
            {creating ? <Busy inline label="Creating" /> : legacy ? '+ CREATE SNAPSHOT NOW' : 'Create snapshot'}
          </button>
        </div>

        {/* Wipe First Toggle */}
        <div className="border-2 border-surface-variant bg-surface-container-low/40 p-4 space-y-2">
          <div className="flex items-center gap-3">
            <input
              type="checkbox"
              id="wipe-first-toggle"
              checked={wipeFirst}
              onChange={(e) => setWipeFirst(e.target.checked)}
              className="h-4 w-4 rounded border-surface-variant text-danger-red focus:ring-danger-red"
            />
            <label htmlFor="wipe-first-toggle" className="font-mono text-xs font-bold text-on-surface cursor-pointer select-none">
              [!] Clean Restore Mode: Wipe existing database tables before restoring snapshot
            </label>
          </div>
          <p className="text-[11px] font-mono text-on-surface-variant pl-7">
            {wipeFirst
              ? '⚠ DANGER MODE ENABLED: Current pastes, files, and reports in DB will be TRUNCATED before inserting snapshot items.'
              : '✓ SAFE MERGE MODE (Default): Restores missing items and overwrites modified ones while preserving new items created after the backup.'}
          </p>
        </div>

        {successMsg && (
          <div role="status" className="border-2 border-success-green bg-success-green/10 px-4 py-3">
            <p className="text-sm font-mono text-success-green">✓ {successMsg}</p>
          </div>
        )}
        {error && (
          <div role="alert" className="border-2 border-danger-red bg-error-container/20 px-4 py-3">
            <p className="text-sm font-mono text-error">{error}</p>
          </div>
        )}

        {loading ? (
          <Busy label="Loading backup snapshots" />
        ) : backups.length === 0 ? (
          <div className="py-8 text-center border-2 border-dashed border-surface-variant p-6">
            <p className="text-sm font-mono text-on-surface-variant">No backup snapshots found in server storage.</p>
            <button
              type="button"
              onClick={handleCreateSnapshot}
              disabled={creating}
              className="mt-4 inline-flex min-h-[44px] items-center justify-center border-2 border-secondary text-secondary px-4 py-1.5 text-xs font-mono uppercase tracking-wider hover:bg-secondary hover:text-on-fill"
            >
              {legacy ? 'CREATE FIRST SNAPSHOT' : 'Create first snapshot'}
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead>
                <tr className="border-b-2 border-surface-variant text-on-surface-variant uppercase tracking-wider">
                  <th className="py-3 px-3">{legacy ? 'SNAPSHOT FILENAME' : 'Snapshot'}</th>
                  <th className="py-3 px-3">{legacy ? 'FORMAT' : 'Format'}</th>
                  <th className="py-3 px-3">{legacy ? 'SIZE' : 'Size'}</th>
                  <th className="py-3 px-3">{legacy ? 'CREATED' : 'Created'}</th>
                  <th className="py-3 px-3 text-right">{legacy ? 'ACTIONS' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-variant">
                {backups.map((b) => (
                  <tr key={b.filename} className="hover:bg-surface-container-low/50 transition-colors">
                    <td className="py-3 px-3 font-semibold text-secondary">{b.filename}</td>
                    <td className="py-3 px-3">
                      <span className="inline-block border border-outline px-1.5 py-0.5 text-[10px] uppercase font-bold text-outline">
                        {b.format}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-on-surface-variant">{formatFileSize(b.size_bytes)}</td>
                    <td className="py-3 px-3 text-on-surface-variant">{formatRelativeTime(b.created_at)}</td>
                    <td className="py-3 px-3 text-right space-x-2">
                      <button
                        type="button"
                        onClick={() => handleDownloadFile(b.filename)}
                        className="inline-flex min-h-[44px] items-center border border-secondary text-secondary px-2.5 py-1 text-[11px] uppercase tracking-wider hover:bg-secondary hover:text-on-fill transition-colors"
                      >
                        {legacy ? '[ DOWNLOAD ]' : 'Download'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRestoreSnapshot(b.filename)}
                        disabled={restoringFilename === b.filename}
                        className="inline-flex min-h-[44px] items-center border border-warning-orange text-warning-orange px-2.5 py-1 text-[11px] uppercase tracking-wider hover:bg-warning-orange hover:text-on-fill transition-colors disabled:opacity-50"
                      >
                        {restoringFilename === b.filename ? <Busy inline label="Restoring" /> : legacy ? '[ RESTORE ]' : 'Restore'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="border-2 border-surface-variant bg-surface-container-lowest p-4 sm:p-6 space-y-3">
        <h3 className="font-mono text-xs font-bold text-secondary uppercase tracking-wider">{legacy ? 'SAFE UPLOAD RESTORE (.JSON ONLY)' : 'Restore from a JSON file'}</h3>
        <p className="text-xs font-mono text-on-surface-variant">
          Upload an external JSON backup file for strict schema validation & parameterized restoration.
        </p>
        <div className="flex items-center gap-3 pt-2">
          <label className="inline-flex min-h-[44px] cursor-pointer items-center justify-center border-2 border-surface-variant text-on-surface px-4 py-1.5 text-xs font-mono uppercase tracking-wider hover:border-secondary hover:text-secondary">
            <span>{uploading ? <Busy inline label="Uploading and validating" /> : legacy ? 'SELECT JSON FILE TO RESTORE' : 'Choose JSON file'}</span>
            <input
              type="file"
              accept=".json"
              onChange={handleUploadRestore}
              disabled={uploading}
              className={legacy ? "hidden" : "sr-only"}
            />
          </label>
        </div>
      </div>
    </div>
  );
}

export function AdminDashboard() {
  const token = useSyncExternalStore(subscribeToken, readStoredToken, () => null);
  const handleLogout = useCallback(() => { clearStoredToken(); }, []);
  return <div className="dc-admin">{token ? <Dashboard token={token} onLogout={handleLogout} /> : <TokenGate />}</div>;
}

export default AdminDashboard;
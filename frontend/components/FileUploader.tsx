'use client';
import { useLegacyView } from '@/components/ViewMode';

import { ShareResult } from './event-horizon/ShareResult';

import { Busy } from '@/components/LoadingSkeleton';

import { useEffect, useRef, useState } from 'react';
import { Icon } from './event-horizon/Workspace';
import { preferredExpiry, ShareSettings } from './event-horizon/ShareSettings';
import { useDraftGuard } from './event-horizon/useDraftGuard';
import { formatFileSize } from '@/lib/utils';
import type { ExpiryOption, UploadResponse } from '@/lib/types';
import { startUpload, getUploadStatus } from '@/lib/api';

const FIELD_CLASS =
  'w-full min-h-[44px] border-2 border-surface-variant bg-surface-container-lowest px-3 py-2.5 ' +
  'text-on-surface placeholder-on-surface-variant font-mono text-sm transition-colors ' +
  'focus:border-secondary focus:shadow-[0_0_10px_rgba(76,215,246,0.2)] disabled:cursor-not-allowed disabled:opacity-60';
interface FileUploaderProps {
  expiryOptions: ExpiryOption[];
  visibilities: string[];
  maxFileSize?: number;
  disabled?: boolean;
  useDirectUpload?: boolean;
}

type UploadStatus = 'idle' | 'uploading' | 'finalizing' | 'success' | 'error';
type UploadAttempt = { controller?: AbortController; timer?: number; xhr?: XMLHttpRequest; finalizing?: boolean };

const VISIBILITY_LABELS: Record<string, string> = {
  public: 'PUBLIC',
  unlisted: 'UNLISTED',
  password_protected: 'PROTECTED',
};

export function visibilityLabel(value: string): string {
  return VISIBILITY_LABELS[value] ?? value.toUpperCase();
}

export function FileUploader({
  expiryOptions,
  visibilities,
  maxFileSize = 100 * 1024 * 1024,
  disabled,
  useDirectUpload,
}: FileUploaderProps) {
  const legacy = useLegacyView();
  const [file, setFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [expiresIn, setExpiresIn] = useState(preferredExpiry(expiryOptions));
  const initialVisibility = visibilities.includes('unlisted') ? 'unlisted' : (visibilities[0] ?? '');
  const [visibility, setVisibility] = useState(initialVisibility);
  const preview = useRef<HTMLImageElement>(null);
  const showImage =
    !!file && file.size <= Math.min(maxFileSize, 12000000) && /^image\/(jpeg|png|webp|gif)$/.test(file.type);
  const [password, setPassword] = useState('');

  const [status, setStatus] = useState<UploadStatus>('idle');
  const [progress, setProgress] = useState<number>();
  const [uploadSpeed, setUploadSpeed] = useState<string>('');
  const [eta, setEta] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [retryCheck, setRetryCheck] = useState<(() => void) | null>(null);
  const [cancelMessage, setCancelMessage] = useState('');
  const [uploadUrl, setUploadUrl] = useState<string>('');
  const [uploadedMd5, setUploadedMd5] = useState<string>('');

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadButtonRef = useRef<HTMLButtonElement>(null);
  const attemptRef = useRef<UploadAttempt | null>(null);

  useEffect(() => {
    if (cancelMessage) uploadButtonRef.current?.focus();
  }, [cancelMessage]);

  useEffect(() => {
    const image = preview.current;
    if (!image || !file || !showImage || status === 'success') return;
    const url = URL.createObjectURL(file);
    image.hidden = false;
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file, showImage, status]);
  const isFinalizing = status === 'finalizing';
  const isUploading = status === 'uploading' || isFinalizing;
  const isFormDisabled = isUploading || disabled;

  const dirty =
    status !== 'success' &&
    Boolean(
      file || password || visibility !== initialVisibility || expiresIn !== preferredExpiry(expiryOptions),
    );
  useDraftGuard(dirty);
  useEffect(() => {
    return () => {
      const attempt = attemptRef.current;
      attemptRef.current = null;
      window.clearTimeout(attempt?.timer);
      attempt?.controller?.abort();
      if (!attempt?.finalizing) attempt?.xhr?.abort();
    };
  }, []);

  const selectFile = (selected: File) => {
    setFile(selected);
    setCancelMessage('');
    setStatus('idle');
    setProgress(0);
    setUploadSpeed('');
    setEta('');
    setUploadUrl('');
    setError(selected.size > maxFileSize ? `Size exceeds max ${formatFileSize(maxFileSize)}` : null);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isFormDisabled) setIsDragging(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setIsDragging(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (isFormDisabled) return;
    const dropped = e.dataTransfer.files;
    if (dropped && dropped.length > 0) selectFile(dropped[0]);
  };
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files;
    if (!isFormDisabled && picked && picked.length > 0) selectFile(picked[0]);
  };
  const openFileDialog = () => {
    if (!isFormDisabled) fileInputRef.current?.click();
  };

  const cancelUpload = () => {
    const attempt = attemptRef.current;
    if (!attempt || attempt.finalizing) return;
    // Invalidate before abort: abort events may be dispatched synchronously.
    attemptRef.current = null;
    attempt.controller?.abort();
    attempt.xhr?.abort();
    setStatus('idle');
    setProgress(undefined);
    setUploadSpeed('');
    setEta('');
    setCancelMessage('Upload stopped in your browser. The server may already have received the file.');
  };

  const handleUpload = () => {
    if (!file || isFormDisabled || attemptRef.current || file.size > maxFileSize || !visibility) return;
    if (visibility === 'password_protected' && !password) {
      setError('Enter a password to upload.');
      return;
    }
    const attempt: UploadAttempt = {};
    attemptRef.current = attempt;
    const isCurrent = () => attemptRef.current === attempt;
    const started = Date.now();
    setStatus('uploading');
    setProgress(undefined);
    setUploadSpeed('');
    setEta('');
    setError(null);
    setCancelMessage('');
    setUploadUrl('');
    setUploadedMd5('');

    const finalize = () => {
      if (!isCurrent() || attempt.finalizing) return;
      attempt.finalizing = true;
      setProgress(100);
      setUploadSpeed('');
      setEta('');
      setStatus('finalizing');
    };
    const onProgress = (e: ProgressEvent) => {
      if (!isCurrent() || attempt.finalizing) return;
      if (e.lengthComputable && e.total > 0) {
        if (e.loaded >= e.total) {
          finalize();
          return;
        }
        setProgress(Math.min(100, Math.floor((e.loaded / e.total) * 100)));

        const duration = (Date.now() - started) / 1000;
        if (duration > 0.1 && e.loaded > 0) {
          const bps = e.loaded / duration;
          setUploadSpeed(formatFileSize(bps) + '/s');

          const remainingBytes = e.total - e.loaded;
          const etaSecs = remainingBytes / bps;
          if (etaSecs > 3600) {
            setEta('> 1h remaining');
          } else if (etaSecs > 60) {
            const mins = Math.floor(etaSecs / 60);
            const secs = Math.round(etaSecs % 60);
            setEta(`${mins}m ${secs}s remaining`);
          } else {
            setEta(`${Math.round(etaSecs)}s remaining`);
          }
        }
      }
    };
    const onError = (msg: string) => {
      if (!isCurrent()) return;
      attemptRef.current = null;
      setError(msg);
      setStatus('error');
    };
    const onSuccess = (raw: string) => {
      if (!isCurrent()) return;
      try {
        const url = new URL(raw, window.location.origin);
        if (!/^https?:$/.test(url.protocol) || !/^\/f\/[^/]+$/.test(url.pathname)) {
          return onError('Invalid file link.');
        }
        attemptRef.current = null;
        setUploadUrl(url.href);
        setStatus('success');
      } catch {
        onError('Invalid file link.');
      }
    };

    if (useDirectUpload) {
      const controller = new AbortController();
      attempt.controller = controller;
      startUpload({
        filename: file.name,
        size_bytes: file.size,
        mime_type: file.type || 'application/octet-stream',
        visibility,
        password: visibility === 'password_protected' ? password : '',
        expires_in: expiresIn,
      }, controller.signal)
        .then((session) => {
          if (!isCurrent()) return;
          if (!session.upload_url || !session.mime_type || !/^[a-zA-Z0-9]+$/.test(session.slug) || session.status !== 'pending') {
            return onError('Invalid upload session.');
          }
          const xhr = new XMLHttpRequest();
          attempt.xhr = xhr;
          xhr.upload.onprogress = onProgress;
          xhr.upload.onload = finalize;
          xhr.onload = () => {
            if (!isCurrent()) return;
            attempt.xhr = undefined;
            if (xhr.status === 200 || xhr.status === 201 || xhr.status === 204) {
              const etag = xhr.getResponseHeader('ETag');
              const md5Hash = etag ? etag.replace(/['"]/g, '').toLowerCase() : '';
              if (md5Hash) setUploadedMd5(md5Hash);

              finalize();
              let deadline = Date.now() + 120000;
              const check = async () => {
                if (!isCurrent()) return;
                try {
                  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
                  const result = await getUploadStatus(session.slug, signal);
                  if (!isCurrent()) return;
                  if (result.slug !== session.slug || result.share_url !== session.share_url) {
                    return onError('Invalid upload status.');
                  }
                  if (result.status === 'active') return onSuccess(result.share_url);
                  if (result.status !== 'pending') return onError('Invalid upload status.');
                } catch (err) {
                  if (!isCurrent()) return;
                  if ((err as { status?: number })?.status === 404) {
                    return onError('Upload session expired or not found.');
                  }
                }
                if (Date.now() >= deadline) {
                  setRetryCheck(() => () => {
                    setRetryCheck(null);
                    deadline = Date.now() + 120000;
                    void check();
                  });
                  return;
                }
                attempt.timer = window.setTimeout(check, 5000);
              };
              void check();
            } else onError('Failed to upload file to storage.');
          };
          xhr.onerror = () => onError('Network error during upload.');
          xhr.open('PUT', session.upload_url);
          xhr.setRequestHeader('Content-Type', session.mime_type);
          xhr.send(file);
        })
        .catch((err) => onError(err.message || 'Could not start upload.'));
    } else {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('visibility', visibility);
      formData.append('expires_in', expiresIn);
      if (visibility === 'password_protected') formData.append('password', password);

      const xhr = new XMLHttpRequest();
      attempt.xhr = xhr;
      xhr.upload.onprogress = onProgress;
      // The proxy POST can publish on its own once its request body is sent.
      xhr.upload.onload = finalize;
      xhr.onload = () => {
        if (!isCurrent()) return;
        if (xhr.status === 201) {
          try {
            const result: UploadResponse = JSON.parse(xhr.responseText);
            if (result.md5_hash) setUploadedMd5(result.md5_hash);
            onSuccess(result.url);
          } catch {
            onError('Invalid server response.');
          }
          return;
        }
        if (xhr.status === 413) {
          onError(`Size exceeds max ${formatFileSize(maxFileSize)}`);
          return;
        }
        let msg = 'Upload failed. Try again.';
        try {
          const p = JSON.parse(xhr.responseText);
          if (p?.error) msg = p.error;
        } catch {}
        onError(msg);
      };
      xhr.onerror = () => onError('Network error during upload.');
      xhr.open('POST', '/api/upload');
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.send(formData);
    }
  };

  const resetForAnother = () => {
    setFile(null);
    setCancelMessage('');
    setStatus('idle');
    setProgress(0);
    setError(null);
    setUploadUrl('');
    setUploadedMd5('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  if (status === 'success')
    return (
      <ShareResult
        url={uploadUrl}
        fileName={file?.name ?? 'File'}
        checksum={uploadedMd5}
        onReset={() => {
          setPassword('');
          setVisibility(initialVisibility);
          setExpiresIn(preferredExpiry(expiryOptions));
          resetForAnother();
        }}
      />
    );

  const motion = isUploading
    ? isFinalizing
      ? 'finalizing'
      : 'uploading'
    : isDragging
      ? 'dragging'
      : error
        ? 'error'
        : 'idle';
  const verification = retryCheck && (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      <span>File sent. Activation isn’t confirmed yet. No need to upload again.</span>
      <button type="button" className={legacy ? 'border-2 px-3 py-2' : 'dc-more min-h-[44px]'} onClick={retryCheck}>
        Check status
      </button>
      <button type="button" className="underline min-h-[44px]" onClick={() => {
        attemptRef.current = null;
        setRetryCheck(null);
        setPassword('');
        resetForAnother();
      }}>Start another upload</button>
    </div>
  );
  const cancelButton = status === 'uploading' && (
    <button
      type="button"
      onClick={cancelUpload}
      className={legacy
        ? 'inline-flex min-h-[44px] items-center border-2 border-surface-variant px-4 py-2 font-mono text-sm text-on-surface hover:border-secondary'
        : 'dc-more min-h-[44px]'}
    >
      Cancel upload
    </button>
  );
  if (legacy)
    return (
      <div className="space-y-6">
        {disabled && (
          <div className="border-2 border-tertiary bg-surface-container-low px-4 py-3">
            <p className="text-sm font-mono text-tertiary">⚠ FILE UPLOAD SUSPENDED: SYSTEM MAINTENANCE</p>
          </div>
        )}

        {/* Upload zone */}
        <div className="space-y-2">
          <span className="text-label-caps text-secondary">
            FILE (MAX {formatFileSize(maxFileSize).toUpperCase()})
          </span>
          <div
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={openFileDialog}
            role="button"
            tabIndex={0}
            aria-label="Upload zone: drag file or tap to select"
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openFileDialog();
              }
            }}
            className={`flex min-h-[200px] cursor-pointer touch-manipulation flex-col items-center justify-center border-2 border-dashed px-6 py-12 text-center transition-all duration-200 ${
              isDragging
                ? 'border-secondary bg-secondary/10'
                : 'border-surface-variant bg-surface-container-lowest hover:border-secondary hover:bg-surface-container-low'
            }`}
          >
            {isDragging ? (
              <p className="text-sm font-mono text-secondary uppercase tracking-wider">RELEASE FILE HERE</p>
            ) : file ? (
              <div className="flex items-center gap-3 text-left w-full min-w-0 justify-center px-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center border-2 border-secondary text-secondary font-mono text-xs">
                  FILE
                </span>
                <div className="min-w-0 max-w-full">
                  <p className="truncate font-mono text-sm text-on-surface">{file.name}</p>
                  <p className="text-xs text-on-surface-variant font-mono">
                    {formatFileSize(file.size)}
                    {file.type ? ` · ${file.type}` : ''}
                  </p>
                </div>
              </div>
            ) : (
              <>
                <span className="text-3xl text-outline font-mono mb-3">{'[^]'}</span>
                <p className="text-sm font-mono text-on-surface-variant uppercase tracking-wider">
                  DRAG FILE HERE OR TAP TO SELECT
                </p>
              </>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            onChange={handleFileChange}
            disabled={isFormDisabled}
            className="hidden"
            aria-hidden="true"
          />
          <button
            type="button"
            onClick={openFileDialog}
            disabled={isFormDisabled}
            className="inline-flex min-h-[44px] items-center justify-center border-2 border-surface-variant text-on-surface-variant px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-all duration-200 hover:border-secondary hover:text-secondary active:translate-y-[2px] disabled:cursor-not-allowed disabled:opacity-60"
          >
            [ SELECT FILE FROM SYSTEM ]
          </button>
        </div>

        <div className="grid gap-6 md:grid-cols-2">
          {/* Expiry */}
          <div className="space-y-2">
            <label htmlFor="expires_in" className="text-label-caps text-secondary">
              EXPIRED_IN
            </label>
            <select
              id="expires_in"
              name="expires_in"
              value={expiresIn}
              onChange={(e) => setExpiresIn(e.target.value)}
              disabled={isFormDisabled}
              className={FIELD_CLASS}
            >
              {expiryOptions.map((option) => (
                <option key={option.label} value={String(option.duration)} className="bg-background">
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          {/* Visibility */}
          <div className="space-y-2">
            <span className="text-label-caps text-secondary">VISIBILITY</span>
            <div className="flex flex-col gap-2">
              {visibilities.map((value) => (
                <label
                  key={value}
                  className="flex min-h-[44px] cursor-pointer items-center gap-3 border-2 border-surface-variant bg-surface-container-lowest px-3.5 py-2.5 text-sm font-mono text-on-surface transition-colors hover:border-secondary has-[:checked]:border-secondary has-[:checked]:bg-secondary/10"
                >
                  <input
                    type="radio"
                    name="visibility"
                    value={value}
                    disabled={isFormDisabled}
                    checked={visibility === value}
                    onChange={() => setVisibility(value)}
                    className="appearance-none w-4 h-4 border-2 border-surface-variant rounded-full checked:border-secondary checked:shadow-[inset_0_0_0_4px_#4cd7f6] transition-all"
                  />
                  {visibilityLabel(value)}
                </label>
              ))}
            </div>
          </div>
        </div>

        {/* Password */}
        {visibility === 'password_protected' && (
          <div className="space-y-2">
            <label htmlFor="password" className="text-label-caps text-secondary">
              PASSWORD
            </label>
            <input
              type="password"
              id="password"
              name="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="********"
              autoComplete="new-password"
              disabled={isFormDisabled}
              className={FIELD_CLASS}
            />
          </div>
        )}

        {/* Progress */}
        {isUploading && (
          <div className="space-y-2" aria-live="polite">
            <div className="flex items-center justify-between text-xs font-mono text-on-surface-variant flex-wrap gap-2">
              <span className="uppercase">{retryCheck ? 'AWAITING CONFIRMATION' : isFinalizing ? 'FINALIZING...' : 'UPLOADING...'}</span>
              <div className="flex items-center gap-3">
                {uploadSpeed && <span className="text-secondary">{uploadSpeed}</span>}
                {eta && <span className="text-on-surface-variant">{eta}</span>}
                {progress != null && <span className="font-bold text-secondary">{progress}%</span>}
              </div>
            </div>
            <div
              className="h-3 w-full overflow-hidden border-2 border-surface-variant bg-terminal-bg"
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className="h-full bg-secondary transition-[width] duration-150 ease-out"
                style={{ width: `${progress ?? 0}%` }}
              />
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div role="alert" className="border-2 border-danger-red bg-error-container/20 px-4 py-3">
            <p className="text-sm font-mono text-error">⚠ ERROR: {error}</p>
          </div>
        )}

        {/* Upload button */}
        <div>
          <div className="flex flex-wrap gap-2">
          <button
            ref={uploadButtonRef}
            type="button"
            onClick={handleUpload}
            disabled={!file || isFormDisabled || file.size > maxFileSize}
            className="inline-flex min-h-[44px] items-center justify-center gap-2 border-2 border-secondary text-secondary px-8 py-3 font-mono font-bold uppercase tracking-wider transition-all duration-200 hover:bg-secondary hover:text-on-fill hover:shadow-[0_0_20px_rgba(76,215,246,0.4)] active:translate-y-[2px] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isUploading && (
              <svg
                className="h-4 w-4 animate-spin"
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path
                  className="opacity-75"
                  fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                />
              </svg>
            )}
            {isUploading ? (isFinalizing ? 'FINALIZING...' : 'UPLOADING...') : '> UPLOAD'}
          </button>
          {cancelButton}
          {verification}
          </div>
          <p aria-live="polite" role={cancelMessage ? 'status' : undefined}>{cancelMessage}</p>
        </div>
      </div>
    );
  return (
    <div data-draft={dirty} data-busy={isUploading}>
      <div className="dc-heading">
        <h2>Share a file</h2>
        {file && (
          <div className="dc-action">
            <button
              ref={uploadButtonRef}
              type="button"
              className="dc-primary"
              onClick={handleUpload}
              disabled={isFormDisabled || !visibility || file.size > maxFileSize}
            >
              {isUploading ? (isFinalizing ? 'Finalizing...' : 'Uploading...') : 'Upload file'}
              <Icon name="go" />
            </button>
          </div>
        )}
      </div>
      <div
        className="dc-drop"
        data-motion={motion}
        data-progress={isUploading && progress != null ? progress / 100 : undefined}
        aria-label="Upload zone: drag file or use Browse files"
        role="group"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Blob previews stay local and must not use the Next image optimizer. */}
        {showImage ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={preview}
            alt="Selected image preview"
            onError={(e) => {
              e.currentTarget.hidden = true;
            }}
          />
        ) : (
          <div className="dc-orbit" aria-hidden="true">
            <Icon name="up" />
            <b />
            <b />
            <b />
          </div>
        )}
        <strong>{isDragging ? 'Release file here' : file ? file.name : 'Drop a file here'}</strong>
        <span>
          {file
            ? formatFileSize(file.size) + (file.type ? ' · ' + file.type : '')
            : `One file, up to ${formatFileSize(maxFileSize)}`}
        </span>
        <input ref={fileInputRef} type="file" onChange={handleFileChange} hidden disabled={isFormDisabled} />
        <div className="dc-actions">
          <button
            className={file ? 'dc-more' : 'dc-primary'}
            type="button"
            onClick={openFileDialog}
            disabled={isFormDisabled}
          >
            {file ? 'Change file' : 'Browse files'}
          </button>
          {file && (
            <button type="button" onClick={resetForAnother} disabled={isFormDisabled}>
              Remove file
            </button>
          )}
        </div>
      </div>
      <ShareSettings
        expiryOptions={expiryOptions}
        expiresIn={expiresIn}
        setExpiresIn={setExpiresIn}
        choices={visibilities.map((value) => ({ value, label: visibilityLabel(value) }))}
        visibility={visibility}
        setVisibility={setVisibility}
        password={password}
        setPassword={setPassword}
        disabled={isFormDisabled}
      />
      {(disabled || !visibility) && <p role="status">Uploads are temporarily disabled.</p>}
      {/* Progress */}
      {isUploading && (
        <div className="space-y-2" aria-live="polite">
          <div className="flex items-center justify-between text-xs font-mono flex-wrap gap-2">
            {retryCheck ? 'Awaiting confirmation' : <Busy inline label={isFinalizing ? 'Finalizing' : 'Uploading'} />}
            <div className="flex items-center gap-3">
              {uploadSpeed && <span>{uploadSpeed}</span>}
              {eta && <span>{eta}</span>}
              {progress != null && <span className="font-bold">{progress}%</span>}
            </div>
          </div>
          <div
            className="w-full overflow-hidden"
            role="progressbar"
            aria-label="Upload progress"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="h-full transition-[width] duration-150 ease-out"
              style={{ width: progress == null ? '30%' : `${progress}%` }}
            />
          </div>
          {cancelButton}
          {verification}
        </div>
      )}

      <p aria-live="polite" role={cancelMessage ? 'status' : undefined}>{cancelMessage}</p>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export default FileUploader;
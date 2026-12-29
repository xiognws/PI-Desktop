import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Only show motion for a real pending operation; never hold up a fast response. */
export function IconButton({ children, label, onClick, disabled, active, small, className = '', description, busy, failed }: {
  children: ReactNode; label: string; onClick: () => void; disabled?: boolean; active?: boolean; small?: boolean;
  className?: string; description?: string; busy?: boolean; failed?: boolean;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [feedback, setFeedback] = useState<'spin' | 'done'>();
  const wasBusy = useRef(false);
  useEffect(() => {
    let timer: number | undefined;
    if (busy) {
      wasBusy.current = true;
      setFeedback(undefined);
      timer = window.setTimeout(() => setFeedback('spin'), 120);
    } else if (wasBusy.current) {
      wasBusy.current = false;
      setFeedback(failed ? undefined : 'done');
      timer = window.setTimeout(() => setFeedback(undefined), 780);
    }
    return () => window.clearTimeout(timer);
  }, [busy, failed]);
  const state = !busy && failed ? 'failed' : feedback;
  return <button type="button" className={`fm-icon-button ${className}`} data-small={small || undefined}
    data-feedback={state} aria-busy={busy || undefined} aria-disabled={busy || undefined}
    title={description ?? label} aria-label={label} aria-pressed={active} disabled={disabled} onClick={busy ? undefined : onClick}
    onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setAnchor(e.currentTarget.getBoundingClientRect()); }}
    onBlur={() => setAnchor(null)} onKeyDown={e => { if (e.key === 'Escape') setAnchor(null); }}>
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <g className="fm-button-shape">{children}</g>
      {busy !== undefined && <path className="fm-button-result" d={state === 'failed' ? 'M12 5v9m0 4v1' : 'm4 12 5 5L20 6'} />}
    </svg>
    {anchor && !disabled && createPortal(<span className="fm-key-tip" aria-hidden="true" style={{
      left: Math.max(4, Math.min(anchor.left, window.innerWidth - 208)), top: anchor.bottom + 42 < window.innerHeight ? anchor.bottom + 3 : Math.max(2, anchor.top - 40),
    }}>{description ?? label}</span>, document.body)}
  </button>;
}

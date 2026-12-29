import { useEffect, useRef, useState } from 'react';
import { channels, type Failure, type SearchResponse } from '../lib/rpc';
import { invoke } from '../lib/bridge';
import { baseNameOf } from '../lib/format';
import { FileIcon } from '../lib/fileIcons';

/** A bounded picker, not the full results view. Unmount cancels pagination. */
export function QuickOpen({ recent, locale, onOpen, onClose }: {
  recent: string[]; locale: string; onOpen: (path: string) => void; onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState(recent.slice(0, 40));
  const [status, setStatus] = useState<'loading' | 'error' | 'ready'>('ready');
  const [index, setIndex] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const zh = locale === 'zh';
  const label = zh ? '快速打开' : 'Quick open';
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector('input')?.focus();
    return () => node.close();
  }, []);
  useEffect(() => {
    const needle = query.trim().toLowerCase();
    setIndex(0);
    if (!needle) { setItems(recent.slice(0, 40)); setStatus('ready'); return; }
    let cancelled = false;
    setItems([]); setStatus('loading');
    const timer = window.setTimeout(async () => {
      let cursor: string | null = null;
      const candidates: { path: string; score: number }[] = [];
      const ranks = new Map(recent.map((path, i) => [path, i]));
      try {
        do {
          const page: SearchResponse | Failure = await invoke(channels.search, { query: needle, cursor, limit: 200 });
          if (cancelled) return;
          if (!page.ok || (!page.done && !page.nextCursor)) throw Error('Search expired');
          for (const hit of page.matches) {
            if (hit.isDirectory) continue;
            const name = hit.name.toLowerCase();
            const tier = name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2 : 3;
            candidates.push({ path: hit.path, score: tier * 1000 + (ranks.get(hit.path) ?? 100) });
          }
          candidates.sort((a, b) => a.score - b.score || a.path.length - b.path.length);
          if (candidates.length > 40) candidates.length = 40;
          cursor = page.nextCursor;
        } while (cursor);
        setItems(candidates.map(item => item.path)); setStatus('ready');
      } catch { if (!cancelled) setStatus('error'); }
    }, 24);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [query, recent]);
  useEffect(() => { dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }); }, [index, items]);
  return <dialog ref={dialog} className="fm-quick" aria-label={label} onCancel={onClose}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div>
      <input role="combobox" aria-label={label} placeholder={zh ? '输入文件名或路径…' : 'Type a filename or path…'}
        aria-expanded="true" aria-controls="fm-quick-choices" aria-activedescendant={items[index] ? `fm-quick-${index}` : undefined}
        value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || !items.length) return;
          if (event.key === 'Enter') { event.preventDefault(); if (items[index]) onOpen(items[index]); }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault(); setIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
          }
        }} />
      <div className="fm-quick-list" id="fm-quick-choices" role="listbox" aria-label={label}>
        {items.map((path, i) => <button type="button" key={path} role="option" aria-selected={index === i} id={`fm-quick-${i}`}
          tabIndex={-1} title={path} onClick={() => onOpen(path)}><FileIcon isDirectory={false} name={baseNameOf(path)} />
          <span dir="rtl">{path}</span></button>)}
      </div>
      {!items.length && <p role="status">{status === 'loading' ? (zh ? '正在查找…' : 'Searching…') : status === 'error'
        ? (zh ? '搜索失败，请重试' : 'Search failed. Try again.') : query ? (zh ? '没有匹配的文件' : 'No matching files')
        : (zh ? '暂无最近文件' : 'No recent files')}</p>}
    </div>
  </dialog>;
}

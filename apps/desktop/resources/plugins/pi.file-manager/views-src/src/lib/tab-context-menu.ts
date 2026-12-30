import type { MenuEntry } from '../components/ContextMenu';
import type { T } from '../i18n';
import { isExternalPath } from './hostOpen';
import { reviewKey, type ReviewTab } from './reviewTabs';

export type TabTarget = { kind: 'file'; path: string } | ReviewTab;
const tabKey = (tab: TabTarget) => tab.kind === 'file' ? `file:${tab.path}` : reviewKey(tab);

type Options = {
  target: TabTarget;
  tabs: TabTarget[];
  dirty: Set<string>;
  busy: boolean;
  t: T;
  close: (targets: TabTarget[]) => void;
  save: (path: string) => void;
  reveal: (path: string) => void;
  copy: (value: string) => void;
  absolute: (path: string) => string;
};

export function tabContextMenu({ target, tabs, dirty, busy, t, close, save, reveal, copy, absolute }: Options): MenuEntry[] {
  const index = tabs.findIndex(tab => tabKey(tab) === tabKey(target));
  if (index < 0) return [];
  const entries: MenuEntry[] = [];
  if (target.kind === 'commit') {
    entries.push({ kind: 'item', label: t('copySha'), onPick: () => copy(target.commit.oid) });
  } else {
    const path = target.path;
    if (target.kind === 'file' && dirty.has(path)) {
      entries.push({ kind: 'item', label: t('save'), disabled: busy, onPick: () => save(path) });
    }
    if (!isExternalPath(path)) {
      entries.push({ kind: 'item', label: t('revealExplorer'), onPick: () => reveal(path) },
        { kind: 'item', label: t('copyRelativePath'), onPick: () => copy(path) });
    }
    entries.push({ kind: 'item', label: t('copyAbsolutePath'), onPick: () => copy(isExternalPath(path) ? path : absolute(path)) });
  }
  const action = (label: string, targets: TabTarget[]): MenuEntry => ({
    kind: 'item', label, disabled: busy || !targets.length, onPick: () => close(targets),
  });
  return [...entries, { kind: 'separator' },
    action(t('closeTab'), [target]),
    action(t('closeOthers'), tabs.filter((_, position) => position !== index)),
    action(t('closeRight'), tabs.slice(index + 1)),
    action(t('closeSaved'), tabs.filter(tab => tab.kind !== 'file' || !dirty.has(tab.path))),
    action(t('closeAll'), tabs),
  ];
}

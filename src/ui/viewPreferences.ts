import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export const tabs = ['概览', '任务树', '决策日志', 'Parking Lot'] as const;
type Tab = typeof tabs[number];
const filters = ['open', 'all', 'active', 'blocked', 'linked', 'done'];
export type View = {
  tab: Tab; compact: boolean; filter: string; collapsed: string[]; newest: boolean;
  scroll: Partial<Record<Tab, number>>;
};
const defaults = (): View => ({ tab: '概览', compact: false, filter: 'open', collapsed: [], newest: true, scroll: {} });
const key = (id: string) => 'taskmap.view.v1.' + id;

function readView(id: string): View {
  const view = defaults();
  try {
    let stored;
    try { stored = JSON.parse(localStorage.getItem(key(id)) || 'null'); } catch { /* Opaque frame. */ }
    if (!stored) {
      const card = window.openai?.widgetState as { projectId?: string; preferences?: View } | undefined;
      if (card?.projectId !== id || !card.preferences) return view;
      stored = card.preferences;
    }
    if (tabs.includes(stored.tab)) view.tab = stored.tab;
    view.compact = stored.compact === true;
    view.newest = stored.newest !== false;
    if (filters.includes(stored.filter)) view.filter = stored.filter;
    if (Array.isArray(stored.collapsed)) view.collapsed = stored.collapsed.filter((v: unknown) =>
      typeof v === 'string' && v.length <= 200).slice(0, 2000);
    for (const tab of tabs) {
      const y = stored.scroll?.[tab];
      if (Number.isFinite(y) && y >= 0) view.scroll[tab] = y;
    }
  } catch { /* Storage may be inaccessible inside a sandboxed host. */ }
  return view;
}

// Store only view controls, never task content, searches, credentials or drafts.
export function useProjectView(id?: string) {
  const views = useRef(new Map<string, View>());
  const [, render] = useState(0);
  if (id && !views.current.has(id)) views.current.set(id, readView(id));
  const view = id ? views.current.get(id)! : defaults();
  const update = useCallback((change: Partial<View>, repaint = true) => {
    if (!id) return;
    const next = { ...views.current.get(id)!, ...change };
    views.current.set(id, next);
    try { localStorage.setItem(key(id), JSON.stringify(next)); } catch {
      // Opaque frames may offer card-local persistence instead of Web Storage.
      try {
        void Promise.resolve(window.openai?.setWidgetState?.({ projectId: id, preferences: next })).catch(() => {});
      } catch { /* In-memory preferences remain available. */ }
    }
    if (repaint) render(n => n + 1);
  }, [id]);
  const tab = view.tab;
  useLayoutEffect(() => {
    if (!id) return;
    const current = () => views.current.get(id)!;
    const desired = current().scroll[tab] ?? 0;
    let timer: number | undefined;
    let restore = true;
    const stop = () => { restore = false; observer?.disconnect(); };
    const position = () => {
      if (!restore) return;
      const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const target = Math.min(max, desired);
      if (window.scrollY !== target) window.scrollTo(0, target);
      if (desired <= max) stop();
    };
    // The first host snapshot may be shorter than the confirmed data.
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : undefined;
    observer?.observe(document.body);
    position();
    const stopTimer = window.setTimeout(stop, 3000);
    let pending: number | undefined;
    const save = () => {
      if (pending !== undefined) update({ scroll: { ...current().scroll, [tab]: pending } }, false);
      pending = undefined;
    };
    const track = () => {
      if (restore) return;
      pending = Math.round(Math.max(0, window.scrollY));
      window.clearTimeout(timer);
      timer = window.setTimeout(save, 160);
    };
    window.addEventListener('scroll', track, { passive: true });
    window.addEventListener('pagehide', save);
    const gestures = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const event of gestures) window.addEventListener(event, stop, { passive: true });
    return () => {
      stop(); window.clearTimeout(stopTimer); window.clearTimeout(timer);
      window.removeEventListener('scroll', track);
      window.removeEventListener('pagehide', save);
      for (const event of gestures) window.removeEventListener(event, stop);
      save();
    };
  }, [id, tab, update]);
  return { view, update };
}

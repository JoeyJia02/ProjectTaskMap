import { useCallback, useState } from 'react';

type Field = string | boolean | string[];
const same = (a: Field, b: Field) => a === b || (Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((item, index) => item === b[index]));

// Untouched fields always come from the latest snapshot. Only remember the
// user's own edits, with each field's value when they first started changing it.
export function useEditDraft<T extends Record<string, Field>>(
  current: T, labels: Record<keyof T, string>, display: Partial<Record<keyof T, string>> = {},
) {
  type Draft = { base: Partial<T>; changes: Partial<T> };
  const [draft, setDraft] = useState<Draft>({ base: {}, changes: {} });
  const reset = useCallback(() => setDraft({ base: {}, changes: {} }), []);
  const base = { ...draft.base }, changes = { ...draft.changes };
  const conflicts: (keyof T)[] = [];
  let settled = false;
  for (const key of Object.keys(changes) as (keyof T)[]) {
    if (same(current[key], changes[key]!)) {
      // The server already has our value. Future updates should flow through.
      delete base[key]; delete changes[key]; settled = true;
    } else if (!same(current[key], base[key]!)) conflicts.push(key);
  }
  if (settled) setDraft({ base, changes });

  function edit<K extends keyof T>(key: K, value: T[K]) {
    setDraft(previous => ({
      base: { ...previous.base, [key]: previous.base[key] ?? current[key] },
      changes: { ...previous.changes, [key]: value },
    }));
  }
  function resolve(keepMine: boolean) {
    for (const key of conflicts) {
      if (keepMine) base[key] = current[key];
      else { delete base[key]; delete changes[key]; }
    }
    setDraft({ base, changes });
  }

  const conflict = conflicts.length ? <div role="alert" className="error-box">
    <div>以下内容已更新，草稿已保留。请核对后再保存。
      {conflicts.map(key => <p key={String(key)}>最新{labels[key]}为「{display[key] ?? (current[key] || '空')}」</p>)}
      <div className="idea-actions">
        <button type="button" className="button small-button" onClick={() => resolve(false)}>采用最新内容</button>
        <button type="button" className="button small-button" onClick={() => resolve(true)}>保留我的修改</button>
      </div>
    </div>
  </div> : null;
  return { values: { ...current, ...changes }, changes, edit, conflict, reset };
}

import { useMemo } from 'react';
import { canonical, normalizeTitle } from '../domain/reducer';
import { pendingReviewGroups, projectApproval } from './review-model';
import { statusLabels } from './TaskTree';
import type { Conflict, Operation, ProjectState, TaskNode } from './types';
import './review.css';

interface Change { label: string; before: string; after: string }
const metadataLabels = new Map(Object.entries({
  nextStep: '下一步', relatedNodeIds: '关联任务', ideaPinned: '置顶', ideaPriority: '优先级',
  blockReason: '阻塞原因', dropReason: '放弃原因', semanticKey: '标识',
}));
const priority = new Map([['high', '高'], ['normal', '普通'], ['low', '低']]);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function value(input: unknown): string {
  if (input === undefined || input === '') return '未设置';
  if (input === null) return '空值';
  if (typeof input === 'boolean') return input ? '是' : '否';
  return typeof input === 'object' ? JSON.stringify(input) : String(input);
}

function difference(label: string, left: unknown, right: unknown, before = value(left), after = value(right)): Change {
  // Two different typed values may have the same human-readable rendering,
  // e.g. the number 1 and the string "1", or a task whose title is “无”.
  if (before === after) return { label, before: canonical(left) ?? '未设置', after: canonical(right) ?? '未设置' };
  return { label, before, after };
}

// Compare each leaf of replaced nested objects, including removed keys. The
// reducer already applied the shallow metadata merge and all implicit edits.
function metadataDiff(before: unknown, after: unknown, label: string, rows: Change[], prevTask: (id: string) => string, task: (id: string) => string, depth = 0) {
  if (canonical(before) === canonical(after)) return;
  if (depth < 12 && (isObject(before) || before === undefined) && (isObject(after) || after === undefined)) {
    const prev = before ?? {}, next = after ?? {};
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    if (keys.size) {
      for (const key of keys) {
        const name = depth === 0 ? metadataLabels.get(key) ?? key : key;
        const left = Object.hasOwn(prev, key) ? prev[key] : undefined;
        const right = Object.hasOwn(next, key) ? next[key] : undefined;
        const heading = `${label} · ${name}`;
        if (depth === 0 && key === 'relatedNodeIds') {
          const titles = (ids: unknown, title: (id: string) => string) => Array.isArray(ids) && ids.length ? ids.map(title).join('、') : '无';
          if (canonical(left ?? []) !== canonical(right ?? [])) rows.push(difference(heading, left, right, titles(left, prevTask), titles(right, task)));
        } else if (depth === 0 && key === 'ideaPriority') {
          const describe = (v: unknown) => priority.get(String(v ?? 'normal')) ?? value(v);
          if (describe(left) !== describe(right)) rows.push({ label: heading, before: describe(left), after: describe(right) });
        } else if (depth === 0 && key === 'ideaPinned') {
          if (Boolean(left) !== Boolean(right)) rows.push({ label: heading, before: value(Boolean(left)), after: value(Boolean(right)) });
        } else metadataDiff(left, right, heading, rows, prevTask, task, depth + 1);
      }
      return;
    }
  }
  rows.push(difference(label, before, after));
}

function names(nodes: TaskNode[]) {
  const titles = new Map(nodes.map(n => [n.id, n.title]));
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const title of titles.values()) { if (seen.has(title)) duplicates.add(title); seen.add(title); }
  return (id: string) => {
    const title = titles.get(id) ?? id;
    return duplicates.has(title) ? `${title}（${id}）` : title;
  };
}

function preview(state: ProjectState, operations: Operation[]) {
  const { next, issue, kind } = projectApproval(state, operations);
  const rows: Change[] = [];
  if (!next) {
    if (kind === 'duplicate_task') {
      for (const op of operations) {
        if (op.type !== 'ADD_NODE') continue;
        const task = op.node as TaskNode;
        const match = state.nodes.find(n => n.id === task.id || (n.parentId === (task.parentId ?? null) && normalizeTitle(n.title) === normalizeTitle(task.title)));
        if (match) rows.push({ label: '任务已存在', before: match.title, after: '无法重复新增' });
      }
    }
    return { issue, rows };
  }
  const existing = new Map(state.nodes.map(n => [n.id, n]));
  const prevTask = names(state.nodes), task = names(next.nodes);
  const add = (label: string, before: string, after: string) => {
    if (before !== after) rows.push({ label, before, after });
  };
  add('项目目标', state.goal, next.goal);
  if (state.activeNodeId !== next.activeNodeId) rows.push(difference('当前焦点', state.activeNodeId, next.activeNodeId,
    state.activeNodeId ? prevTask(state.activeNodeId) : '未选择', next.activeNodeId ? task(next.activeNodeId) : '未选择'));
  const parking = new Map(state.parkingLot.map(item => [item.nodeId, item.reason]));
  const reasons = new Map(next.parkingLot.map(item => [item.nodeId, item.reason]));
  const lockEdits = new Set(operations.filter(op => op.type === 'UPDATE_NODE' && isObject(op.changes) && op.changes.manualOverride !== undefined).map(op => op.nodeId));
  for (const node of next.nodes) {
    const old = existing.get(node.id), name = task(node.id);
    const start = rows.length;
    if (!old) add('新增任务', '不存在', `${name} · ${statusLabels[node.status]}`);
    else {
      if (old.title !== node.title) add('任务名称', prevTask(old.id), name);
      add(`${name} · 状态`, statusLabels[old.status], statusLabels[node.status]);
    }
    add(`${name} · 说明`, old?.summary ?? '', node.summary);
    if ((old?.parentId ?? null) !== node.parentId) rows.push(difference(`${name} · 所属分支`, old?.parentId, node.parentId,
      old?.parentId ? prevTask(old.parentId) : '主线任务', node.parentId ? task(node.parentId) : '主线任务'));
    if (canonical(old?.dependencies ?? []) !== canonical(node.dependencies)) rows.push(difference(`${name} · 前置依赖`, old?.dependencies, node.dependencies,
      old?.dependencies.map(prevTask).join('、') || '无', node.dependencies.map(task).join('、') || '无'));
    if (reasons.has(node.id) && (old || reasons.get(node.id) !== 'Deferred idea')) {
      add(`${name} · 暂存原因`, parking.get(node.id) ?? '', reasons.get(node.id)!);
    }
    metadataDiff(old?.metadata ?? {}, node.metadata, name, rows, prevTask, task);
    if (old && (lockEdits.has(node.id) || rows.length === start)) {
      add(`${name} · 人工保护`, value(old.manualOverride), value(node.manualOverride));
    }
  }
  for (const decision of next.decisions.slice(state.decisions.length)) {
    add('新增决策', '不存在', decision.title);
    add(`${decision.title} · 原因`, '', decision.rationale);
  }
  if (!rows.length && (state.manualOverrides.focus !== next.manualOverrides.focus || state.manualOverrides.goal !== next.manualOverrides.goal)) {
    add('人工保护', '关闭', '开启');
  }
  return { rows, issue: rows.length ? undefined : '提案与当前地图一致，无需重复更新。' };
}

export function describeChanges(state: ProjectState, operations: Operation[]) {
  return preview(state, operations).rows;
}

function ReviewChanges({ rows }: { rows: Change[] }) {
  return <div className="review-diff" aria-label="更改对比">
    {rows.map((row, index) => <div className="review-field" key={index}>
      <strong>{row.label}</strong>
      <div><span>当前</span><p>{row.before || '未设置'}</p></div>
      <div><span>提议</span><p>{row.after || '未设置'}</p></div>
    </div>)}
  </div>;
}

interface ReviewProps {
  state: ProjectState; disabled: boolean;
  onReview: (id: string, action: 'approve' | 'reject') => void;
}
const timeLabel = (date: string) => new Date(date).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

function Proposal({ state, conflict, copies, disabled, onReview }: ReviewProps & { conflict: Conflict; copies: number }) {
  const { rows, issue } = useMemo(() => preview(state, conflict.delta.operations), [state, conflict.delta.operations]);
  const explain = issue && conflict.kind === 'invalid_focus' && !conflict.delta.operations.some(op => op.type !== 'NO_OP')
    ? '这份旧提案设置了多个当前任务，无法直接批准。请保留当前状态，再重新核对焦点。' : issue;
  return <article className="review-item">
    <div className="review-body">
      <div className="review-meta">
        <strong>{issue ? '需要核对' : `${rows.length} 处变化`}</strong>
        {copies > 0 && <span>已合并 {copies} 条重复审批记录</span>}
        <time dateTime={conflict.createdAt}>{timeLabel(conflict.createdAt)}</time>
      </div>
      {explain && <p className="review-explanation">{explain}</p>}
      {rows.length > 0 && <ReviewChanges rows={rows} />}
      <details>
        <summary>查看提议与依据</summary>
        <p>{conflict.message}</p>
        {copies > 0 && <p>处理原提案时，历史失败审批副本会一起归档。</p>}
        {conflict.delta.evidence.map(source => <p key={source.id}>{source.label} · {timeLabel(source.timestamp)}
          {source.excerpt && <span className="review-quote">{source.excerpt}</span>}</p>)}
        <pre>{JSON.stringify(conflict.delta.operations, null, 2)}</pre>
      </details>
    </div>
    <div className="review-actions">
      <button className="button" disabled={disabled} onClick={() => onReview(conflict.id, 'reject')}>保留当前</button>
      {!issue && <button className="button primary" disabled={disabled} onClick={() => onReview(conflict.id, 'approve')}>批准更改</button>}
    </div>
  </article>;
}

export function ReviewSection({ conflicts, ...props }: ReviewProps & { conflicts: Conflict[] }) {
  const { projectId } = props.state;
  const pending = useMemo(() => pendingReviewGroups(conflicts.filter(item => item.projectId === projectId)), [conflicts, projectId]);
  if (!pending.length) return null;
  return <section className="review-section" aria-label="待审提案">
    <div className="section-heading">
      <h2>有 {pending.length} 项更新需要你确认</h2>
      <span className="muted">批准后按人工决定保存</span>
    </div>
    {pending.map(item => <Proposal key={item.conflict.id} {...props} {...item} />)}
  </section>;
}

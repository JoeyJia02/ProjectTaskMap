import { DomainConflict, reduceDelta } from '../domain/reducer';
import { reviewFamily, reviewParent } from '../domain/review-family';
import type { Conflict as StoredConflict, ProjectState as StoredState, ProjectStateDelta } from '../domain/schema';
import type { Conflict, ProjectState } from './types';

export function pendingReviewGroups(conflicts: Conflict[]) {
  // A repeated delivery of one record is one decision. Two independently
  // actionable IDs must stay separate, even when their titles/deltas agree.
  const records = new Map<string, Conflict>();
  for (const entry of conflicts) {
    const key = JSON.stringify([entry.projectId, entry.id]);
    if (!records.has(key) || entry.status !== 'pending') records.set(key, entry);
  }
  const unique = [...records.values()];
  const all = unique as unknown as StoredConflict[];
  return unique.filter(item => item.status === 'pending' && reviewParent(item as unknown as StoredConflict, all)?.status !== 'pending')
    .map(conflict => ({ conflict, copies: reviewFamily(conflict as unknown as StoredConflict, all).filter(item => item.id !== conflict.id && item.status === 'pending').length }));
}

// The server resolves these proven copies together. Don't resurrect them
// while the post-save read is pending or offline.
export function clearReviewedFamily(conflicts: Conflict[], reviewedId: string) {
  const root = conflicts.find(item => item.id === reviewedId);
  if (!root) return conflicts;
  const family = reviewFamily(root as unknown as StoredConflict, conflicts as unknown as StoredConflict[]);
  const resolved = new Set(family.map(item => item.id));
  return conflicts.filter(item => item.projectId !== root.projectId || !resolved.has(item.id));
}

// Simulate the whole approval once. Previewing operations individually would
// miss implicit focus changes and reject valid forward references.
export function projectApproval(state: ProjectState, operations: Conflict['delta']['operations']): {
  next?: ProjectState; issue?: string; kind?: string;
} {
  if (!operations.some(op => op.type !== 'NO_OP')) return { issue: '此提案没有可执行更改，需要重新核对。', kind: 'empty' };
  try {
    const delta: ProjectStateDelta = {
      projectId: state.projectId, source: 'manual', expectedVersion: state.version, timestamp: new Date().toISOString(),
      confidence: 1, idempotencyKey: 'preview', evidence: [], operations: operations as ProjectStateDelta['operations'],
    };
    const { state: next } = reduceDelta(state as unknown as StoredState, delta);
    return { next };
  } catch (error) {
    const kind = error instanceof DomainConflict ? error.kind : 'unknown';
    const issues: Record<string, string> = {
      duplicate_task: '提案中的新增任务已存在。请保留当前，按已有任务 ID 重新核对后生成提案。',
      unresolved_dependency: '前置任务尚未完成。请先核对依赖关系。',
      missing_endpoint: '提案引用的任务已不存在。请重新核对所属分支或依赖。',
      invalid_relation: '关联任务不存在，或想法关联了自己。请重新核对关联。',
      invalid_focus: '提案中的焦点任务并未处于进行中。请重新核对状态。',
    };
    return { kind, issue: issues[kind] ?? '此提案不能应用于当前地图。请保留当前，核对任务、依赖与状态后重新生成提案。' };
  }
}

export function approvalIssue(state: ProjectState, conflict: Conflict) {
  return projectApproval(state, conflict.delta.operations).issue;
}

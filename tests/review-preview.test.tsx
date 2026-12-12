// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { demoState } from '../src/ui/demo';
import { describeChanges, ReviewSection } from '../src/ui/ReviewChanges';
import { clearReviewedFamily, pendingReviewGroups } from '../src/ui/review-model';
import type { Conflict, Operation } from '../src/ui/types';

afterEach(cleanup);

function proposal(operations: Operation[], id = 'root'): Conflict {
  return {
    id, projectId: demoState.projectId, status: 'pending', kind: 'manual_override',
    message: '需要查看原始依据', createdAt: demoState.updatedAt,
    delta: { projectId: demoState.projectId, expectedVersion: demoState.version, timestamp: demoState.updatedAt,
      source: 'ai', idempotencyKey: 'key-' + id, confidence: 1, evidence: [{ id: 'src', kind: 'turn',
        label: '用户反馈', excerpt: '最新意见', timestamp: demoState.updatedAt }], operations },
  };
}

describe('reviewing the actual changes', () => {
  it('retains only changed nested metadata fields and shows links by task name, including forward references', () => {
    const state = structuredClone(demoState);
    const idea = state.nodes.find(node => node.id === 'future')!;
    idea.metadata = { owner: 'unchanged', relatedNodeIds: ['ui'], audit: { stable: [1, 2], count: 2, removed: '旧值' } };
    const rows = describeChanges(state, [
      { type: 'UPDATE_NODE', nodeId: 'future', changes: { title: idea.title, summary: idea.summary,
        metadata: { relatedNodeIds: ['new'], owner: 'unchanged', audit: { count: 3, stable: [1, 2] } } } },
      { type: 'ADD_NODE', node: { id: 'new', title: '近期发布' } },
    ]);
    expect(rows).toEqual([
      { label: '多项目聚合视图 · 关联任务', before: '项目地图界面', after: '近期发布' },
      { label: '多项目聚合视图 · audit · count', before: '2', after: '3' },
      { label: '多项目聚合视图 · audit · removed', before: '旧值', after: '未设置' },
      { label: '新增任务', before: '不存在', after: '近期发布 · 待开始' },
    ]);
    expect(idea.metadata.relatedNodeIds).toEqual(['ui']);
  });

  it('includes implicit focus loss and hides unchanged status, dependencies and repeated goals', () => {
    const state = structuredClone(demoState);
    state.nodes.find(node => node.id === 'ui')!.dependencies = ['storage'];
    const rows = describeChanges(state, [
      { type: 'UPDATE_GOAL', goal: state.goal },
      { type: 'ADD_DEPENDENCY', nodeId: 'ui', dependencyId: 'storage' },
      { type: 'COMPLETE_NODE', nodeId: 'ui' },
      { type: 'COMPLETE_NODE', nodeId: 'ui' },
    ]);
    expect(rows).toEqual([
      { label: '当前焦点', before: '项目地图界面', after: '未选择' },
      { label: '项目地图界面 · 状态', before: '进行中', after: '已完成' },
    ]);
    expect(state.activeNodeId).toBe('ui');
  });

  it('distinguishes same-title tasks and does not treat a rename alone as a link change', () => {
    const state = structuredClone(demoState);
    state.nodes.find(node => node.id === 'tests')!.title = '项目地图界面';
    state.nodes.find(node => node.id === 'future')!.metadata.relatedNodeIds = ['tests'];
    const rows = describeChanges(state, [
      { type: 'UPDATE_NODE', nodeId: 'tests', changes: { title: '另一个项目界面' } },
      { type: 'SET_ACTIVE_NODE', nodeId: 'tests' },
    ]);
    expect(rows.find(row => row.label === '当前焦点')).toMatchObject({ before: '项目地图界面（ui）', after: '另一个项目界面' });
    expect(rows.find(row => row.label === '任务名称')).toMatchObject({ before: '项目地图界面（tests）', after: '另一个项目界面' });
    expect(rows.some(row => row.label.endsWith('关联任务'))).toBe(false);
  });

  it('keeps the original sequence and evidence accessible, with no approve action for a replayed change', async () => {
    const user = userEvent.setup();
    const conflict = proposal([{ type: 'UPDATE_GOAL', goal: demoState.goal }]);
    const review = vi.fn();
    render(<ReviewSection conflicts={[conflict]} state={demoState} disabled={false} onReview={review} />);
    expect(screen.getByText(/提案与当前地图一致/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '批准更改' })).toBeNull();
    await user.click(screen.getByText('查看提议与依据'));
    expect(screen.getByText(/UPDATE_GOAL/).textContent).toContain(demoState.goal);
    expect(screen.getByText('最新意见')).toBeTruthy();
    expect(review).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '保留当前' }));
    expect(review).toHaveBeenCalledWith('root', 'reject');
  });

  it('collapses repeat deliveries and historical approval copies, keeping unrelated proposals and projects separate', async () => {
    const user = userEvent.setup();
    const root = proposal([{ type: 'UPDATE_GOAL', goal: '修改目标' }]);
    const child: Conflict = { ...root, id: 'copy', delta: { ...root.delta, source: 'manual', idempotencyKey: 'review:root',
      evidence: [{ id: 'review:root', kind: 'manual', label: 'Human approved proposal', timestamp: demoState.updatedAt }] } };
    const other = proposal(root.delta.operations, 'other');
    const unrelated = { ...root, id: 'unrelated', projectId: 'B' };
    const records = [root, child, structuredClone(root), other, unrelated];
    expect(pendingReviewGroups(records)).toEqual([
      { conflict: root, copies: 1 }, { conflict: other, copies: 0 }, { conflict: unrelated, copies: 0 },
    ]);
    const review = vi.fn();
    render(<ReviewSection conflicts={records} state={demoState} disabled={false} onReview={review} />);
    expect(screen.getByText('有 2 项更新需要你确认')).toBeTruthy();
    expect(screen.getByText('已合并 1 条重复审批记录')).toBeTruthy();
    const approve = screen.getAllByRole('button', { name: '批准更改' });
    expect(approve).toHaveLength(2);
    await user.click(approve[0]);
    expect(review).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledWith('root', 'approve');
    expect(clearReviewedFamily(records, 'root')).toEqual([other, unrelated]);
  });
});

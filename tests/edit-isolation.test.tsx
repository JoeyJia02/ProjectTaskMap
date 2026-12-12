// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { reduceDelta } from '../src/domain/reducer';
import { deltaSchema, projectStateSchema } from '../src/domain/schema';
import { App } from '../src/ui/App';
import { demoState } from '../src/ui/demo';
import type { Delta, HostAdapter, HostContext, ProjectState } from '../src/ui/types';

afterEach(() => { cleanup(); localStorage.clear(); });

async function open() {
  const user = userEvent.setup();
  const writes: Delta[] = [];
  let saved = structuredClone(demoState);
  let deliver!: (context: HostContext) => void;
  const host: HostAdapter = {
    connect: async callback => { deliver = callback; },
    sendRefresh: async () => false, close: () => {}, canCallTools: () => true,
    callTool: async (name, args) => {
      if (name === 'edit_project_view') {
        const { delta } = args.change as { delta: Delta };
        writes.push(delta);
        saved = reduceDelta(projectStateSchema.parse(saved), deltaSchema.parse(delta)).state;
        return { data: { state: saved, outcome: 'applied' } };
      }
      return { data: args.view === 'state' ? { state: saved } : { conflicts: [], history: [] } };
    },
  };
  render(<App initialState={saved} initialToken="synthetic" host={host} />);
  await screen.findByText('已连接');
  async function refresh(change: (next: ProjectState) => void) {
    const next = structuredClone(saved);
    next.version++; change(next); saved = next;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await screen.findByText(`v${next.version}`);
  }
  async function switchProject() {
    saved = { ...structuredClone(demoState), projectId: 'project-b', name: '第二个项目' };
    await act(async () => { deliver({ state: saved, projectToken: 'synthetic-b' }); });
    await screen.findByText('第二个项目');
  }
  return { user, writes, saved: () => saved, refresh, switchProject };
}

describe('editing a live project map', () => {
  it('keeps the newly selected focus when saving only the summary in the same dialog', async () => {
    const { user, writes, saved } = await open();
    await user.click(screen.getByRole('treeitem', { name: '核心能力开发，待开始' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: '设为当前焦点' }));
    await screen.findByText('v13');
    expect((dialog.getByLabelText('状态') as HTMLSelectElement).value).toBe('active');
    const summary = dialog.getByLabelText(/说明 \/ 阻塞/);
    await user.clear(summary); await user.type(summary, '只改说明');
    await user.click(dialog.getByRole('button', { name: '保存人工更改' }));
    await screen.findByText('v14');
    expect(writes[1].operations).toEqual([{ type: 'UPDATE_NODE', nodeId: 'build', changes: { summary: '只改说明' } }]);
    expect(saved().activeNodeId).toBe('build');
    expect(saved().nodes.find(node => node.id === 'build')?.status).toBe('active');
  });

  it('keeps a concurrent completion and updated metadata while saving the local title', async () => {
    const { user, writes, refresh, saved } = await open();
    await user.click(screen.getByRole('treeitem', { name: '项目地图界面，进行中' }));
    const dialog = within(screen.getByRole('dialog'));
    const title = dialog.getByLabelText('任务名称');
    await user.clear(title); await user.type(title, '本地新名称');
    await refresh(next => {
      next.activeNodeId = null;
      const task = next.nodes.find(node => node.id === 'ui')!;
      task.status = 'done'; task.summary = '另一会话已完成'; task.metadata.nextStep = '演示';
    });
    expect((dialog.getByLabelText('下一步') as HTMLInputElement).value).toBe('演示');
    await user.click(dialog.getByRole('button', { name: '保存人工更改' }));
    await screen.findByText('v14');
    expect(writes[0].expectedVersion).toBe(13);
    expect(writes[0].operations).toEqual([{ type: 'UPDATE_NODE', nodeId: 'ui', changes: { title: '本地新名称' } }]);
    expect(saved().nodes.find(node => node.id === 'ui')).toMatchObject({ status: 'done', summary: '另一会话已完成', metadata: { nextStep: '演示' } });
  });

  it('requires an explicit choice when the same field has changed and checks again after resolution', async () => {
    const { user, writes, refresh, saved } = await open();
    await user.click(screen.getByRole('treeitem', { name: '项目地图界面，进行中' }));
    const dialog = within(screen.getByRole('dialog'));
    const title = dialog.getByLabelText('任务名称') as HTMLInputElement;
    await user.clear(title); await user.type(title, '本地草稿');
    const rename = (name: string) => refresh(next => { next.nodes.find(node => node.id === 'ui')!.title = name; });
    await rename('新名称');
    expect(title.value).toBe('本地草稿');
    const save = dialog.getByRole('button', { name: '保存人工更改' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(writes).toHaveLength(0);
    await user.click(dialog.getByRole('button', { name: '保留我的修改' }));
    expect(save.disabled).toBe(false);
    await rename('更新名称');
    expect(save.disabled).toBe(true);
    await user.click(dialog.getByRole('button', { name: '保留我的修改' }));
    await user.click(save);
    await screen.findByText('v15');
    expect(saved().nodes.find(node => node.id === 'ui')?.title).toBe('本地草稿');
    await rename('保存后的下一次修改');
    expect(title.value).toBe('保存后的下一次修改');
  });

  it('resolves a conflicting idea title without discarding local priority or undoing new links', async () => {
    const { user, writes, refresh, saved } = await open();
    await user.click(screen.getByRole('button', { name: /^Parking Lot/ }));
    await user.click(screen.getByRole('button', { name: '编辑想法' }));
    const title = screen.getByLabelText('一句话想法') as HTMLInputElement;
    await user.clear(title); await user.type(title, '想法草稿');
    await user.selectOptions(screen.getByLabelText('想法优先级'), 'high');
    await refresh(next => {
      const idea = next.nodes.find(node => node.id === 'future')!;
      idea.title = '最新想法'; idea.metadata.relatedNodeIds = ['build'];
    });
    expect(title.value).toBe('想法草稿');
    const save = screen.getByRole('button', { name: '保存想法' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: '采用最新内容' }));
    expect(title.value).toBe('最新想法');
    await user.click(save);
    await screen.findByText('v14');
    expect(writes[0].operations).toEqual([{ type: 'UPDATE_NODE', nodeId: 'future', changes: { metadata: { ideaPriority: 'high' } } }]);
    expect(saved().nodes.find(node => node.id === 'future')?.metadata.relatedNodeIds).toEqual(['build']);
  });

  it('keeps an unsaved goal during a conflict and does not post an unchanged goal', async () => {
    const { user, writes, refresh } = await open();
    await user.click(screen.getByRole('button', { name: '编辑' }));
    const goal = screen.getByLabelText('编辑项目目标') as HTMLTextAreaElement;
    await user.clear(goal); await user.type(goal, '草稿目标');
    await user.click(screen.getByRole('button', { name: '决策日志' }));
    await refresh(next => { next.goal = '最新目标'; });
    await user.click(screen.getByRole('button', { name: '概览' }));
    const save = screen.getByRole('button', { name: '保存目标' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((screen.getByLabelText('编辑项目目标') as HTMLTextAreaElement).value).toBe('草稿目标');
    await user.click(screen.getByRole('button', { name: '采用最新内容' }));
    await user.click(save);
    expect(screen.getByRole('heading', { name: '最新目标' })).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it.each(['return', 'project'])('uses a suggested relation only once, even after a %s switch with matching IDs', async mode => {
    const { user, writes, switchProject } = await open();
    await user.click(screen.getByRole('treeitem', { name: '项目地图界面，进行中' }));
    await user.click(screen.getByRole('button', { name: '为此任务记想法' }));
    expect(screen.getByRole('button', { name: '取消关联 项目地图界面' })).toBeTruthy();
    if (mode === 'return') {
      await user.type(screen.getByLabelText('一句话想法'), '第一条想法');
      await user.click(screen.getByRole('button', { name: '存入 Parking Lot' }));
      await screen.findByText('v13');
      expect(writes[0].operations[0].node).toMatchObject({ metadata: { relatedNodeIds: ['ui'] } });
      await user.click(screen.getByRole('button', { name: '概览' }));
      await user.click(screen.getByRole('button', { name: /^Parking Lot/ }));
    } else {
      await switchProject();
      expect(screen.getByRole('button', { name: '概览' }).getAttribute('aria-current')).toBe('page');
      await user.click(screen.getByRole('button', { name: /^Parking Lot/ }));
    }
    await user.type(screen.getByLabelText('一句话想法'), '独立想法');
    await user.click(screen.getByRole('button', { name: '存入 Parking Lot' }));
    await screen.findByRole('heading', { name: '独立想法' });
    expect(writes.at(-1)?.operations[0].node).toMatchObject({ metadata: { relatedNodeIds: [] } });
  });
});

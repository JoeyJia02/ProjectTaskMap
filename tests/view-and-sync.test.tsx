// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/ui/App';
import { ApiClient, HttpFailure } from '../src/ui/api';
import { connectHost, diagnose } from '../src/ui/connection';
import { demoState as state } from '../src/ui/demo';
import type { HostAdapter, HostContext } from '../src/ui/types';

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  delete window.openai; localStorage.clear();
});
const host: HostAdapter = { connect: async () => {}, close() {}, sendRefresh: async () => false, canCallTools: () => true };
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
it('remembers density, tab, filters, collapsed branches and sort for this project only', () => {
  const show = (id: string) => render(<App initialState={{ ...state, projectId: id }} host={host} />);
  const a = show('a');
  click('紧凑模式'); click('任务树');
  fireEvent.change(screen.getByLabelText('筛选任务'), { target: { value: 'all' } });
  click('折叠 核心能力开发');
  fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: '私人搜索' } });
  click(/^Parking Lot/);
  fireEvent.change(screen.getByLabelText('排序'), { target: { value: 'auto' } });
  click('任务树'); a.unmount();
  expect(JSON.stringify(localStorage)).not.toContain('私人搜索');
  const b = show('b');
  expect(screen.getByRole('button', { name: '紧凑模式' }).getAttribute('aria-pressed')).toBe('false');
  expect((screen.getByLabelText('筛选任务') as HTMLSelectElement).value).toBe('open');
  b.unmount();
  show('a');
  expect(screen.getByRole('button', { name: '任务树' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('button', { name: '紧凑模式' }).getAttribute('aria-pressed')).toBe('true');
  expect((screen.getByLabelText('筛选任务') as HTMLSelectElement).value).toBe('all');
  expect(screen.getByRole('button', { name: '展开 核心能力开发' })).toBeTruthy();
  click(/^Parking Lot/);
  expect((screen.getByLabelText('排序') as HTMLSelectElement).value).toBe('auto');
});

it('falls back to card state in an opaque frame without retaining search text or task content', () => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw Error('disabled'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('disabled'); });
  window.openai = { setWidgetState: data => { window.openai!.widgetState = data; } };
  const a = render(<App initialState={state} host={host} />);
  click('紧凑模式'); a.unmount();
  expect(JSON.stringify(window.openai.widgetState)).not.toContain(state.goal);
  render(<App initialState={state} host={host} />);
  expect(screen.getByRole('button', { name: '紧凑模式' }).getAttribute('aria-pressed')).toBe('true');
});

it('verifies the first snapshot in full and discovers new approvals without downloading an unchanged map', async () => {
  const revision = 'a'.repeat(64);
  const calls: Record<string, unknown>[] = [];
  const bridge = { ...host, callTool: async (_name: string, args: Record<string, unknown>) => {
    calls.push(args);
    if (args.view === 'state') return { data: args.ifVersion === undefined ? { state }
      : { unchanged: true, projectId: state.projectId, version: state.version } };
    if (args.view === 'history') return { data: { history: [] } };
    return { data: { revision, conflicts: args.ifRevision === revision ? [{
      id: 'pending', projectId: state.projectId, status: 'pending', createdAt: state.createdAt,
      delta: { operations: [], evidence: [], idempotencyKey: 'test' },
    }] : [] } };
  } };
  render(<App initialState={{ ...state, nodes: [] }} initialToken="mock" host={bridge} />);
  await screen.findByRole('tree');
  expect(calls[0].ifVersion).toBeUndefined();
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await screen.findByText('有 1 项更新需要你确认');
  expect(calls.filter(c => c.view === 'state').at(-1)?.ifVersion).toBe(state.version);
  expect(calls.filter(c => c.view === 'conflicts').at(-1)?.ifRevision).toBe(revision);
  expect(calls.filter(c => c.view === 'history')).toHaveLength(1);
});

it('supports a cached host tool definition and never retries a permission error', async () => {
  const api = new ApiClient();
  const callTool = vi.fn().mockRejectedValueOnce(new Error('Unexpected argument ifVersion'))
    .mockResolvedValueOnce({ data: { state } }).mockRejectedValue(new Error('Forbidden'));
  api.useHost({ ...host, callTool });
  expect(await api.state(state.projectId, { known: state })).toEqual(state);
  expect(callTool.mock.calls[1][1]).not.toHaveProperty('ifVersion');
  await expect(api.state(state.projectId, { known: state })).rejects.toThrow('Forbidden');
  expect(callTool).toHaveBeenCalledTimes(3);
});

it('resumes a failed host handshake once and stops when the card closes', async () => {
  vi.useFakeTimers();
  const init = vi.fn().mockRejectedValueOnce(Error('timeout')).mockResolvedValue(undefined);
  const feedback = vi.fn(), deliver = vi.fn<(input: HostContext) => void>();
  const stop = connectHost({ ...host, connect: init }, deliver, feedback);
  await vi.advanceTimersByTimeAsync(0);
  expect(feedback).toHaveBeenCalledWith(true);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(61000);
  expect(feedback).toHaveBeenLastCalledWith(false);
  expect(init).toHaveBeenCalledTimes(2);
  stop(); window.dispatchEvent(new Event('online'));
  init.mock.calls[1][0]({ state });
  expect(deliver).not.toHaveBeenCalled();
  expect(init).toHaveBeenCalledTimes(2);
});

it('reports offline, authentication, backend and host failures separately', () => {
  expect(diagnose(new HttpFailure(401,'expired'), true).title).toBe('授权失效');
  expect(diagnose(new HttpFailure(503,'unavailable'), true).title).toBe('地图服务异常');
  expect(diagnose(new Error('timeout'), true).title).toBe('宿主读取超时');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  expect(diagnose(new Error('timeout'), true).title).toBe('网络离线');
});

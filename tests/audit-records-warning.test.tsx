// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/ui/App';
import { demoState } from '../src/ui/demo';
import type { Conflict, HostAdapter, HostContext, ProjectState } from '../src/ui/types';

const map = (projectId = 'synthetic-records-a', version = 119): ProjectState =>
  ({ ...structuredClone(demoState), projectId, name: projectId, version });
const historyRows = [{ version: 118, reason: 'synthetic saved history', createdAt: demoState.updatedAt }];
const review: Conflict = {
  id: 'synthetic-saved-review', projectId: 'synthetic-records-a', kind: 'invalid_focus',
  message: 'synthetic saved review', status: 'pending', createdAt: demoState.updatedAt,
  delta: { projectId: 'synthetic-records-a', idempotencyKey: 'synthetic-review', expectedVersion: 119,
    timestamp: demoState.updatedAt, source: 'ai', confidence: 1, evidence: [], operations: [] },
};
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  window.history.replaceState({}, '', '/'); sessionStorage.clear(); localStorage.clear();
  fetchMock = vi.fn(async () => { throw new Error('Unexpected browser networking'); });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function bridge() {
  const failed = { conflicts: false, history: false };
  let deliver!: (context: HostContext) => void;
  const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => {
    if (_name !== 'read_project_view') throw new Error('Unexpected write/tool');
    if (args.view === 'state') return { structuredContent: { data: { state: map(args.projectId as string) } } };
    if (args.view === 'conflicts') {
      if (failed.conflicts) throw new Error('SYNTHETIC_PRIVATE_BACKEND_DETAIL');
      return { structuredContent: { data: { conflicts: [review] } } };
    }
    if (args.view === 'history') {
      if (failed.history) return { isError: true, content: [{ type: 'text', text: 'SYNTHETIC_PRIVATE_HISTORY_DETAIL' }] };
      return { structuredContent: { data: { history: historyRows } } };
    }
    throw new Error('Unexpected view');
  });
  const host: HostAdapter = {
    connect: vi.fn(async callback => { deliver = callback; }), canCallTools: () => true,
    callTool, sendRefresh: vi.fn(async () => false), close: vi.fn(),
  };
  return { host, callTool, failed, emit: async (context: HostContext) => { await act(async () => { deliver(context); }); } };
}
async function openRecords(b: ReturnType<typeof bridge>, user: ReturnType<typeof userEvent.setup>) {
  render(<App initialState={map()} initialToken="synthetic-scoped-token" apiBaseUrl="https://synthetic-records.example.invalid" host={b.host} />);
  await screen.findByText('已连接');
  await screen.findByText('有 1 项更新需要你确认');
  await waitFor(() => expect(b.callTool.mock.calls.some(([, args]) => args.view === 'history')).toBe(true));
  await user.click(screen.getByRole('button', { name: /^版本记录$/ }));
  await screen.findByText('synthetic saved history');
}
function assertOldRecordsAndMap() {
  expect(screen.getByText('有 1 项更新需要你确认')).toBeTruthy();
  expect(screen.getByText('synthetic saved history')).toBeTruthy();
  expect(screen.getByText('v119')).toBeTruthy();
  expect(screen.getByText('已连接')).toBeTruthy();
  expect(screen.queryByText(/SYNTHETIC_PRIVATE/)).toBeNull();
  expect(screen.queryByText('连接待恢复')).toBeNull();
}
async function resume() { await act(async () => { window.dispatchEvent(new Event('online')); }); }

describe('branch-specific auxiliary record warnings', () => {
  it('reports only failed approvals, retains old records, and clears them after a successful retry', async () => {
    const b = bridge(), user = userEvent.setup(); await openRecords(b, user);
    b.failed.conflicts = true; await resume();
    await screen.findByText(/^审批记录暂未刷新/);
    expect(screen.queryByText(/^版本记录暂未刷新/)).toBeNull();
    assertOldRecordsAndMap();
    b.failed.conflicts = false;
    await user.click(screen.getByRole('button', { name: '重试记录' }));
    await waitFor(() => expect(screen.queryByText(/暂未刷新，已保留原记录/)).toBeNull());
    assertOldRecordsAndMap(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('reports only failed history, keeps old rows, and retries automatically after the history panel closes', async () => {
    const b = bridge(), user = userEvent.setup(); await openRecords(b, user);
    b.failed.history = true; await resume();
    await screen.findByText(/^版本记录暂未刷新/);
    expect(screen.queryByText(/^审批记录暂未刷新/)).toBeNull();
    assertOldRecordsAndMap();
    await user.click(screen.getByRole('button', { name: /^版本记录$/ }));
    const historyCalls = b.callTool.mock.calls.filter(([, args]) => args.view === 'history').length;
    b.failed.history = false; await resume();
    await waitFor(() => expect(b.callTool.mock.calls.filter(([, args]) => args.view === 'history').length).toBeGreaterThan(historyCalls));
    await waitFor(() => expect(screen.queryByText(/暂未刷新，已保留原记录/)).toBeNull());
    await user.click(screen.getByRole('button', { name: /^版本记录$/ }));
    assertOldRecordsAndMap(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('keeps both failure flags and clears only the branch that actually recovered', async () => {
    const b = bridge(), user = userEvent.setup(); await openRecords(b, user);
    b.failed.conflicts = true; b.failed.history = true; await resume();
    await screen.findByText(/^审批记录和版本记录暂未刷新/);
    assertOldRecordsAndMap();
    b.failed.conflicts = false;
    await user.click(screen.getByRole('button', { name: '重试记录' }));
    await screen.findByText(/^版本记录暂未刷新/);
    expect(screen.queryByText(/^审批记录和版本记录暂未刷新/)).toBeNull();
    assertOldRecordsAndMap();
    b.failed.history = false;
    await user.click(screen.getByRole('button', { name: '重试记录' }));
    await waitFor(() => expect(screen.queryByText(/暂未刷新，已保留原记录/)).toBeNull());
    assertOldRecordsAndMap(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('does not let an old project history failure taint the new project after switching', async () => {
    const b = bridge(); let rejectOld!: (reason: Error) => void;
    b.callTool.mockImplementation(async (_name, args) => {
      if (args.view === 'state') return { structuredContent: { data: { state: map(args.projectId as string, args.projectId === 'synthetic-records-b' ? 7 : 119) } } };
      if (args.view === 'conflicts') return { structuredContent: { data: { conflicts: [] } } };
      if (args.projectId === 'synthetic-records-a') return new Promise((_, reject) => { rejectOld = reject; });
      return { structuredContent: { data: { history: [] } } };
    });
    render(<App initialState={map()} initialToken="synthetic-scoped-token" apiBaseUrl="https://synthetic-records.example.invalid" host={b.host} />);
    await waitFor(() => expect(rejectOld).toBeTypeOf('function'));
    await b.emit({ state: map('synthetic-records-b', 7), projectToken: 'synthetic-b-token', apiBaseUrl: 'https://synthetic-b.example.invalid' });
    await screen.findByText('v7'); await screen.findByText('已连接');
    await act(async () => { rejectOld(new Error('SYNTHETIC_OLD_PROJECT_FAILURE')); });
    expect(screen.getByText('synthetic-records-b')).toBeTruthy();
    expect(screen.queryByText(/暂未刷新，已保留原记录/)).toBeNull();
    expect(screen.queryByText(/SYNTHETIC_OLD_PROJECT_FAILURE/)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/ui/App';
import { ApiClient } from '../src/ui/api';
import { demoState } from '../src/ui/demo';
import type { HostAdapter } from '../src/ui/types';

const owner = 'synthetic-browser-only';
const projectId = demoState.projectId;
const reply = (data: unknown) => ({ ok: true, json: async () => data });
const browserFetch = vi.fn(async (url: string, _init: RequestInit) => {
  if (url.endsWith('/session')) return reply({ state: demoState, projectToken: 'session-token', apiBaseUrl: window.location.origin });
  if (new URL(url).pathname.endsWith('/conflicts')) return reply({ conflicts: [] });
  if (new URL(url).pathname.endsWith('/history')) return reply({ history: [] });
  return reply({ state: demoState });
});

beforeEach(() => { browserFetch.mockClear(); vi.stubGlobal('fetch', browserFetch); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('does not show owner login or recovery in a frame, including before the first result arrives', async () => {
  vi.stubGlobal('parent', {});
  const host: HostAdapter = { connect: async () => {}, close: () => {}, sendRefresh: async () => false };
  const waiting = render(<App host={host} />);
  expect(waiting.container.querySelector('input[type=password]')).toBeNull();
  waiting.unmount();
  const map = render(<App initialState={demoState} host={host} />);
  await userEvent.setup().click(screen.getByRole('button', { name: '连接设置' }));
  expect(map.container.querySelector('input[type=password]')).toBeNull();
  expect(screen.queryByRole('button', { name: '更新连接凭据' })).toBeNull();
  expect(browserFetch).not.toHaveBeenCalled();
});

it('blocks owner credentials at the transport boundary if a tool bridge becomes available', async () => {
  const host: HostAdapter = {
    connect: async () => {}, close: () => {}, sendRefresh: async () => false, canCallTools: () => true,
    callTool: vi.fn(async () => ({ data: { state: demoState } })),
  };
  const api = new ApiClient();
  api.configure('original-project-token', 'https://synthetic.example.invalid');
  api.useHost(host);
  await expect(api.bind('a', 'A', '', owner)).rejects.toThrow(/独立浏览器/);
  await expect(api.restore(projectId, owner)).rejects.toThrow(/独立浏览器/);
  expect(browserFetch).not.toHaveBeenCalled();
  expect(host.callTool).not.toHaveBeenCalled();
  await api.state(projectId);
  expect(host.callTool).toHaveBeenCalledWith('read_project_view', { projectId, projectToken: 'original-project-token', view: 'state' });
});

it('uses a one-time same-origin exchange in standalone mode and scopes subsequent requests', async () => {
  const user = userEvent.setup();
  render(<App initialState={demoState} initialToken="old-project-token" apiBaseUrl="https://synthetic.example.invalid" />);
  await screen.findByText('已连接');
  await user.click(screen.getByRole('button', { name: '连接设置' }));
  await user.type(screen.getByLabelText('新的部署者凭据'), owner);
  await user.click(screen.getByRole('button', { name: '更新连接凭据' }));
  await waitFor(() => expect(screen.queryByLabelText('新的部署者凭据')).toBeNull());
  const calls = browserFetch.mock.calls;
  const ownerRequests = calls.filter(([, init]) => JSON.stringify(init).includes(owner));
  expect(ownerRequests).toHaveLength(1);
  expect(ownerRequests[0][0]).toBe(`${window.location.origin}/api/projects/${projectId}/session`);
  expect(ownerRequests[0][1]).toMatchObject({
    method: 'POST', mode: 'same-origin', redirect: 'error', headers: { Authorization: `Bearer ${owner}` },
  });
  await waitFor(() => expect(calls.some(([, init]) =>
    (init.headers as Record<string, string>).Authorization === 'Bearer session-token')).toBe(true));
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server/app.js';
import { OWNER } from '../src/server/auth.js';

const config = {
  ownerSecret: 'mock-conditional-owner-'.repeat(3), signingSecret: 'mock-conditional-signing-'.repeat(3),
  publicUrl: 'http://127.0.0.1:3000', widgetOrigin: 'https://widget.example.invalid',
  allowedOrigins: ['http://127.0.0.1:3000'], dbPath: ':memory:', host: '127.0.0.1', port: 0,
};
const marker = 'private-test-project-content';
let runtime: ReturnType<typeof createApp>, server: Server, client: Client;
let origin: string, projectId: string, projectToken: string;

beforeEach(async () => {
  runtime = createApp(config);
  server = runtime.app.listen(0, config.host);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected temporary TCP port');
  origin = `http://127.0.0.1:${address.port}`;
  projectId = runtime.store.bind(OWNER, { bindingKey: 'poll', name: marker, goal: 's'.repeat(8000) }).state.projectId;
  projectToken = runtime.auth.issue('project', projectId);
  client = new Client({ name: 'conditional-read-regression', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${runtime.auth.issue('oauth')}` } },
  }));
});
afterEach(async () => {
  await client.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  runtime.close();
});

function get(suffix = '', id = projectId) {
  return fetch(`${origin}/api/projects/${id}${suffix}`, { headers: { Authorization: `Bearer ${projectToken}` } });
}
function host(args: Record<string, unknown>) {
  return client.callTool({ name: 'read_project_view', arguments: { projectId, projectToken, ...args } });
}
async function data(args: Record<string, unknown>) {
  const result = await host(args);
  expect(result.isError).not.toBe(true);
  return (result.structuredContent as { data: unknown }).data;
}

describe('conditional project UI polling', () => {
  it('returns tiny responses only for a matching version and keeps complete history available on demand', async () => {
    const unchanged = { projectId, version: 0, unchanged: true };
    const initial = await (await get()).json();
    expect(initial.state.name).toBe(marker);
    expect(await data({ view: 'state' })).toEqual(initial);
    expect(await (await get('?ifVersion=0')).json()).toEqual(unchanged);
    expect(await data({ view: 'state', ifVersion: 0 })).toEqual(unchanged);
    const renamed = runtime.store.bind(OWNER, { bindingKey: 'poll', name: 'new name' }).state;
    expect(await (await get('?ifVersion=0')).json()).toEqual({ state: renamed });
    expect(await data({ view: 'state', ifVersion: 0 })).toEqual({ state: renamed });
    expect(await data({ view: 'state', ifVersion: 2 })).toEqual({ state: renamed });
    const index = await (await get('/history?view=index')).json();
    expect(index).toEqual(await data({ view: 'history' }));
    expect(index.history.map((r: { version: number }) => r.version)).toEqual([1, 0]);
    expect(JSON.stringify(index)).not.toContain(marker);
    expect(JSON.stringify(index).length).toBeLessThan(512);
    const full = await (await get('/history')).json();
    expect(full.history[1].state).toEqual(initial.state);
    expect(full.history[0].state).toEqual(renamed);
  });

  it('detects new proposals and decisions even while the project version remains unchanged', async () => {
    const initial = await (await get('/conflicts?ifRevision=initial')).json();
    expect(initial).toEqual({ conflicts: [], revision: expect.any(String) });
    expect(await data({ view: 'conflicts', ifRevision: initial.revision }))
      .toEqual({ projectId, unchanged: true, revision: initial.revision });
    const pending = runtime.store.apply(OWNER, {
      projectId, expectedVersion: 0, idempotencyKey: 'proposal',
      timestamp: new Date().toISOString(), source: 'ai', confidence: 0.2, evidence: [],
      operations: [{ type: 'UPDATE_GOAL', goal: marker }],
    }).conflict!;
    const changed = await (await get(`/conflicts?ifRevision=${initial.revision}`)).json();
    expect(changed.conflicts).toEqual([pending]);
    expect(changed.revision).not.toBe(initial.revision);
    expect(await data({ view: 'conflicts', ifRevision: initial.revision })).toEqual(changed);
    expect(await (await get(`/conflicts?ifRevision=${changed.revision}`)).json())
      .toEqual({ projectId, unchanged: true, revision: changed.revision });
    const rejected = runtime.store.review(OWNER, projectId, pending.id, 'reject', 0);
    const decision = await (await get(`/conflicts?ifRevision=${changed.revision}`)).json();
    expect(decision.revision).not.toBe(changed.revision);
    expect(decision.conflicts).toEqual([rejected.conflict]);
    expect(await data({ view: 'conflicts', ifRevision: changed.revision })).toEqual(decision);
    expect(await data({ view: 'state', ifVersion: 0 })).toEqual({ projectId, version: 0, unchanged: true });
    expect(await (await get('/conflicts')).json()).toEqual({ conflicts: [rejected.conflict] });
    expect(await data({ view: 'conflicts' })).toEqual({ conflicts: [rejected.conflict] });
  });

  it('does not disclose a version or an audit revision across project or owner boundaries', async () => {
    const other = runtime.store.bind(OWNER, { bindingKey: 'other-project', name: 'Other' }).state;
    for (const suffix of ['?ifVersion=0', '/conflicts?ifRevision=initial', '/history?view=index']) {
      expect((await get(suffix, other.projectId)).status).toBe(403);
    }
    for (const args of [{ view: 'state', ifVersion: 0 }, { view: 'conflicts', ifRevision: 'initial' }, { view: 'history' }]) {
      const denied = await host({ ...args, projectId: other.projectId });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toBeUndefined();
    }
    expect(() => runtime.store.stateView('other-owner', projectId, 0)).toThrow(/not found/);
    expect(() => runtime.store.conflictView('other-owner', projectId, 'initial')).toThrow(/not found/);
    expect(() => runtime.store.conflictView('other-owner', projectId, 'previous')).toThrow(/not found/);
  });

  it('rejects malformed conditional parameters without treating them as a version match', async () => {
    for (const suffix of ['?ifVersion=', '?ifVersion=-1', '?ifVersion=0.1', '?ifVersion=0&ifVersion=1',
      '/conflicts?ifRevision=', '/history?view=unknown']) {
      expect((await get(suffix)).status).toBe(400);
    }
    expect((await host({ view: 'state', ifVersion: -1 })).isError).toBe(true);
    expect((await host({ view: 'conflicts', ifRevision: '' })).isError).toBe(true);
  });
});

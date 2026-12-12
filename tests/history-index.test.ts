import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ProjectStore, StoreError } from '../src/store/index.js';
import { Auth, OWNER } from '../src/server/auth.js';
import { createMcpServer } from '../src/server/mcp.js';
import type { ProjectStateDelta } from '../src/domain/schema.js';

const stores: ProjectStore[] = [];
const marker = 'history-index-private-fixture';
const config = { ownerSecret: 'synthetic-history-owner-'.repeat(3), signingSecret: 'synthetic-history-signing-'.repeat(3),
  publicUrl: 'http://127.0.0.1:3999', widgetOrigin: 'https://synthetic-widget.example',
  allowedOrigins: ['http://127.0.0.1:3999'], dbPath: ':memory:', host: '127.0.0.1', port: 3999 };
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function fixture(nodeCount = 2, versions = 2) {
  const store = new ProjectStore(':memory:'); stores.push(store);
  let state = store.bind(OWNER, { bindingKey: 'history-index-fixture', name: marker }).state;
  const projectId = state.projectId;
  const apply = (version: number, operations: ProjectStateDelta['operations']) => {
    const result = store.apply(OWNER, { projectId, expectedVersion: state.version, idempotencyKey: 'synthetic-' + version,
      timestamp: new Date(Date.UTC(2026, 9, 27, 0, 0, version)).toISOString(), source: 'manual', confidence: 1, evidence: [], operations });
    expect(result.outcome).toBe('applied'); state = result.state;
  };
  if (versions > 0) apply(1, Array.from({ length: nodeCount }, (_, index) => ({ type: 'ADD_NODE' as const, node: {
    id: 'node-' + index, title: 'Synthetic task ' + index, summary: marker + ' ' + 'S'.repeat(512),
  } })));
  for (let version = 2; version <= versions; version++) apply(version, [{ type: 'UPDATE_NODE', nodeId: 'node-0', changes: { summary: marker + ' revision ' + version } }]);
  return { store, projectId, state };
}

describe('UI history metadata index', () => {
  it('retains every version in descending order without returning snapshots or task content', () => {
    const { store, projectId } = fixture(112, 120);
    const entries = store.historyIndex(OWNER, projectId);
    const full = store.history(OWNER, projectId);
    expect(entries).toHaveLength(121);
    expect(entries.map(entry => entry.version)).toEqual(Array.from({ length: 121 }, (_, index) => 120 - index));
    expect(entries).toEqual(full.map(({ version, reason, createdAt }) => ({ version, reason, createdAt })));
    for (const entry of entries) expect(Object.keys(entry).sort()).toEqual(['createdAt', 'reason', 'version']);
    expect(JSON.stringify(entries)).not.toContain(marker);
    expect(Buffer.byteLength(JSON.stringify(entries))).toBeLessThan(20000);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(2000000);
  });

  it('returns the initial version even before a task has been saved', () => {
    const { store, projectId } = fixture(0, 0);
    const entries = store.historyIndex(OWNER, projectId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({ version: 0, reason: 'initialize', createdAt: expect.any(String) });
  });

  it('enforces the same owner/project boundary as full history', () => {
    const { store, projectId } = fixture();
    const other = store.bind('other-owner', { bindingKey: 'history-index-fixture', name: 'Other fixture' }).state;
    expect(() => store.historyIndex('other-owner', projectId)).toThrow(StoreError);
    expect(() => store.historyIndex(OWNER, other.projectId)).toThrow(/not found/);
    expect(() => store.historyIndex(OWNER, 'missing-project')).toThrow(/not found/);
    expect(store.historyIndex('other-owner', other.projectId).map(entry => entry.version)).toEqual([0]);
  });

  it('does not change saved state, version, history or conflicts when read repeatedly', () => {
    const { store, projectId } = fixture();
    const before = { state: store.get(OWNER, projectId), history: store.history(OWNER, projectId), conflicts: store.conflicts(OWNER, projectId) };
    for (let attempt = 0; attempt < 3; attempt++) store.historyIndex(OWNER, projectId);
    expect({ state: store.get(OWNER, projectId), history: store.history(OWNER, projectId), conflicts: store.conflicts(OWNER, projectId) }).toEqual(before);
  });

  it('keeps complete historical snapshots and rollback available without relying on UI snapshots', () => {
    const { store, projectId } = fixture();
    const before = store.history(OWNER, projectId);
    const original = before.find(entry => entry.version === 1)!;
    expect(original.state.nodes[0].summary).toContain(marker);
    store.historyIndex(OWNER, projectId);
    const restored = store.rollback(OWNER, projectId, 1, 2);
    expect(restored.outcome).toBe('applied'); expect(restored.state.version).toBe(3);
    expect(restored.state.nodes.map(node => node.id)).toEqual(original.state.nodes.map(node => node.id));
    expect(restored.state.nodes[0].summary).toBe(original.state.nodes[0].summary);
    expect(store.history(OWNER, projectId).find(entry => entry.version === 1)).toEqual(original);
    expect(store.history(OWNER, projectId)).toHaveLength(4);
    expect(store.historyIndex(OWNER, projectId)[0]).toMatchObject({ version: 3, reason: 'rollback to version 1' });
  });

  it('returns the compact index over the existing app-only MCP view and leaves state/conflicts shapes intact', async () => {
    const { store, projectId, state } = fixture(112, 120);
    const auth = new Auth(config);
    const server = createMcpServer(store, auth, { ownerId: OWNER, kind: 'oauth' });
    const client = new Client({ name: 'history-index-synthetic-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport); await client.connect(clientTransport);
    try {
      const args = { projectId, projectToken: auth.issue('project', projectId) };
      const result = await client.callTool({ name: 'read_project_view', arguments: { ...args, view: 'history' } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ data: { history: store.historyIndex(OWNER, projectId) } });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(20000);
      expect(JSON.stringify(result)).not.toContain(marker);
      const unchanged = await client.callTool({ name: 'read_project_view', arguments: { ...args, view: 'state' } });
      expect(unchanged.structuredContent).toEqual({ data: { state } });
      const conflicts = await client.callTool({ name: 'read_project_view', arguments: { ...args, view: 'conflicts' } });
      expect(conflicts.structuredContent).toEqual({ data: { conflicts: [] } });
      const other = store.bind(OWNER, { bindingKey: 'other-project', name: 'Other' }).state;
      for (const invalid of [{ ...args, projectId: other.projectId }, { ...args, projectToken: args.projectToken + 'tampered' }]) {
        expect((await client.callTool({ name: 'read_project_view', arguments: { ...invalid, view: 'history' } })).isError).toBe(true);
      }
      expect(store.get(OWNER, projectId)).toEqual(state);
    } finally { await client.close(); await server.close(); }
  });
});

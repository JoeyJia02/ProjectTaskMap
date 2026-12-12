import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ProjectOverview, ProjectStateDelta } from '../src/domain/schema.js';
import { ProjectStore } from '../src/store/index.js';
import { Auth, OWNER } from '../src/server/auth.js';
import { createMcpServer } from '../src/server/mcp.js';

let store: ProjectStore, projectId: string;
const timestamp = '2026-10-01T00:00:00Z';
const evidence = [{ id: 'source', kind: 'overview' as const, label: 'Synthetic overview', timestamp }];
const binding = { bindingKey: 'review-test', name: 'Synthetic map' };
beforeEach(() => {
  store = new ProjectStore(':memory:');
  projectId = store.bind(OWNER, binding).state.projectId;
});
afterEach(() => store.close());

function overview(reconcileId: string, nodes: ProjectOverview['nodes']): ProjectOverview {
  return { projectId, expectedVersion: store.get(OWNER, projectId).version, timestamp, confidence: 1,
    reconcileId, nodes, evidence, coverage: 'Test observations only' };
}

describe('original request replay after review', () => {
  it.each(['approve', 'reject'] as const)('replays pending and %s decisions across revisions without another review', action => {
    const delta: ProjectStateDelta = { projectId, expectedVersion: 0, timestamp, confidence: 0.2, source: 'ai',
      idempotencyKey: 'request', evidence, operations: [{ type: 'ADD_NODE', node: { id: 'task', title: 'Task' } }] };
    const original = store.apply(OWNER, delta).conflict!;
    expect(original.kind).toBe('low_confidence');
    const renamed = store.bind(OWNER, { ...binding, name: 'Intervening edit' }).state;
    expect(store.apply(OWNER, delta)).toEqual({ outcome: 'pending', state: renamed, conflict: original });
    const reviewed = store.review(OWNER, projectId, original.id, action, renamed.version);
    expect(reviewed.conflict?.status).toBe(action === 'approve' ? 'approved' : 'rejected');
    expect(store.apply(OWNER, delta)).toEqual({ outcome: 'duplicate', state: reviewed.state, conflict: reviewed.conflict });
    const current = store.bind(OWNER, { ...binding, name: 'After review' }).state;
    const history = store.history(OWNER, projectId);
    expect(store.apply(OWNER, delta)).toEqual({ outcome: 'duplicate', state: current, conflict: reviewed.conflict });
    expect(store.conflicts(OWNER, projectId)).toEqual([reviewed.conflict]);
    expect(store.history(OWNER, projectId)).toEqual(history);
    expect(current.nodes).toHaveLength(action === 'approve' ? 1 : 0);

    const changed = { ...delta, confidence: 1 };
    const collision = store.apply(OWNER, changed).conflict!;
    expect(collision.kind).toBe('idempotency_conflict');
    store.review(OWNER, projectId, collision.id, 'reject', current.version);
    expect(store.apply(OWNER, changed)).toMatchObject({ outcome: 'duplicate', conflict: { id: collision.id, status: 'rejected' } });
    expect(store.apply(OWNER, delta).conflict).toEqual(reviewed.conflict);
    expect(store.conflicts(OWNER, projectId)).toHaveLength(2);
  });
});

describe('overview task references', () => {
  it('maps forward aliases on both new and edited ideas without losing other metadata or creating spurious edits', () => {
    store.reconcile(OWNER, overview('seed', [
      { id: 'saved-task', title: 'Task' },
      { id: 'existing', title: 'Old idea', status: 'parking', metadata: { ideaPinned: true } },
    ]));
    const nodes: ProjectOverview['nodes'] = [
      { id: 'new', title: 'New idea', status: 'parking', metadata: { relatedNodeIds: ['temporary', 'second'], ideaPriority: 'high' } },
      { id: 'existing', title: 'Old idea', metadata: { relatedNodeIds: ['temporary'] } },
      { id: 'temporary', title: 'Task' }, { id: 'second', title: 'Second task' },
    ];
    const result = store.reconcile(OWNER, overview('link', nodes));
    expect(result.outcome).toBe('applied');
    expect(result.state.nodes.find(node => node.id === 'new')?.metadata).toEqual({ relatedNodeIds: ['saved-task', 'second'], ideaPriority: 'high' });
    expect(result.state.nodes.find(node => node.id === 'existing')?.metadata).toEqual({ ideaPinned: true, relatedNodeIds: ['saved-task'] });
    expect(store.reconcile(OWNER, overview('check', nodes)).outcome).toBe('no_op');
    const invalid = store.reconcile(OWNER, overview('invalid', [{ id: 'existing', title: 'Old idea', metadata: { relatedNodeIds: ['unknown'] } }]));
    expect(invalid.conflict?.kind).toBe('invalid_relation');
    expect(invalid.state).toEqual(result.state);
  });
});

async function withMcp(run: (client: Client) => Promise<void>) {
  const auth = new Auth({ ownerSecret: 'synthetic-owner-'.repeat(3), signingSecret: 'synthetic-signing-'.repeat(3),
    publicUrl: 'https://example.invalid', widgetOrigin: 'https://widget.example.invalid',
    allowedOrigins: [], dbPath: ':memory:', host: '127.0.0.1', port: 0 });
  const server = createMcpServer(store, auth, { ownerId: OWNER, kind: 'oauth' });
  const client = new Client({ name: 'synthetic-review-check', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try { await server.connect(b); await client.connect(a); await run(client); }
  finally { await client.close(); await server.close(); }
}

describe('MCP review response contract', () => {
  it('returns the complete large proposal, keeps the direct delta limit and applies an approved request only once', () => withMcp(async client => {
    const request = overview('r'.repeat(200), Array.from({ length: 301 }, (_, index) => ({ id: 't' + index, title: 'Task ' + index })));
    request.confidence = 0.5;
    const submit = () => client.callTool({ name: 'reconcile_project', arguments: { overview: request } });
    const response = await submit();
    expect(response.isError).not.toBe(true);
    const [record] = store.conflicts(OWNER, projectId);
    expect(response.structuredContent).toMatchObject({ outcome: 'pending', conflict: { id: record.id, delta: { idempotencyKey: 'reconcile:' + request.reconcileId } } });
    expect(response.structuredContent).toHaveProperty('conflict.delta.operations.length', 301);
    const invalid = await client.callTool({ name: 'apply_project_delta', arguments: { delta: { ...record.delta, idempotencyKey: 'direct' } } });
    expect(invalid.isError).toBe(true);
    const saved = store.review(OWNER, projectId, record.id, 'approve', 0);
    expect(saved.state.nodes).toHaveLength(301);
    const replay = await submit();
    expect(replay.isError).not.toBe(true);
    expect(replay.structuredContent).toMatchObject({ outcome: 'duplicate', conflict: { id: record.id, status: 'approved' }, state: { version: 1 } });
    expect(store.conflicts(OWNER, projectId)).toHaveLength(1);
  }));

  it('delivers a long derived block reason and a prefixed turn ID even when proposals are held for review', () => withMcp(async client => {
    store.reconcile(OWNER, overview('seed', [{ id: 'task', title: 'Task' }]));
    const reason = 'x'.repeat(301);
    const request = overview('block', [{ id: 'task', title: 'Task', status: 'blocked', metadata: { blockReason: reason } }]);
    const blocked = await client.callTool({ name: 'reconcile_project', arguments: { overview: { ...request, confidence: 0.3 } } });
    expect(blocked.structuredContent).toHaveProperty('conflict.delta.operations.1.reason', reason);
    const assessment = { turnId: 't'.repeat(200), projectId, timestamp, expectedVersion: 1, confidence: 0.2, meaningful: true,
      evidence, operations: [{ type: 'UPDATE_GOAL', goal: 'Another goal' }] };
    const submit = () => client.callTool({ name: 'assess_project_turn', arguments: { assessment } });
    const turn = await submit();
    expect(turn.structuredContent).toHaveProperty('conflict.delta.idempotencyKey', 'turn:' + assessment.turnId);
    const record = store.conflicts(OWNER, projectId).find(item => item.delta.idempotencyKey === 'turn:' + assessment.turnId)!;
    store.review(OWNER, projectId, record.id, 'reject', 1);
    const replay = await submit();
    expect(replay.structuredContent).toMatchObject({ outcome: 'duplicate', conflict: { id: record.id, status: 'rejected' } });
    expect(replay.content).toMatchObject([{ type: 'text', text: expect.stringContaining('未应用') }]);
  }));
});

// @vitest-environment jsdom
import { App as McpApp } from '@modelcontextprotocol/ext-apps';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostAdapter } from '../src/ui/host';
import { demoState } from '../src/ui/demo';

const metadata = { projectToken: 'synthetic-late', apiBaseUrl: 'https://map.example.invalid' };
function publish(globals: Record<string, unknown>) {
  window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals } }));
}
afterEach(() => {
  delete window.openai;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('late host delivery', () => {
  it('waits for the injected callTool bridge without starting a second handshake or replaying global events', async () => {
    vi.stubGlobal('parent', {});
    const initialize = vi.spyOn(McpApp.prototype, 'connect').mockResolvedValue(undefined);
    const callTool = vi.fn(async () => ({ data: { state: demoState } }));
    window.openai = { callTool };
    const host = createHostAdapter(), receive = vi.fn();
    await host.connect(receive);
    await host.connect(receive);
    expect(initialize).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();

    const globals = { toolOutput: { state: demoState }, toolResponseMetadata: metadata };
    Object.assign(window.openai, globals);
    publish(globals);
    publish({ theme: 'dark' });
    expect(receive).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledWith({ state: demoState, ...metadata });
    expect(host.canCallTools?.()).toBe(true);
    await host.callTool?.('read_project_view', { view: 'state' });
    expect(callTool).toHaveBeenCalledOnce();

    host.close();
    publish({ toolOutput: { state: { ...demoState, version: demoState.version + 1 } } });
    expect(receive).toHaveBeenCalledOnce();
    expect(host.canCallTools?.()).toBe(false);
  });

  it('accepts separate metadata and snapshot deliveries including same-version enrichment', async () => {
    window.openai = { callTool: vi.fn() };
    const host = createHostAdapter(), receive = vi.fn();
    await host.connect(receive);
    publish({ toolResponseMetadata: { call_tool_result: { _meta: metadata } } });
    const empty = { ...demoState, nodes: [] };
    publish({ toolOutput: { structuredContent: { state: empty } } });
    publish({ toolOutput: { structuredContent: { state: demoState } } });
    expect(receive.mock.calls.map(([value]) => value)).toEqual([metadata, { state: empty }, { state: demoState }]);
    host.close();
  });

  it('reports new tool access even when the initial snapshot has not changed', async () => {
    window.openai = { toolOutput: { state: demoState }, toolResponseMetadata: { projectToken: metadata.projectToken } };
    const host = createHostAdapter(), availability: boolean[] = [];
    await host.connect(() => availability.push(Boolean(host.canCallTools?.())));
    window.openai.callTool = vi.fn();
    publish({});
    publish({ theme: 'dark' });
    expect(availability).toEqual([false, true]);
    host.close();
  });

  it('uses one standard handshake in an iframe without an injected tool bridge', async () => {
    vi.stubGlobal('parent', {});
    const initialize = vi.spyOn(McpApp.prototype, 'connect').mockResolvedValue(undefined);
    const host = createHostAdapter(), receive = vi.fn();
    await Promise.all([host.connect(receive), host.connect(receive)]);
    expect(initialize).toHaveBeenCalledOnce();
    const app = initialize.mock.instances[0] as unknown as McpApp;
    const result = { content: [], structuredContent: { state: demoState }, _meta: metadata };
    app.ontoolresult?.(result);
    publish({ toolOutput: { state: demoState } });
    expect(receive).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledWith({ state: demoState, ...metadata });
    host.close();
    app.ontoolresult?.(result);
    expect(receive).toHaveBeenCalledOnce();
  });
});

import { App as McpApp } from '@modelcontextprotocol/ext-apps';
import { observeContentSize } from './resize';
import type { HostAdapter, HostContext, ProjectState, Delta } from './types';

interface OpenAiHost {
  widgetState?: unknown;
  setWidgetState?: (value: Record<string, unknown>) => void | Promise<void>;
  toolOutput?: unknown;
  toolResponseMetadata?: Record<string, unknown>;
  sendFollowUpMessage?: (options: { prompt: string }) => Promise<unknown>;
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}
declare global { interface Window { openai?: OpenAiHost } }

function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {}; }
export function parseToolResult(output: unknown, suppliedMeta?: unknown): HostContext {
  const envelope = record(output);
  const structured = record(envelope.structuredContent || envelope);
  const supplied = record(suppliedMeta);
  // Partial metadata must not hide valid fields from a lower-priority source.
  const metadata = [record(record(supplied.call_tool_result)._meta), record(record(supplied.mcp_tool_result)._meta), supplied, record(envelope._meta)];
  const meta = {
    projectToken: metadata.find(value => typeof value.projectToken === 'string' && value.projectToken.trim().length > 0)?.projectToken,
    apiBaseUrl: metadata.find(value => typeof value.apiBaseUrl === 'string' && value.apiBaseUrl.trim().length > 0)?.apiBaseUrl,
    pendingDelta: metadata.find(value => value.pendingDelta && typeof value.pendingDelta === 'object' && !Array.isArray(value.pendingDelta))?.pendingDelta,
  };
  const state = record(structured.state);
  const binding = record(structured.binding);
  return {
    ...(typeof state.projectId === 'string' && Array.isArray(state.nodes) && typeof state.version === 'number' ? { state: state as unknown as ProjectState } : {}),
    ...(typeof binding.bindingKey === 'string' ? { bindingKey: binding.bindingKey } : {}),
    ...(typeof meta.projectToken === 'string' ? { projectToken: meta.projectToken } : {}),
    ...(typeof meta.apiBaseUrl === 'string' ? { apiBaseUrl: meta.apiBaseUrl } : {}),
    ...(meta.pendingDelta && typeof meta.pendingDelta === 'object' ? { pendingDelta: meta.pendingDelta as Delta } : {}),
  };
}

export function createHostAdapter(): HostAdapter {
  let app: McpApp | null = null;
  let standardConnected = false;
  let listener: EventListener | null = null;
  let stopResize: (() => void) | undefined;
  let closed = false;
  return {
    canCallTools: () => !closed && (typeof window.openai?.callTool === 'function' || standardConnected && Boolean(app?.getHostCapabilities()?.serverTools)),
    async callTool(name, args) {
      if (closed) throw new Error('地图连接已关闭，请重新打开。');
      if (typeof window.openai?.callTool === 'function') return window.openai.callTool(name, args);
      if (app && standardConnected) return app.callServerTool({ name, arguments: args });
      throw new Error('宿主尚未提供地图工具连接，请重新打开地图。');
    },
    async connect(onContext) {
      if (closed || listener || app) return;
      const legacy = window.openai;
      const initial = parseToolResult(legacy?.toolOutput, legacy?.toolResponseMetadata);
      // The injected bridge can provide callTool before its first tool result.
      // Subscribe immediately and don't start a competing ui/initialize handshake.
      if (initial.state || typeof legacy?.callTool === 'function' || typeof legacy?.sendFollowUpMessage === 'function') {
        let last: HostContext | undefined;
        let hadTools = false;
        const deliver = (context: HostContext) => {
          if (closed || !Object.keys(context).length) return;
          const hasTools = typeof window.openai?.callTool === 'function';
          // Unrelated global events often repeat the same snapshot. A new
          // object or late tool access can still make this version usable.
          if (last && hadTools === hasTools && last.state === context.state && last.bindingKey === context.bindingKey
            && last.projectToken === context.projectToken && last.apiBaseUrl === context.apiBaseUrl
            && last.pendingDelta === context.pendingDelta) return;
          last = context;
          hadTools = hasTools;
          onContext(context);
        };
        listener = event => {
          const detail = record((event as CustomEvent).detail);
          const globals = record(detail.globals);
          deliver(parseToolResult(globals.toolOutput ?? window.openai?.toolOutput, globals.toolResponseMetadata ?? window.openai?.toolResponseMetadata));
        };
        window.addEventListener('openai:set_globals', listener);
        deliver(initial);
        return;
      }
      if (window.parent === window) return;
      app = new McpApp({ name: 'Project Task Map', version: '0.1.0' }, {}, { autoResize: false });
      const connectingApp = app;
      app.ontoolresult = result => { if (!closed) onContext(parseToolResult(result)); };
      try { await connectingApp.connect(undefined, { timeout: 6000 }); }
      catch (failure) {
        if (app === connectingApp) app = null;
        await connectingApp.close().catch(() => {});
        throw failure;
      }
      if (closed) { await connectingApp.close(); return; }
      standardConnected = true;
      const root = document.getElementById('root');
      if (root) stopResize = observeContentSize(root, size => connectingApp.sendSizeChanged(size));
    },
    async sendRefresh(prompt) {
      if (app && standardConnected && app.getHostCapabilities()?.message?.text) {
        const result = await app.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
        return !result.isError;
      }
      if (window.openai?.sendFollowUpMessage) { await window.openai.sendFollowUpMessage({ prompt }); return true; }
      return false;
    },
    close() {
      closed = true;
      stopResize?.();
      if (listener) window.removeEventListener('openai:set_globals', listener);
      listener = null;
      if (app) void app.close();
      app = null; standardConnected = false;
    },
  };
}

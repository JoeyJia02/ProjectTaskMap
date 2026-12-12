import { clearReviewedFamily } from './review-model';
import { QuickIdea } from './QuickIdea';
import { ParkingLot, relatedIds } from './ParkingLot';
import { useEditDraft } from './useEditDraft';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ApiClient } from './api';
import { createHostAdapter } from './host';
import { TaskBrowser } from './TaskBrowser';
import { ReviewSection } from './ReviewChanges';
import { Status, statusLabels } from './TaskTree';
import { demoState } from './demo';
import type { Conflict, Delta, HistoryEntry, HostAdapter, HostContext, MutationResult, Operation, ProjectState, TaskNode, TaskStatus } from './types';

import { useProjectView, tabs } from './viewPreferences';
import { connectHost, useConnection } from './connection';
const timeOfDay = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
const timeLabel = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '尚未同步';
const uuid = () => crypto.randomUUID();
const nextStepText = (node?: TaskNode) => typeof node?.metadata.nextStep === 'string' ? node.metadata.nextStep : '';
function savedBinding() { try { return sessionStorage.getItem('task-map.binding') || `map-${uuid()}`; } catch { return `map-${uuid()}`; } }

export function refreshPrompt(state: ProjectState) {
  return `输出我们任务概况目前进度，并更新 Taskmap。当前 projectId=${state.projectId}，版本=${state.version}。先基于当前可访问的项目上下文输出目标、任务进展、当前焦点、下一步、阻塞、决策及暂存事项，并明确上下文覆盖范围和来源；再用 get_project_state 读取最新状态并调用 reconcile_project 工具增量合并。仅整理当前可见且有依据的项目事实；没有新增可核实事实时保留已保存地图并如实说明没有新增事实；只有读回地图确实未保存任务时才说明当前地图尚未保存任务。不编造任务，不读取不可见的其他对话。保留已有节点 ID、人工更改和未提及的任务，不把重复提及视为重新开启。完成后用文字说明保存结果和版本；pending 仅表示待审，不报告为已导入。当前地图会自动读取已保存的变化，不要调用 get_project_map 创建新界面。`;
}

export function App({ initialState, initialToken = '', apiBaseUrl = '', host: suppliedHost }: { initialState?: ProjectState; initialToken?: string; apiBaseUrl?: string; host?: HostAdapter }) {
  const isDemo = !initialState && new URLSearchParams(window.location.search).get('demo') === '1';
  const [state, setState] = useState<ProjectState | null>(initialState || (isDemo ? demoState : null));
  const stateRef = useRef(state); stateRef.current = state;
  const projectRef = useRef(state?.projectId);
  const { view, update: updateView } = useProjectView(state?.projectId);
  const { tab, compact } = view;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [auditFailures, setAuditFailures] = useState({ conflicts: false, history: false });
  const auditLabel = auditFailures.conflicts && auditFailures.history ? '审批记录和版本记录'
    : auditFailures.conflicts ? '审批记录' : auditFailures.history ? '版本记录' : '';
  const auditError = auditLabel ? `${auditLabel}暂未刷新，已保留原记录，将自动重试。` : '';
  const [verifiedConnection, setVerifiedConnection] = useState(false);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [connected, setConnected] = useState(Boolean(initialToken));
  const [bridgeFailed, setBridgeFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [ideaSeed, setIdeaSeed] = useState<{ key: string; ids: string[] } | null>(null);
  function setTab(next: typeof tabs[number]) {
    if (next !== 'Parking Lot') setIdeaSeed(null);
    updateView({ tab: next });
  }
  function captureIdea(ids: string[] = []) { setSelectedId(null); setIdeaSeed({ key: uuid(), ids }); setTab('Parking Lot'); }
  const [showPrompt, setShowPrompt] = useState(false);
  const [rollbackTarget, setRollbackTarget] = useState<number | null>(null);
  const [bindingKey, setBindingKey] = useState(savedBinding);
  const [boundKey, setBoundKey] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [ownerSecret, setOwnerSecret] = useState('');
  const [goalEditing, setGoalEditing] = useState(false);
  const goalDraft = useEditDraft({ goal: state?.goal ?? '' }, { goal: '项目目标' });
  const resetGoal = goalDraft.reset;
  const [showCredentials, setShowCredentials] = useState(false);
  const api = useRef(new ApiClient()).current;
  const embedded = api.embedded || Boolean(suppliedHost?.canCallTools?.());
  const token = useRef(initialToken);
  const base = useRef(apiBaseUrl);
  const allowSameOrigin = useRef(!apiBaseUrl);
  const adapter = useRef<HostAdapter | null>(null);
  const staged = useRef(new Set<string>());
  const mounted = useRef(true);
  const contextGeneration = useRef(0);
  const readProof = useRef(0);
  const verifiedState = useRef<ProjectState | null>(null);
  const conflictRevision = useRef<string | undefined>(undefined);
  const auditRevision = useRef(0);
  const historyVisible = useRef(showHistory); historyVisible.current = showHistory;
  const historyVersion = useRef<number | null>(null);
  const auditRequest = useRef<{ projectId: string; generation: number; revision: number; includeHistory: boolean; version?: number; refreshRequested: boolean; promise: Promise<void> } | null>(null);

  const invalidateConnection = useCallback(() => {
    contextGeneration.current++; readProof.current++; historyVersion.current = null;
    conflictRevision.current = undefined; verifiedState.current = null;
    setVerifiedConnection(false); setAuditFailures({ conflicts: false, history: false });
    setBusy(false);
    setConnectionRevision(previous => previous + 1);
  }, []);

  const adoptState = useCallback((next: ProjectState, source: 'server' | 'snapshot' = 'server') => {
    if (!mounted.current) return;
    if (projectRef.current && projectRef.current !== next.projectId) return;
    setState(previous => {
      if (previous?.projectId === next.projectId && source === 'snapshot' && verifiedState.current?.projectId === next.projectId && next.version <= verifiedState.current.version) return previous;
      return !previous || previous.projectId !== next.projectId || next.version >= previous.version ? next : previous;
    });
  }, []);
  const confirmState = useCallback((next: ProjectState) => {
    if (verifiedState.current?.projectId !== next.projectId || next.version >= verifiedState.current.version) verifiedState.current = next;
    adoptState(next); readProof.current++; setVerifiedConnection(true);
  }, [adoptState]);
  const loadAudit = useCallback(async (id: string, includeHistory = true, version = stateRef.current?.version) => {
    if (!api.authenticated || isDemo) return;
    const generation = contextGeneration.current;
    const pending = auditRequest.current;
    if (pending?.projectId === id && pending.generation === generation) {
      pending.includeHistory ||= includeHistory;
      if (version !== undefined) pending.version = Math.max(pending.version ?? version, version);
      if (pending.revision !== auditRevision.current) pending.refreshRequested = true;
      return pending.promise;
    }
    const current = () => mounted.current && contextGeneration.current === generation && projectRef.current === id;
    const request = { projectId: id, generation, revision: auditRevision.current, includeHistory, version, refreshRequested: false, promise: Promise.resolve() };
    request.promise = (async () => {
      do {
        request.refreshRequested = false;
        request.revision = auditRevision.current;
        const revision = request.revision, requestedVersion = request.version;
        const fresh = () => current() && auditRevision.current === revision;
        let conflictsFailed = false, historyFailed: boolean | undefined;
        try {
          const reviews = await api.conflicts(id, conflictRevision.current);
          if (fresh() && reviews) {
            conflictRevision.current = reviews.revision;
            setConflicts(reviews.conflicts);
          }
        }
        catch { conflictsFailed = true; }
        if (request.includeHistory && fresh()) {
          try {
            const revisions = await api.history(id);
            if (fresh()) { setHistory(revisions); historyVersion.current = requestedVersion ?? null; }
            historyFailed = false;
          } catch {
            historyFailed = true;
            // Keep failed history eligible for an automatic retry without dropping old rows.
            if (fresh()) historyVersion.current = null;
          }
        }
        if (fresh()) setAuditFailures(previous => ({
          conflicts: conflictsFailed,
          history: historyFailed ?? previous.history,
        }));
        // Writes invalidate replies captured before they were saved. Flush one
        // fresh audit after the current read; simultaneous writes share it.
      } while (current() && request.refreshRequested);
    })().finally(() => { if (auditRequest.current === request) auditRequest.current = null; });
    auditRequest.current = request;
    return request.promise;
  }, [api, isDemo]);
  const readMap = useCallback((id: string, retry: boolean) => {
    const known = verifiedState.current;
    return api.state(id, { retry, known: !retry && known === stateRef.current ? known ?? undefined : undefined });
  }, [api]);
  const afterRead = useCallback((next: ProjectState) => {
    if (next.projectId !== projectRef.current) return;
    confirmState(next);
    setNotice(previous => previous.includes('地图快照') || previous.includes('正在检查最新状态') ? '' : previous);
    void loadAudit(next.projectId, historyVisible.current || historyVersion.current !== next.version, next.version);
  }, [confirmState, loadAudit]);
  const connection = useConnection({ api, id: connected && !isDemo ? state?.projectId : undefined,
    generation: connectionRevision, read: readMap, success: afterRead, proof: readProof });
  const { clear: clearReadError, issue: readError } = connection;
  const acceptResult = useCallback(async (result: MutationResult) => {
    if (projectRef.current && result.state.projectId !== projectRef.current) return;
    confirmState(result.state); clearReadError();
    auditRevision.current++;
    if (result.conflict && result.conflict.status !== 'pending') {
      const reviewedId = result.conflict.id;
      setConflicts(previous => clearReviewedFamily(previous, reviewedId));
    }
    if (result.outcome === 'pending') setNotice(result.conflict?.message || '更新需要人工确认，当前地图保持不变。');
    else if (result.outcome === 'duplicate' && result.conflict?.status === 'rejected') setNotice('该提案已选择保留当前，未再次应用。');
    else setNotice(result.outcome === 'no_op' ? '已核对，没有需要修改的内容。' : result.outcome === 'duplicate' ? '此更新已保存，无需重复应用。' : '已保存，地图已更新。');
    void loadAudit(result.state.projectId, true, result.state.version);
  }, [confirmState, loadAudit, clearReadError]);

  useLayoutEffect(() => {
    mounted.current = true;
    api.configure(initialToken, apiBaseUrl);
    const host = suppliedHost || createHostAdapter();
    adapter.current = host;
    api.useHost(host);
    async function onContext(context: HostContext) {
      if (!context.state && context.pendingDelta && context.pendingDelta.projectId !== projectRef.current) return;
      let generation = contextGeneration.current;
      try {
        if (context.state && projectRef.current !== context.state.projectId) {
          if (projectRef.current) { allowSameOrigin.current = false; token.current = ''; base.current = ''; api.configure('', ''); }
          verifiedState.current = null;
          projectRef.current = context.state.projectId;
          invalidateConnection(); setConnected(false); setError('');
          generation = contextGeneration.current;
          setSelectedId(null); setConflicts([]); setHistory([]); setShowHistory(false); setShowAdd(false); setBoundKey(null);
          setIdeaSeed(null); resetGoal();
          setShowPrompt(false); setShowCredentials(false); setRollbackTarget(null); setGoalEditing(false); setOwnerSecret('');
          setNotice('已载入保存的地图快照，等待宿主提供当前项目的连接信息。');
        }
        if (context.state) {
          if (context.bindingKey) setBoundKey(context.bindingKey);
          adoptState(context.state, 'snapshot');
        }
        const nextToken = context.projectToken || token.current;
        const nextBase = context.apiBaseUrl || base.current;
        const connectionChanged = nextToken !== token.current || nextBase !== base.current;
        try { api.configure(nextToken, nextBase); }
        catch (failure) {
          api.configure('', ''); token.current = ''; base.current = ''; allowSameOrigin.current = false;
          invalidateConnection(); generation = contextGeneration.current; setConnected(false);
          setNotice('已载入保存的地图快照，等待宿主提供当前项目的连接信息。');
          throw failure;
        }
        token.current = nextToken; base.current = nextBase;
        if (connectionChanged) invalidateConnection();
        generation = contextGeneration.current;
        const ready = api.authenticated && Boolean(nextBase || host.canCallTools?.() || allowSameOrigin.current && window.parent === window && /^https?:$/.test(window.location.protocol));
        setConnected(ready);
        if (context.state) {
          if (!ready) setNotice('已载入保存的地图快照，等待宿主提供当前项目的连接信息。');
          else if (verifiedState.current?.projectId !== context.state.projectId || context.state.version > verifiedState.current.version) setNotice('已载入保存的地图快照，正在检查最新状态。');
        } else if (ready) {
          setNotice(previous => previous.includes('等待宿主') ? '已取得当前项目连接信息，正在检查最新状态。' : previous);
        }
        if (context.pendingDelta && ready && context.pendingDelta.projectId === projectRef.current) {
          const key = `${context.pendingDelta.projectId}:${context.pendingDelta.idempotencyKey}`;
          if (!staged.current.has(key)) {
            staged.current.add(key);
            try { const result = await api.apply(context.pendingDelta, false); if (contextGeneration.current === generation) await acceptResult(result); } catch (failure) { staged.current.delete(key); throw failure; }
          }
        }
      } catch (failure) { if (mounted.current && contextGeneration.current === generation) setError(failure instanceof Error ? failure.message : '无法同步项目地图。'); }
    }
    const stop = isDemo ? undefined : connectHost(host, context => { void onContext(context); }, setBridgeFailed);
    return () => { mounted.current = false; stop?.(); api.useHost(undefined); host.close(); };
  }, [acceptResult, adoptState, api, apiBaseUrl, initialToken, invalidateConnection, isDemo, suppliedHost, resetGoal]);

  async function run(action: (current: () => boolean, trackConnection: () => void) => Promise<void>) {
    if (busy) return false;
    const scope = { generation: contextGeneration.current, projectId: projectRef.current };
    const current = () => mounted.current && scope.generation === contextGeneration.current && scope.projectId === projectRef.current;
    const trackConnection = () => { scope.generation = contextGeneration.current; scope.projectId = projectRef.current; };
    setBusy(true); setError('');
    try { await action(current, trackConnection); return current(); } catch (failure) { if (current()) setError(failure instanceof Error ? failure.message : '操作失败，已保留上次状态。'); return false; } finally { if (current()) setBusy(false); }
  }
  async function bind(event: FormEvent) {
    event.preventDefault();
    if (embedded || api.embedded) return;
    await run(async (current, trackConnection) => {
      const result = await api.bind(bindingKey.trim(), name.trim(), goal.trim(), ownerSecret);
      if (!current()) return;
      token.current = result.projectToken;
      if (result.apiBaseUrl) base.current = result.apiBaseUrl;
      api.configure(token.current, base.current);
      if (projectRef.current !== result.state.projectId) { contextGeneration.current++; verifiedState.current = null; historyVersion.current = null; setAuditFailures({ conflicts: false, history: false }); }
      projectRef.current = result.state.projectId;
      trackConnection();
      setBoundKey(result.binding.bindingKey);
      setOwnerSecret(''); setConnected(true); confirmState(result.state);
      try { sessionStorage.setItem('task-map.binding', result.binding.bindingKey); } catch { /* Private browsing may disable session storage. */ }
      setNotice('项目已连接。请在连接设置中查看绑定 key，并保存到该 ChatGPT Project 的项目说明中。');
    });
  }
  async function restoreConnection(event: FormEvent) {
    event.preventDefault();
    if (!state || embedded || api.embedded) return;
    await run(async (current, trackConnection) => {
      const result = await api.restore(state.projectId, ownerSecret);
      if (!current()) return;
      api.configure(result.projectToken, result.apiBaseUrl);
      token.current = result.projectToken;
      base.current = result.apiBaseUrl;
      invalidateConnection();
      trackConnection();
      setOwnerSecret(''); setConnected(true); confirmState(result.state);
      setShowCredentials(false); setNotice('连接凭据已更新。');
      void loadAudit(state.projectId, true, result.state.version);
    });
  }
  async function manual(operations: Operation[]) {
    if (!state) return false;
    if (isDemo) { setNotice('当前为显式演示模式。连接真实项目后才能保存更改。'); return false; }
    if (!connected) { setError('请重新连接，获取有效的项目凭据后再保存。'); return false; }
    const timestamp = new Date().toISOString();
    const delta: Delta = { projectId: state.projectId, idempotencyKey: uuid(), expectedVersion: state.version, timestamp, source: 'manual', confidence: 1, evidence: [{ id: uuid(), kind: 'manual', label: '项目地图中的人工操作', timestamp }], operations };
    let saved = false;
    const completed = await run(async current => { const result = await api.apply(delta, true); if (!current()) return; saved = result.outcome !== 'pending' && result.conflict?.status !== 'rejected'; await acceptResult(result); });
    return saved && completed;
  }
  async function requestRefresh() {
    if (!state) return;
    await run(async current => {
      const sent = !isDemo && await adapter.current?.sendRefresh(refreshPrompt(state));
      if (!current()) return;
      if (sent) { setNotice('已发送概况核对请求；处理结果请看对话，已保存的变化会自动显示在此地图。'); }
      else { setShowPrompt(true); setNotice('复制下方请求到项目对话，让 ChatGPT 核对后更新地图。'); }
    });
  }
  async function reviewConflict(conflictId: string, decision: 'approve' | 'reject') {
    if (!state || !connected) return;
    await run(async current => { const result = await api.review(state.projectId, conflictId, decision, state.version); if (current()) await acceptResult(result); });
  }
  async function restoreVersion(target: number) {
    if (!state || !connected) return;
    await run(async current => { const result = await api.rollback(state.projectId, target, state.version); if (!current()) return; await acceptResult(result); setRollbackTarget(null); });
  }
  async function exportArtifact(format: 'md' | 'html') {
    if (!state || isDemo) return;
    await run(async current => {
      const content = await api.artifact(state.projectId, format);
      if (!current()) return;
      const url = URL.createObjectURL(new Blob([content], { type: format === 'md' ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `task-map.${format}`; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`已导出服务器保存的最新 ${format === 'md' ? 'Markdown' : 'HTML'}，实际版本记录在文件内容中。`);
    });
  }

  if (!state && embedded) return <main className="app-shell onboarding">
    <p className="eyebrow">PROJECT TASK MAP</p><h1>正在连接项目地图</h1>
    <p role="status" className="onboarding-intro">{bridgeFailed ? '宿主连接未建立，正在自动重试。' : '正在等待当前项目的数据。'}若长时间未加载，请在对话中重新打开地图。授权失效时请在应用设置中重新授权。</p>
    {error && <p role="alert" className="error-box">{error}</p>}
  </main>;
  if (!state) return <main className="app-shell onboarding"><div className="brand-icon" aria-hidden="true">⌘</div><p className="eyebrow">PROJECT TASK MAP</p><h1>让项目进展，一目了然</h1><p className="onboarding-intro">为一个 ChatGPT Project 保存一张持续更新的任务地图。目标、当前工作和下一步，都在这里。</p><form onSubmit={bind} className="connect-form">
    <div className="section-heading"><h2>连接项目</h2><span className="muted">首次使用 / 恢复已有地图</span></div>
    <label>项目名称<input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="例如：产品 V1 交付" /></label>
    <label>项目目标 <span className="muted">可选</span><textarea maxLength={2000} rows={2} value={goal} onChange={event => setGoal(event.target.value)} placeholder="这个项目最终要完成什么？" /></label>
    <label>绑定 key<input required value={bindingKey} onChange={event => setBindingKey(event.target.value)} maxLength={200} spellCheck={false} /></label><p className="field-hint">恢复时填入原来的 key。相同账号与 key 会打开同一张地图，项目改名不会创建新地图。</p>
    <label>部署者凭据<input type="password" required value={ownerSecret} onChange={event => setOwnerSecret(event.target.value)} autoComplete="off" placeholder="Owner secret，仅保存在本次页面内存" /></label>
    {error && <p role="alert" className="error-box">{error}</p>}<button className="button primary full-width" type="submit" disabled={busy}>{busy ? '正在连接…' : '连接项目地图'}<span aria-hidden="true">↗</span></button>
  </form><p className="onboarding-note">在 ChatGPT 中通过 MCP 工具打开时，项目及短期凭据会由宿主安全传入。</p></main>;

  const focus = state.nodes.find(node => node.id === state.activeNodeId);
  const selected = state.nodes.find(node => node.id === selectedId);
  const blocked = state.nodes.filter(node => node.status === 'blocked');
  const done = state.nodes.filter(node => node.status === 'done');
  const branches = state.nodes.filter(node => node.parentId === null);
  return <main className={compact ? "app-shell compact" : "app-shell"} aria-busy={busy}>
    {isDemo && <div className="demo-banner">演示数据 · 通过 ?demo=1 显式启用，不会写入真实项目</div>}
    <header className="app-header">
      <div className="brand"><span className="brand-icon small" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor" strokeWidth="1.7">
          <path d="M6 8v9a2 2 0 0 0 2 2h7M6 12h9" /><rect x="3" y="2" width="6" height="6" rx="1.7" />
          <rect x="15" y="9" width="6" height="6" rx="1.7" /><rect x="15" y="16" width="6" height="6" rx="1.7" />
        </svg>
      </span><div><p className="eyebrow">PROJECT TASK MAP</p><h1>项目任务框架</h1></div></div>
      <div className="header-actions">
        <button className="button" onClick={() => captureIdea()}>＋ 记想法</button>
        <button className="button refresh" onClick={requestRefresh} disabled={busy}><span aria-hidden="true">↻</span>刷新项目地图</button>
      </div>
    </header>
    <div className="project-context"><span>{state.name}</span><span className="version">v{state.version}</span>
      <span className={`connection ${readError ? 'stale' : !verifiedConnection ? 'waiting' : ''}`}><i />{readError ? '连接待恢复' : isDemo ? '演示' : connected ? verifiedConnection ? '已连接' : '正在检查连接' : '只读预览'}</span>
      {!isDemo && <button className="text-button" aria-expanded={showCredentials} onClick={() => { setOwnerSecret(''); setShowCredentials(!showCredentials); }}>连接设置</button>}
      <button className="density-switch" aria-label="紧凑模式" aria-pressed={compact} onClick={() => updateView({ compact: !compact })}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M2 3h12M2 8h12M2 13h12" />
        </svg>紧凑模式<span aria-hidden="true" />
      </button>
    </div>
    <QuickIdea key={state.projectId} busy={busy} onSave={manual} />
    <nav className="tabs" aria-label="项目地图视图">{tabs.map(item => <button key={item} aria-current={tab === item ? 'page' : undefined} onClick={() => setTab(item)}>{item}{item === 'Parking Lot' && state.parkingLot.length > 0 && <span className="count">{state.parkingLot.length}</span>}</button>)}</nav>
    {readError && !error && !selectedId && !showAdd && <div role="alert" className="error-box connection-alert">
      <div><strong>{readError.title}</strong> <span>{readError.message}</span>
        {connection.retryAt && !connection.offline && <small>下次重试 {timeOfDay(connection.retryAt)}</small>}
      </div>
      <button className="text-button" disabled={busy || !connected || connection.checking || connection.offline}
        onClick={connection.retry}>{connection.checking ? '正在重连…' : '重试连接'}</button>
    </div>}
    {auditError && !selectedId && !showAdd && <div role="status" className="notice">{auditError}<button className="text-button" onClick={() => { void loadAudit(state.projectId); }}>重试记录</button></div>}
    {error && !selectedId && !showAdd && <div role="alert" className="error-box">{error}<button className="text-button" onClick={() => setError('')}>关闭</button></div>}
    {showCredentials && <section className="prompt-panel">
      <div className="section-heading"><h2>连接诊断</h2><button type="button" className="text-button" onClick={() => { setShowCredentials(false); setOwnerSecret(''); }}>收起</button></div>
      <dl className="connection-report">
        <div><dt>连接方式</dt><dd>{!connected ? '等待连接信息' : { host: '宿主工具', fallback: '备用 HTTPS 读取', direct: '浏览器直连' }[api.route]}</dd></div>
        <div><dt>最近读取成功</dt><dd>{connection.lastSuccess ? timeOfDay(connection.lastSuccess) : '尚未读回'}</dd></div>
        <div><dt>地图</dt><dd>{readError?.title ?? (verifiedConnection ? '读取正常' : '尚未核实')}</dd></div>
        <div><dt>审批与版本</dt><dd>{auditLabel ? auditLabel + '待恢复' : !verifiedConnection || historyVersion.current === null ? '等待核实' : '读取正常'}</dd></div>
      </dl>
      {connected && !readError && <button className="button small-button" disabled={busy || connection.checking} onClick={connection.retry}>
        {connection.checking ? '检查中…' : '检查连接'}
      </button>}
      <p className="field-hint">项目 ID：{state.projectId}</p>
      {boundKey && <label>已绑定的 key<input readOnly value={boundKey} onFocus={event => event.target.select()} /><span className="field-hint">保存到当前 ChatGPT Project 的项目说明中，后续连接时使用同一 key。</span></label>}
      {embedded ? <p className="field-hint">请在对话中重新打开地图。授权失效时请在应用设置中重新授权。</p>
        : <form onSubmit={restoreConnection}>
          <label>新的部署者凭据<input type="password" required autoComplete="off" value={ownerSecret} onChange={event => setOwnerSecret(event.target.value)} /></label>
          <button className="button primary" disabled={busy}>更新连接凭据</button>
        </form>}
    </section>}
    {notice && !(readError && notice.includes('正在检查')) && !selectedId && !showAdd && <div role="status" className="notice">{notice}<button aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div>}
    {showPrompt && <section className="prompt-panel"><div className="section-heading"><h2>发送给 ChatGPT</h2><button className="text-button" onClick={() => setShowPrompt(false)}>收起</button></div><textarea aria-label="项目概况恢复请求" readOnly value={refreshPrompt(state)} rows={5} onFocus={event => event.target.select()} /><p className="field-hint">选中并复制此请求。发送请求本身不会修改地图，只有核对后提交的更新才会保存。</p></section>}
    {!isDemo && state.nodes.length === 0 && <section className="prompt-panel" aria-label="首次整理项目进度"><h2>{verifiedConnection ? '当前地图尚未保存任务' : '当前快照还没有任务'}</h2><p>{verifiedConnection ? '这不代表项目没有任务。可根据当前可见上下文同步；没有可核实的事实时，地图会保持为空。' : '这不代表项目没有任务。服务器最新状态尚未确认，请等待当前项目连接后读取。'}</p><button className="button" disabled={busy} onClick={requestRefresh}>整理当前可见进度</button></section>}
    <ReviewSection state={state} conflicts={conflicts} disabled={busy || isDemo || !connected} onReview={reviewConflict} />
    {(tab === '概览' || tab === '任务树') && <>
      <div className={tab === '任务树' ? 'summary-grid tree-summary' : 'summary-grid'}><section className="summary-card goal-card">
        <div className="card-label"><span>GOAL / 项目目标</span><button className="text-button" disabled={busy} onClick={() => { resetGoal(); setGoalEditing(!goalEditing); }}>{goalEditing ? '取消' : '编辑'}</button></div>
        {goalEditing ? <form onSubmit={async event => {
          event.preventDefault();
          if (busy || goalDraft.conflict) return;
          if (goalDraft.values.goal === state.goal || await manual([{ type: 'UPDATE_GOAL', goal: goalDraft.values.goal }])) setGoalEditing(false);
        }}>
          <textarea aria-label="编辑项目目标" value={goalDraft.values.goal} required disabled={busy} onChange={event => goalDraft.edit('goal', event.target.value)} />
          {goalDraft.conflict}
          <button className="button small-button" disabled={busy || Boolean(goalDraft.conflict)}>保存目标</button>
        </form> : <h2>{state.goal || '尚未设定目标'}</h2>}
        <div className="task-progress" role="progressbar" aria-label="已完成任务" aria-valuenow={done.length} aria-valuemin={0} aria-valuemax={Math.max(1, state.nodes.length)}>
          <span style={{ width: `${done.length * 100 / Math.max(1, state.nodes.length)}%` }} />
        </div>
        <p className="card-foot">{branches.length} 条主线 <span>·</span> {done.length} / {state.nodes.length} 个任务完成{state.manualOverrides.goal && <span>· 人工保护</span>}</p>
      </section>
      <section className="summary-card focus-card"><div className="card-label"><span><i className="focus-dot" />CURRENT FOCUS / 当前焦点</span>{focus && <Status status={focus.status} />}</div><h2>{focus?.title || '尚未选择当前任务'}</h2><p className="next-step"><span>下一步</span>{nextStepText(focus) || (focus ? '打开任务详情，补充一个明确的下一步。' : '在任务树选择任务，设为当前焦点。')}</p>{focus && <button className="text-button focus-link" onClick={() => setSelectedId(focus.id)}>查看任务详情 <span aria-hidden="true">↗</span></button>}</section></div>
      <section className="tree-panel"><div className="section-heading"><div><h2>任务地图 <span className="count">{state.nodes.length}</span></h2><p className="section-subtitle">顺着主线推进，保留每一个分支。</p></div><button className="button small-button" onClick={() => setShowAdd(true)}>＋ 添加任务</button></div><TaskBrowser key={state.projectId} view={view} update={updateView} state={state} onSelect={node => setSelectedId(node.id)} /><div className="tree-legend">{Object.entries(statusLabels).map(([value]) => <Status key={value} status={value as TaskStatus} />)}<span className="keyboard-hint">方向键浏览 · Enter 查看</span></div></section>
      {tab === '概览' && <div className="bottom-grid"><section className="small-panel"><div className="section-heading"><h2>最近决策</h2><button className="text-button" onClick={() => setTab('决策日志')}>查看全部 ↗</button></div>{state.decisions.slice(-3).reverse().map(decision => <article className="decision-mini" key={decision.id}><span className="timeline-dot" /><div><h3>{decision.title}</h3><p>{decision.rationale}</p><time>{timeLabel(decision.createdAt)}</time></div></article>)}{state.decisions.length === 0 && <p className="empty-copy">做出重要选择后，决策与原因会保存在这里。</p>}</section><section className="small-panel"><div className="section-heading"><h2>{blocked.length ? '需要关注' : 'Parking Lot'} <span className="count">{blocked.length || state.parkingLot.length}</span></h2><button className="text-button" onClick={() => setTab('Parking Lot')}>查看暂存 ↗</button></div>{(blocked.length ? blocked : state.nodes.filter(node => node.status === 'parking')).slice(0, 3).map(node => <button key={node.id} className="attention-item" onClick={() => setSelectedId(node.id)}><span>{node.title}</span><Status status={node.status} /></button>)}{blocked.length === 0 && state.parkingLot.length === 0 && <p className="empty-copy">当前没有阻塞或暂存事项，可以专注向前。</p>}</section></div>}
    </>}
    {tab === '决策日志' && <section className="tree-panel"><div className="section-heading"><div><h2>决策日志</h2><p className="section-subtitle">保留为什么这样做，让下一次讨论有据可依。</p></div><span className="count">{state.decisions.length}</span></div>{state.decisions.slice().reverse().map(decision => <article className="decision-full" key={decision.id}><time>{timeLabel(decision.createdAt)}</time><h3>{decision.title}</h3><p>{decision.rationale || '未补充决策原因'}</p><div className="source-list">{decision.sourceRefs.map(source => <span key={source.id} title={source.excerpt}>{source.label}</span>)}</div></article>)}{state.decisions.length === 0 && <div className="empty-state"><h3>还没有记录决策</h3><p>ChatGPT 识别到已确定的选择后，会带着依据记录在这里。</p></div>}</section>}
    {tab === 'Parking Lot' && <ParkingLot newest={view.newest} setNewest={newest => updateView({ newest })} capture={!!ideaSeed} key={`${state.projectId}:${ideaSeed?.key ?? ''}`} state={state} busy={busy} initialRelated={ideaSeed?.ids} onSave={manual} onSelect={setSelectedId} />}
    <footer className="app-footer"><div><span>增量同步 {timeLabel(state.lastIncrementalUpdate)}</span><span>完整核对 {timeLabel(state.lastFullReconcile)}</span></div><div><button className="text-button" onClick={() => { setShowHistory(!showHistory); if (!showHistory) void loadAudit(state.projectId); }}>版本记录</button><details className="export-menu"><summary>导出 ↗</summary><div><button disabled={busy || isDemo || !connected} onClick={() => exportArtifact('md')}>Markdown</button><button disabled={busy || isDemo || !connected} onClick={() => exportArtifact('html')}>HTML</button></div></details></div></footer>
    {showHistory && <section className="small-panel history-panel"><div className="section-heading"><h2>版本记录</h2><button className="text-button" onClick={() => setShowHistory(false)}>收起</button></div><p className="field-hint">恢复会生成新版本，保留完整历史，并保护恢复的内容。</p>{history.length === 0 && <p className="empty-copy">暂无可读取的版本记录。</p>}{history.slice().reverse().map(entry => <div className="history-row" key={entry.version}><div><strong>v{entry.version}</strong><span>{entry.reason}</span><time>{timeLabel(entry.createdAt)}</time></div>{entry.version < state.version && <button className="text-button" disabled={busy || isDemo} onClick={() => setRollbackTarget(entry.version)}>恢复此版本</button>}{entry.version === state.version && <span className="muted">当前</span>}</div>)}{rollbackTarget !== null && <div className="rollback-confirm" role="group" aria-label="确认恢复版本"><p>将版本 {rollbackTarget} 的内容恢复为新版本；此后人工保护将生效。</p><button className="button" onClick={() => setRollbackTarget(null)}>取消</button><button className="button primary" disabled={busy} onClick={() => restoreVersion(rollbackTarget)}>确认恢复</button></div>}</section>}
    {selected && <NodeDetails key={selected.id} onCapture={() => captureIdea([selected.id])} onSelect={setSelectedId} node={selected} state={state} busy={busy} feedback={error || notice} feedbackIsError={Boolean(error)} onClose={() => setSelectedId(null)} onSave={manual} />}
    {showAdd && <AddNode state={state} busy={busy} feedback={error || notice} feedbackIsError={Boolean(error)} onClose={() => setShowAdd(false)} onSave={manual} />}
  </main>;
}

function NodeDetails({ onCapture, onSelect, node, state, busy, feedback, feedbackIsError, onClose, onSave }: { onCapture: () => void; onSelect: (id: string) => void; node: TaskNode; state: ProjectState; busy: boolean; feedback: string; feedbackIsError: boolean; onClose: () => void; onSave: (operations: Operation[]) => Promise<boolean> }) {
  const { values, changes, edit, conflict, reset } = useEditDraft({
    title: node.title, summary: node.summary, nextStep: nextStepText(node), status: node.status, parentId: node.parentId || '',
  }, { title: '任务名称', summary: '说明', nextStep: '下一步', status: '状态', parentId: '所属分支' }, {
    status: statusLabels[node.status], parentId: state.nodes.find(item => item.id === node.parentId)?.title ?? '主线任务',
  });
  const { title, summary, nextStep, status, parentId } = values;
  const [dependency, setDependency] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { const previous = document.activeElement as HTMLElement | null; panel.current?.focus(); return () => previous?.focus(); }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const operations: Operation[] = [];
    const fields = {
      ...(changes.title !== undefined && { title }),
      ...(changes.summary !== undefined && { summary }),
      ...(changes.nextStep !== undefined && { metadata: { nextStep } }),
    };
    if (Object.keys(fields).length) operations.push({ type: 'UPDATE_NODE', nodeId: node.id, changes: fields });
    if (changes.parentId !== undefined) operations.push({ type: 'MOVE_NODE', nodeId: node.id, parentId: parentId || null });
    if (changes.status !== undefined) {
      if (status === 'active') operations.push({ type: 'START_NODE', nodeId: node.id });
      if (status === 'done') operations.push({ type: 'COMPLETE_NODE', nodeId: node.id });
      if (status === 'blocked') operations.push({ type: 'BLOCK_NODE', nodeId: node.id, reason: summary.slice(0, 300) || '人工标记受阻' });
      if (status === 'parking') operations.push({ type: 'PARK_NODE', nodeId: node.id, reason: summary.slice(0, 300) || '人工暂存' });
      if (status === 'dropped') operations.push({ type: 'DROP_NODE', nodeId: node.id, reason: summary || '人工放弃' });
      if (status === 'todo') operations.push({ type: 'UNBLOCK_NODE', nodeId: node.id });
    }
    if (operations.length && await onSave(operations)) reset();
  }
  return <div className="dialog-backdrop" onClick={onClose}><div className="detail-dialog" ref={panel} role="dialog" aria-modal="true" aria-labelledby="detail-title" tabIndex={-1} onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === 'Escape') onClose(); if (event.key === 'Tab') { const items = panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input,textarea,select,[tabindex="0"]'); if (items?.length) { const first = items[0], last = items[items.length - 1]; if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } } } }}><div className="section-heading"><h2 id="detail-title">任务详情</h2><button className="icon-button" aria-label="关闭任务详情" onClick={onClose}>×</button></div>{feedback && <p role={feedbackIsError ? 'alert' : 'status'} className={feedbackIsError ? 'error-box' : 'notice'}>{feedback}</p>}
    <form onSubmit={save}>
      <label>任务名称<input required maxLength={200} disabled={busy} value={title} onChange={event => edit('title', event.target.value)} /></label>
      <label>说明 / 阻塞或暂存原因<textarea rows={3} disabled={busy} value={summary} onChange={event => edit('summary', event.target.value)} /></label>
      <label>下一步<input disabled={busy} value={nextStep} onChange={event => edit('nextStep', event.target.value)} placeholder="一个可以直接执行的动作" /></label>
      <div className="form-columns">
        <label>状态<select disabled={busy} value={status} onChange={event => edit('status', event.target.value as TaskStatus)}>
          {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value} disabled={((node.status === 'done' || node.status === 'dropped') && ![node.status, 'todo', 'active'].includes(value))}>{label}</option>)}
        </select></label>
        <label>所属分支<select disabled={busy} value={parentId} onChange={event => edit('parentId', event.target.value)}>
          <option value="">主线任务</option>{state.nodes.filter(item => item.id !== node.id).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
      </div>
      <p className="field-hint">人工修改会保护此任务，AI 后续冲突更新需要你确认。</p>
      {conflict}
      <button className="button primary full-width" disabled={busy || Boolean(conflict)}>保存人工更改</button>
    </form>
    <section className="detail-section"><h3>当前焦点</h3><p className="field-hint">切换焦点不会改变其他进行中任务的状态。</p><button className="button" disabled={busy || node.status === 'blocked' || node.status === 'done' || node.status === 'dropped'} onClick={() => onSave([{ type: 'SET_ACTIVE_NODE', nodeId: state.activeNodeId === node.id ? null : node.id }])}>{state.activeNodeId === node.id ? '取消当前焦点' : '设为当前焦点'}</button></section><section className="detail-section"><h3>关联想法</h3><button className="button" onClick={onCapture}>为此任务记想法</button>{state.nodes.filter(idea => idea.status === 'parking' && relatedIds(idea).includes(node.id)).map(idea => <button className="text-button idea-backlink" key={idea.id} onClick={() => onSelect(idea.id)}>{idea.title} ↗</button>)}</section><section className="detail-section"><h3>依赖任务</h3>{node.dependencies.length === 0 && <p className="empty-copy">没有前置依赖。</p>}{node.dependencies.map(id => { const prerequisite = state.nodes.find(item => item.id === id); return <div className="dependency-item" key={id}><span>{prerequisite?.title || id}</span>{prerequisite && <Status status={prerequisite.status} />}<button className="text-button" disabled={busy} onClick={() => onSave([{ type: 'REMOVE_DEPENDENCY', nodeId: node.id, dependencyId: id }])}>移除</button></div>; })}<div className="dependency-add"><select aria-label="选择前置依赖" value={dependency} onChange={event => setDependency(event.target.value)}><option value="">选择前置任务</option>{state.nodes.filter(item => item.id !== node.id && !node.dependencies.includes(item.id)).map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select><button className="button" disabled={!dependency || busy} onClick={async () => { if (await onSave([{ type: 'ADD_DEPENDENCY', nodeId: node.id, dependencyId: dependency }])) setDependency(''); }}>添加</button></div></section><section className="detail-section"><h3>来源与依据</h3>{node.sourceRefs.length === 0 && <p className="empty-copy">没有记录来源。</p>}{node.sourceRefs.map(source => <article className="source-item" key={source.id}><strong>{source.label}</strong><time>{timeLabel(source.timestamp)}</time>{source.excerpt && <p>{source.excerpt}</p>}</article>)}</section><p className="field-hint">最后更新 {timeLabel(node.updatedAt)}{node.manualOverride ? ' · 人工保护已开启' : ''}</p>{node.manualOverride && <button className="text-button" disabled={busy} onClick={() => onSave([{ type: 'UPDATE_NODE', nodeId: node.id, changes: { manualOverride: false } }])}>允许 AI 更新此任务（解除人工保护）</button>}</div></div>;
}

function AddNode({ state, busy, feedback, feedbackIsError, onClose, onSave }: { state: ProjectState; busy: boolean; feedback: string; feedbackIsError: boolean; onClose: () => void; onSave: (operations: Operation[]) => Promise<boolean> }) {
  const [title, setTitle] = useState(''); const [parentId, setParentId] = useState('');
  return <div className="dialog-backdrop"><form className="detail-dialog compact-dialog" role="dialog" aria-modal="true" aria-labelledby="add-title" onKeyDown={event => { if (event.key === 'Escape') onClose(); }} onSubmit={async event => { event.preventDefault(); if (await onSave([{ type: 'ADD_NODE', node: { id: uuid(), title: title.trim(), parentId: parentId || null, status: 'todo' } }])) onClose(); }}><div className="section-heading"><h2 id="add-title">添加任务</h2><button type="button" className="icon-button" aria-label="关闭添加任务" onClick={onClose}>×</button></div>{feedback && <p role={feedbackIsError ? 'alert' : 'status'} className={feedbackIsError ? 'error-box' : 'notice'}>{feedback}</p>}<label>任务名称<input autoFocus required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} placeholder="清晰描述一项要完成的工作" /></label><label>所属分支<select value={parentId} onChange={event => setParentId(event.target.value)}><option value="">新建主线</option>{state.nodes.map(node => <option key={node.id} value={node.id}>{node.title}</option>)}</select></label><button className="button primary full-width" disabled={busy || !title.trim()}>添加到地图</button></form></div>;
}

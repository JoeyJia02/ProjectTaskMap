import { useCallback, useEffect, useRef, useState } from 'react';
import { HttpFailure, type ApiClient } from './api';
import type { HostAdapter, HostContext, ProjectState } from './types';

export type Issue = { title: string; message: string };
export function diagnose(failure: unknown, embedded: boolean): Issue {
  const message = failure instanceof Error ? failure.message : '';
  const status = failure instanceof HttpFailure ? failure.status : undefined;
  if (navigator.onLine === false) return { title: '网络离线', message: '已保留地图，联网后自动重试。' };
  if (status === 401 || /unauthorized|invalid_grant|authentication expired|invalid.token|授权|凭据已失效|\b401\b/i.test(message))
    return { title: '授权失效', message: embedded ? '请重新打开地图。仍无法读取时，请在应用设置中重新授权。' : '请在连接设置中更新当前项目的凭据。' };
  if (status === 403 || /scope mismatch|\b403\b|forbidden/i.test(message))
    return { title: '访问受限', message: '请核对当前项目的绑定与访问权限。' };
  if (status === 404 || /project not found/i.test(message)) return { title: '找不到地图', message: '请核对当前项目的绑定。' };
  if (status === 429) return { title: '请求过于频繁', message: '将稍后重试，请保留当前页面。' };
  if (status && status >= 500) return { title: '地图服务异常', message: '服务暂时无法响应，已保留上次快照。' };
  if (status === 408) return { title: '服务响应超时', message: '已保留上次快照，将自动重试。' };
  if (/timeout|timed out|超时/i.test(message)) return {
    title: embedded ? '宿主读取超时' : '服务响应超时', message: '已保留上次快照，将自动重试。',
  };
  if (status === 0 || /failed to fetch|network error|networkerror/i.test(message))
    return { title: '地图服务无法访问', message: '请确认服务所在的 PC 已联网并保持唤醒。' };
  if (/未返回|unexpected token|json/i.test(message)) return { title: '返回内容异常', message: '已保留上次快照，请重新读取。' };
  return { title: embedded ? '宿主调用失败' : '读取失败',
    message: /^[\u4e00-\u9fff，。、；\s]{1,60}$/.test(message) ? message : '暂时读不到最新地图，已保留上次快照。' };
}

// Retry a failed initialization only. An established bridge owns its session,
// even if the tool result is delivered later or a read times out.
export function connectHost(host: HostAdapter, deliver: (context: HostContext) => void, failed: (value: boolean) => void) {
  let active = true, starting = false, connected = false, attempts = 0;
  let timer: number | undefined;
  const start = async () => {
    if (!active || starting || connected || !navigator.onLine || document.visibilityState === 'hidden') return;
    starting = true; window.clearTimeout(timer);
    try {
      await host.connect(context => { if (active) deliver(context); });
      connected = true;
      if (active) failed(false);
    } catch {
      if (active) {
        failed(true);
        timer = window.setTimeout(start, Math.min(5000 * 2 ** attempts++, 60000));
      }
    } finally { starting = false; }
  };
  void start();
  window.addEventListener('online', start);
  document.addEventListener('visibilitychange', start);
  return () => {
    active = false; window.clearTimeout(timer);
    window.removeEventListener('online', start);
    document.removeEventListener('visibilitychange', start);
  };
}

type Options = {
  api: ApiClient; id?: string; generation: number;
  read: (id: string, retry: boolean) => Promise<ProjectState>;
  success: (state: ProjectState) => void;
  proof: React.RefObject<number>;
};
export function useConnection({ api, id, generation, read, success, proof }: Options) {
  const [issue, setIssue] = useState<Issue | null>(null);
  const [retryAt, setRetryAt] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const [lastSuccess, setLastSuccess] = useState<number | null>(null);
  const [offline, setOffline] = useState(!navigator.onLine);
  const retry = useRef<() => void>(() => {});
  const clear = useCallback(() => setIssue(null), []);
  useEffect(() => {
    setIssue(null); setLastSuccess(null); setRetryAt(null); setChecking(false);
    if (!id) return;
    let disposed = false, inFlight = false, failures = 0;
    let timer: number | undefined;
    const stopTimer = () => { window.clearTimeout(timer); setRetryAt(null); };
    const schedule = () => {
      if (document.visibilityState === 'hidden' || navigator.onLine === false) return;
      const delay = failures ? Math.min(15000 * 2 ** (failures - 1), 120000) : 30000;
      if (failures) setRetryAt(Date.now() + delay);
      timer = window.setTimeout(() => void reload(), delay);
    };
    const reload = async (explicit = false) => {
      if (disposed || inFlight || navigator.onLine === false) return;
      stopTimer(); inFlight = true;
      if (explicit || failures) setChecking(true);
      const before = proof.current;
      try {
        const next = await read(id, explicit);
        if (disposed) return;
        failures = 0; setIssue(null); setLastSuccess(Date.now());
        success(next);
      } catch (failure) {
        if (!disposed && proof.current === before) {
          failures = explicit ? 1 : failures + 1;
          setIssue(diagnose(failure, api.embedded));
        }
      } finally {
        inFlight = false;
        if (!disposed) { setChecking(false); schedule(); }
      }
    };
    retry.current = () => { void reload(true); };
    const resume = () => {
      setOffline(!navigator.onLine);
      if (document.visibilityState === 'hidden' || !navigator.onLine) stopTimer();
      else void reload();
    };
    const focus = () => { if (failures) resume(); };
    resume();
    window.addEventListener('online', resume);
    window.addEventListener('offline', resume);
    window.addEventListener('focus', focus);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      disposed = true; window.clearTimeout(timer); retry.current = () => {};
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', resume);
      window.removeEventListener('focus', focus);
      window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [api, id, generation, proof, read, success]);
  return { issue: offline && id ? diagnose(null, api.embedded) : issue, checking, offline, retryAt, lastSuccess,
    retry: () => retry.current(), clear };
}

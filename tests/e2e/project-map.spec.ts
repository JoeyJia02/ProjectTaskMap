import { test, expect } from '@playwright/test';

test('bind, persist a real tree, edit manually, export, and restore the same binding', async ({ page, request }) => {
  const key = `browser-${Date.now()}`;
  await page.goto('/');
  await page.getByLabel('项目名称', { exact: true }).fill('原生项目地图验收');
  await page.getByLabel('项目目标', { exact: false }).fill('在十秒内看清项目目标、焦点和下一步');
  await page.getByLabel('绑定 key', { exact: true }).fill(key);
  await page.getByLabel('部署者凭据').fill('e2e-only-owner-secret-never-use-in-production');
  await page.getByRole('button', { name: '连接项目地图' }).click();
  await expect(page.getByRole('heading', { name: '项目任务框架' })).toBeVisible();
  await page.getByRole('button', { name: '添加任务' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('任务名称').fill('打通 ChatGPT 集成');
  await dialog.getByRole('button', { name: '添加到地图' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('打通 ChatGPT 集成');
  await page.getByRole('button', { name: '刷新项目地图' }).click();
  await expect(page.getByLabel('项目概况恢复请求')).toHaveValue(/reconcile_project/);
  const rebound = await request.post('/api/bind', { headers: { Authorization: 'Bearer e2e-only-owner-secret-never-use-in-production' }, data: { bindingKey: key, name: '原生项目地图验收' } });
  const { state, projectToken } = await rebound.json();
  expect(state.nodes).toHaveLength(1);
  expect(state.nodes[0].manualOverride).toBe(true);
  const exported = await request.get(`/api/projects/${state.projectId}/artifact.md`, { headers: { Authorization: `Bearer ${projectToken}` } });
  expect(await exported.text()).toContain('打通 ChatGPT 集成');
  await page.getByRole('button', { name: '连接设置' }).click();
  await page.getByLabel('新的部署者凭据').fill('e2e-only-owner-secret-never-use-in-production');
  await page.getByRole('button', { name: '更新连接凭据' }).click();
  await expect(page.getByText('连接凭据已更新。')).toBeVisible();
  await expect(page.getByText(`v${state.version}`, { exact: true })).toBeVisible();
  await page.reload();
  await page.getByLabel('项目名称', { exact: true }).fill('原生项目地图验收');
  await page.getByLabel('绑定 key', { exact: true }).fill(key);
  await page.getByLabel('部署者凭据').fill('e2e-only-owner-secret-never-use-in-production');
  await page.getByRole('button', { name: '连接项目地图' }).click();
  await expect(page.getByRole('tree')).toContainText('打通 ChatGPT 集成');
});

test('editing a task preserves the newly selected focus and a second session’s completion', async ({ page, request }) => {
  const key = `concurrent-${Date.now()}`;
  const name = '多窗口编辑';
  const owner = 'e2e-only-owner-secret-never-use-in-production';
  const bound = await (await request.post('/api/bind', {
    headers: { Authorization: `Bearer ${owner}` }, data: { bindingKey: key, name },
  })).json();
  const projectId = bound.state.projectId;
  const path = `/api/projects/${projectId}`;
  const headers = { Authorization: `Bearer ${bound.projectToken}` };
  const read = async () => (await (await request.get(path, { headers })).json()).state;
  const edit = async (expectedVersion: number, operations: unknown[]) => {
    const result = await request.post(`${path}/manual`, { headers, data: {
      projectId, expectedVersion, operations, timestamp: new Date().toISOString(),
      source: 'manual', evidence: [], idempotencyKey: `other-window-${expectedVersion}`, confidence: 1,
    } });
    expect((await result.json()).outcome).toBe('applied');
  };
  await edit(0, [{ type: 'ADD_NODE', node: { id: 'item', title: '草稿' } }]);
  await page.goto('/');
  await page.getByLabel('项目名称').fill(name);
  await page.getByLabel('绑定 key').fill(key);
  await page.getByLabel('部署者凭据').fill(owner);
  await page.getByRole('button', { name: '连接项目地图' }).click();
  await page.getByRole('treeitem', { name: /草稿/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '设为当前焦点' }).click();
  await expect(dialog.getByRole('combobox', { name: '状态', exact: true })).toHaveValue('active');
  await dialog.getByLabel(/说明 \/ 阻塞/).fill('刚开始');
  await dialog.getByRole('button', { name: '保存人工更改' }).click();
  await expect(page.getByText('v3', { exact: true })).toBeVisible();
  expect(await read()).toMatchObject({ activeNodeId: 'item', nodes: [{ status: 'active', summary: '刚开始' }] });

  await dialog.getByLabel('任务名称').fill('更新标题');
  await edit(3, [{ type: 'UPDATE_NODE', nodeId: 'item', changes: { summary: '另一窗口完成' } },
    { type: 'COMPLETE_NODE', nodeId: 'item' }]);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('v4', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '保存人工更改' }).click();
  await expect(page.getByText('v5', { exact: true })).toBeVisible();
  expect(await read()).toMatchObject({ activeNodeId: null, nodes: [{ title: '更新标题', status: 'done', summary: '另一窗口完成' }] });
});

test('visual acceptance: goal, focus, tree, decisions and parking remain legible at desktop and narrow widths', async ({ page }) => {
  await page.goto('/?demo=1');
  await expect(page.getByRole('tree')).toBeVisible();
  await expect(page.getByText('CURRENT FOCUS / 当前焦点')).toBeVisible();
  await expect(page.getByText('GOAL / 项目目标')).toBeVisible();
  await page.screenshot({ path: 'test-results/task-map-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('tree')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/task-map-mobile.png', fullPage: true });
});

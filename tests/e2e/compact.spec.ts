import { test, expect } from '@playwright/test';

test('compact mode fits the side panel and restores the task tree and scroll after reopening', async ({ page }) => {
  await page.setViewportSize({ width: 440, height: 410 });
  await page.goto('/?demo=1');
  const tree = page.getByRole('tree');
  const normal = await tree.evaluate(element => element.getBoundingClientRect().height);
  await page.getByRole('button', { name: '紧凑模式' }).click();
  await expect(page.getByRole('button', { name: '紧凑模式' })).toHaveAttribute('aria-pressed', 'true');
  expect(await tree.evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(normal * 0.85);
  await page.getByRole('button', { name: '任务树', exact: true }).click();
  await page.getByRole('combobox', { name: '筛选任务' }).selectOption('all');
  await page.getByRole('button', { name: '折叠 产品定义与架构' }).click();
  await expect(page.getByRole('treeitem', { name: /需求与范围确认/ })).toHaveCount(0);
  await page.evaluate(() => window.scrollTo(0, 110));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(110);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('taskmap.view.v1.demo-project') || '{}').scroll?.['任务树'])).toBe(110);
  await page.goto('about:blank');
  await page.goto('/?demo=1');
  await expect(tree).toBeVisible();
  await expect(page.getByRole('button', { name: '任务树', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: '展开 产品定义与架构' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(110);
  for (const width of [320, 390, 760]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '.tmp/compact-tree.png', fullPage: true });
});

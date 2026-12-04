import { test, expect } from '@playwright/test';

const liveUrl = process.env.CRETLI_CLAUDE_LIVE_URL;
test.skip(!liveUrl, 'Requires the controlled real SDK run and its isolated persisted API server.');
test('real Claude children survive API/UI reload and network reconnect; Agent opens the persisted transcript', async ({ page, context }) => {
  const requests = [];
  page.on('request', (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  const response = await page.request.get(`${liveUrl}/artifact`);
  const artifact = await response.json();
  expect(artifact.agents.length).toBeGreaterThanOrEqual(2);
  expect(artifact.agents.some((agent) => agent.invocationCount >= 2)).toBeTruthy();
  await page.goto(liveUrl);
  await page.waitForFunction(() => window.__ready);
  await expect(page.locator('.sdk-rich-native-subagent-link')).toHaveCount(1);
  await page.getByRole('button', { name: 'Agent: completed', exact: true }).click();
  await page.locator('.sdk-rich-native-subagent-link:visible').click();
  await expect(page.locator('.native-subagent-viewer')).toBeVisible();
  const before = await page.locator('.native-subagent-viewer').innerText();
  expect(before).toMatch(/NATIVE/);
  await page.reload();
  await expect(page.locator('.native-subagent-viewer')).toBeVisible();
  await expect.poll(() => page.locator('.native-subagent-viewer').innerText()).toBe(before);
  await context.setOffline(true);
  await page.evaluate(() => window.__pollNative());
  await context.setOffline(false);
  await page.evaluate(() => window.__pollNative());
  await expect.poll(() => page.locator('.native-subagent-viewer').innerText()).toBe(before);
  expect(requests.filter((request) => !request.startsWith('GET '))).toEqual([]);
});

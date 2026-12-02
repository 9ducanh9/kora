import { test, expect } from '@playwright/test';

for (const width of [1440, 390]) {
  test(`one click opens an editable sample at ${width}px without AI or eager ELK`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const scripts: Promise<string>[] = [];
    const providerRequests: string[] = [];
    const errors: string[] = [];
    const workers: string[] = [];
    page.on('response', response => {
      if (response.request().resourceType() === 'script') scripts.push(response.text());
    });
    page.on('request', request => {
      if (request.url().includes('/api/parse-architecture')) providerRequests.push(request.url());
    });
    page.on('pageerror', error => errors.push(error.message));
    page.on('worker', worker => workers.push(worker.url()));

    await page.goto('/');
    const openSample = page.getByRole('button', { name: 'Open sample diagram', exact: true });
    await expect(openSample).toBeInViewport();
    await page.waitForLoadState('networkidle');
    expect((await Promise.all(scripts)).join('\n')).not.toContain('org.eclipse.elk');
    expect(workers).toHaveLength(0);
    await expect(page.getByRole('button', { name: 'Enterprise ServiceGremlin', exact: true })).toBeDisabled();
    await openSample.click();
    await expect(page.locator('.react-flow__node-aws-service')).toHaveCount(6);
    await expect(openSample).toHaveCount(0);
    expect(workers.length).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => {
      const raw = localStorage.getItem('kora:diagram:v1');
      return raw ? JSON.parse(raw).metadata.source?.kind : undefined;
    })).toBe('fixture');

    await page.getByRole('button', { name: 'Auto Layout', exact: true }).click();
    await expect(page.getByText(/Layout complete|The diagram is already laid out/)).toBeVisible({ timeout: 15000 });
    await page.reload();
    await expect(page.locator('.react-flow__node-aws-service')).toHaveCount(6);
    expect(providerRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

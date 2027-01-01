import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const layouts = [
    { name: 'phone', width: 390, height: 844, nav: 'fixed', panel: 'none' },
    { name: 'tablet', width: 820, height: 1180, nav: 'sticky', panel: 'none' },
    { name: 'monitor', width: 1440, height: 960, nav: 'sticky', panel: 'flex' }
];

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('keep-screen-awake', 'off'));
});

for (const layout of layouts) {
    test(`${layout.name}: layout fits viewport and key navigation is available`, async ({ page }) => {
        await page.setViewportSize({ width: layout.width, height: layout.height });
        await page.goto('/');

        await expect(page.getByRole('heading', { name: 'Minimal Events' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Поиск' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Моя музыка' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Мероприятия' })).toBeVisible();

        await page.keyboard.press('Tab');
        await expect(page.locator(':focus')).toHaveAttribute('href', '#player-container');

        const layoutState = await page.evaluate(() => ({
            navPosition: getComputedStyle(document.querySelector('.bottom-nav')).position,
            panelDisplay: getComputedStyle(document.querySelector('#desktop-panel')).display,
            viewportWidth: document.documentElement.clientWidth,
            pageWidth: document.documentElement.scrollWidth
        }));

        expect(layoutState.navPosition).toBe(layout.nav);
        expect(layoutState.panelDisplay).toBe(layout.panel);
        expect(layoutState.pageWidth).toBeLessThanOrEqual(layoutState.viewportWidth);
    });

    test(`${layout.name}: no WCAG 2.2 A/AA axe violations on initial screen`, async ({ page }) => {
        await page.setViewportSize({ width: layout.width, height: layout.height });
        await page.goto('/');

        const results = await new AxeBuilder({ page })
            .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
            .analyze();

        expect(results.violations).toEqual([]);
    });
}

test('offline: cached app shell opens after network is disconnected', async ({ page, context }) => {
    await page.goto('/');

    const workerReady = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return false;
        try {
            await navigator.serviceWorker.ready;
            return true;
        } catch {
            return false;
        }
    });
    expect(workerReady, 'service worker should install on the secure localhost test origin').toBe(true);

    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    await context.setOffline(true);
    await page.reload();

    await expect(page).toHaveTitle('Minimal Events');
    await expect(page.getByRole('heading', { name: 'Minimal Events' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Мероприятия' })).toBeVisible();
});

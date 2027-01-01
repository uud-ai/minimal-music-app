import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import {
    cacheOfflineAudio,
    installFirebaseStub,
    mockYoutubeSearch,
    mockYoutubePlayer,
    readEventDatabase,
    seedEventDatabase,
    seedOfflineEventCache
} from './firebase-stub.js';

const layouts = [
    { name: 'phone', width: 390, height: 844, nav: 'fixed', panel: 'none' },
    { name: 'tablet', width: 820, height: 1180, nav: 'sticky', panel: 'none' },
    { name: 'monitor', width: 1440, height: 960, nav: 'sticky', panel: 'flex' }
];

async function expectAxeClean(page) {
    const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
    expect(results.violations.map(({ id, nodes }) => ({
        id,
        targets: nodes.map((node) => ({
            target: node.target.join(', '),
            summary: node.failureSummary
        }))
    }))).toEqual([]);
}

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
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.activeElement).outlineWidth))
            .toBe('2px');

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

    for (const colorScheme of ['light', 'dark']) {
        test(`${layout.name}/${colorScheme}: no WCAG 2.2 A/AA axe violations on initial screen`, async ({ page }) => {
            await page.setViewportSize({ width: layout.width, height: layout.height });
            await page.emulateMedia({ colorScheme });
            await page.goto('/');

            await expectAxeClean(page);
        });
    }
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

test('offline event: shows local readiness and syncs edits after reconnect', async ({ page, context }) => {
    const firebase = await installFirebaseStub(context, { enabled: false });
    await seedEventDatabase(page);
    await seedOfflineEventCache(page);
    await page.goto('/');

    await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await cacheOfflineAudio(page);

    await context.setOffline(true);
    await expect(page.locator('#connection-status')).toContainText('Нет интернета');
    await page.getByRole('button', { name: 'Мероприятия' }).click();
    const eventCard = page.locator('.event-card').filter({ hasText: 'E2E мероприятие' });
    await expect(eventCard).toBeVisible();
    await eventCard.click();

    await expect(page.locator('.offline-note')).toContainText('изменения не сохранятся');
    await expectAxeClean(page);
    await expect(page.locator('.readiness-checks')).toContainText('Аудиофайлы: 1 из 1');
    await expect(page.locator('.readiness-checks')).toContainText('1 треков требуют интернет');
    await page.getByRole('button', { name: 'Запустить «Проверочный блок»' }).click();
    await expect.poll(() => page.locator('#file-player').evaluate((audio) => !audio.paused)).toBe(true);

    await page.locator('.event-title-input').fill('Изменено без сети');
    await page.locator('.event-title-input').press('Tab');
    await expect.poll(() => page.evaluate(() =>
        JSON.parse(localStorage.getItem('offline-events'))['e2e-event']?.title))
        .toBe('Изменено без сети');

    firebase.setEnabled(true);
    await context.setOffline(false);
    const connectionStatus = page.locator('#connection-status');
    await expect(connectionStatus).toContainText('Подключение восстановлено');
    await expectAxeClean(page);
    await connectionStatus.getByRole('button', { name: 'Синхронизировать' }).click();

    await expect(page.locator('.offline-note')).toHaveCount(0);
    await expect(connectionStatus).toContainText('Изменения мероприятия синхронизированы');
    await expect.poll(async () => (await readEventDatabase(page)).events['e2e-event'].title)
        .toBe('Изменено без сети');
});

test('phone rotation: navigation reflows from bottom bar to tablet sidebar without overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect.poll(() => page.locator('.bottom-nav').evaluate((nav) => getComputedStyle(nav).position))
        .toBe('fixed');

    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(() => page.locator('.bottom-nav').evaluate((nav) => getComputedStyle(nav).position))
        .toBe('sticky');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
        .toBe(true);
});

test('organizer: opens an event, starts its block, and pauses/resumes playback', async ({ page, context }) => {
    await installFirebaseStub(context);
    await seedEventDatabase(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await page.getByRole('button', { name: 'Мероприятия' }).click();
    const eventCard = page.locator('.event-card').filter({ hasText: 'E2E мероприятие' });
    await expect(eventCard).toBeVisible();
    await eventCard.click();
    await expect(page.locator('.event-title-input')).toHaveValue('E2E мероприятие');
    await expectAxeClean(page);

    await page.getByRole('button', { name: 'Запустить «Проверочный блок»' }).click();
    const audio = page.locator('#file-player');
    await expect.poll(() => audio.evaluate((element) => !element.paused)).toBe(true);

    await page.getByRole('button', { name: 'Режим ведущего', exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('show-close');
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('show-requests');
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator(':focus')).toHaveClass(/soundboard-btn/);
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('show-requests');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('show-close');
    await expectAxeClean(page);

    await page.keyboard.press('Escape');
    await expect(page.locator('#show-mode')).toHaveAttribute('inert', '');
    await expect(page.locator(':focus')).toHaveAttribute('data-action', 'show');
    await page.getByRole('button', { name: 'Режим ведущего', exact: true }).click();

    const playbackButton = page.locator('#show-playpause');
    await expect(playbackButton).toContainText('Пауза');
    await playbackButton.focus();
    await page.keyboard.press('Space');
    await expect.poll(() => audio.evaluate((element) => element.paused)).toBe(true);
    await expect(playbackButton).toContainText('Играть');

    await page.keyboard.press('Space');
    await expect.poll(() => audio.evaluate((element) => !element.paused)).toBe(true);
    await expect(playbackButton).toContainText('Пауза');

    await page.keyboard.press('Escape');
    const miniPlayer = page.locator('#np-open');
    await expect(miniPlayer).toBeVisible();
    await miniPlayer.click();
    const fullPlayer = page.getByRole('dialog', { name: 'Плеер' });
    await expect(fullPlayer).toBeVisible();
    await expectAxeClean(page);
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('fp-close');
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('fp-next');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('fp-close');
    await page.keyboard.press('Escape');
    await expect(fullPlayer).toBeHidden();
    await expect(page.locator(':focus')).toHaveAttribute('id', 'np-open');
});

test('search playback: sends the selected YouTube result to the player', async ({ page, context }) => {
    await mockYoutubeSearch(context);
    await mockYoutubePlayer(context);
    await page.goto('/');

    await page.getByRole('searchbox', { name: 'Поиск на YouTube' }).fill('Песня для проверки');
    await page.getByRole('searchbox', { name: 'Поиск на YouTube' }).press('Enter');
    const result = page.locator('.track-card').filter({ hasText: 'Песня для проверки' });
    await expect(result).toBeVisible();
    await result.getByRole('button', { name: 'Играть «Песня для проверки»' }).click();

    await expect.poll(() => page.evaluate(() => window.__youtubeLoadCalls?.length || 0)).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__youtubeLoadCalls?.[0])).toEqual({
        video: { videoId: 'e2eVideo123', startSeconds: 0 },
        origin: 'http://127.0.0.1:4173'
    });
    await expect(page.locator('#np-title')).toHaveText('Песня для проверки');
    await expect(page.locator('body')).toHaveClass(/audio-playing/);
});

test('YouTube player error 153: explains the failure without marking the track unavailable', async ({ page, context }) => {
    await mockYoutubeSearch(context);
    await mockYoutubePlayer(context, { errorCode: 153 });
    await page.goto('/');
    const search = page.getByRole('searchbox', { name: 'Поиск на YouTube' });
    await search.fill('Песня для проверки');
    await search.press('Enter');

    const result = page.locator('.track-card').filter({ hasText: 'Песня для проверки' });
    await expect(result).toBeVisible();
    await result.getByRole('button', { name: 'Играть «Песня для проверки»' }).click();
    const error = page.locator('#playback-error');
    await expect(error).toContainText('ошибка 153');
    await expect(error.locator('a'))
        .toHaveAttribute('href', 'https://www.youtube.com/watch?v=e2eVideo123');
    await expect(result).not.toHaveClass(/unavailable/);
});

test('account dialog: exposes labeled inputs, traps keyboard focus, and returns focus on close', async ({ page, context }) => {
    await installFirebaseStub(context);
    await page.goto('/');
    await page.getByRole('button', { name: 'Войти в аккаунт' }).click();

    const dialog = page.getByRole('dialog', { name: 'Вход' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Почта' })).toBeVisible();
    await expect(dialog.getByLabel('Пароль')).toBeVisible();
    await expectAxeClean(page);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
        .toBe('Закрыть');

    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
        .toBe('Закрыть');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(page.locator(':focus')).toHaveAttribute('id', 'account-btn');
});

test('organizer safety: shows save state and can undo an accidental track removal', async ({ page, context }) => {
    await installFirebaseStub(context);
    await seedEventDatabase(page);
    await page.goto('/');
    await page.getByRole('button', { name: 'Мероприятия' }).click();
    await page.locator('.event-card').filter({ hasText: 'E2E мероприятие' }).click();

    await expect(page.locator('#event-save-status')).toHaveText('Сохранено');
    await page.locator('.tl-head').click();
    await expect(page.locator('.block-track-name')).toContainText('Тестовый аудиофайл');

    await page.getByRole('button', { name: 'Убрать' }).click();
    await expect(page.getByRole('button', { name: 'Отменить последнее действие' })).toBeVisible();
    await expect(page.locator('.block-track-name')).toHaveCount(0);

    await page.getByRole('button', { name: 'Отменить последнее действие' }).click();
    await expect(page.locator('.block-track-name')).toContainText('Тестовый аудиофайл');
    await expect(page.getByRole('button', { name: 'Отменить последнее действие' })).toHaveCount(0);
    await expect.poll(async () => (await readEventDatabase(page)).events['e2e-event'].blocks[0].tracks.length)
        .toBe(1);
    await expect(page.locator('#event-save-status')).toHaveText('Сохранено');

    await page.getByRole('button', { name: 'Добавить блок' }).click();
    const blockCount = await page.locator('.tl-block').count();
    await page.locator('.tl-block').last().getByRole('button', { name: 'Удалить блок' }).click();
    await expect(page.locator('.tl-block')).toHaveCount(blockCount - 1);
    await page.getByRole('button', { name: 'Отменить последнее действие' }).click();
    await expect(page.locator('.tl-block')).toHaveCount(blockCount);
});

test('guest order: submits a song and organizer accepts it into the event block', async ({ page, context }) => {
    await installFirebaseStub(context);
    await mockYoutubeSearch(context);
    await seedEventDatabase(page);
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto('/');
    await page.getByRole('button', { name: 'Мероприятия' }).click();
    await page.locator('.event-card').filter({ hasText: 'E2E мероприятие' }).click();

    const guestPage = await context.newPage();
    await guestPage.addInitScript(() => localStorage.setItem('keep-screen-awake', 'off'));
    await guestPage.setViewportSize({ width: 390, height: 844 });
    await guestPage.goto('/?guest=e2e-event');
    await expect(guestPage.getByRole('heading', { name: 'E2E мероприятие' })).toBeVisible();
    await expectAxeClean(guestPage);

    const guestSearch = guestPage.locator('.guest-search');
    await guestSearch.getByPlaceholder('Найдите песню или исполнителя').fill('Песня для проверки');
    await guestSearch.getByRole('button', { name: 'Найти' }).click();
    const result = guestPage.locator('.guest-result').filter({ hasText: 'Песня для проверки' });
    await expect(result).toBeVisible();
    await expectAxeClean(guestPage);
    await result.getByRole('button', { name: 'Заказать' }).click();
    await expect(guestPage.locator('.guest-status')).toContainText('Заказ «Песня для проверки» отправлен');

    const ownerRequests = page.locator('.requests-panel');
    await expect(ownerRequests).toContainText('Песня для проверки');
    await ownerRequests.getByRole('button', { name: 'Принять' }).click();

    await expect.poll(async () => {
        const database = await readEventDatabase(page);
        const request = Object.values(database.requests || {}).find((item) => item.name === 'Песня для проверки');
        return request?.status;
    }).toBe('accepted');
    await expect.poll(async () => {
        const database = await readEventDatabase(page);
        return database.events['e2e-event'].blocks[0].tracks.some((track) => track.audio === 'e2eVideo123');
    }).toBe(true);
    await expect(guestPage.locator('.guest-mine')).toContainText('принят');

    await guestPage.close();
});

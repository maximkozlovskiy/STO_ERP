import { test, expect } from '@playwright/test';

test.use({ storageState: 'e2e/.auth/admin.json' });
test.describe.configure({ mode: 'serial' });

test.describe('Дашборд', () => {
  test('сторінка завантажується без помилок', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    await expect(page.locator('nextjs-portal, [data-nextjs-dialog]')).not.toBeVisible();
  });

  test('KPI картки відображаються (мін 3 штуки)', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });

    // Чекати завантаження main контейнера
    await expect(page.locator('main').first()).toBeVisible({ timeout: 10_000 });

    // KPI картки використовують класи kpi-card-{blue|amber|green|violet|red}.
    // Локатор — клас починається з "kpi-card-".
    const kpiCards = page.locator('[class*="kpi-card-"]');
    // Очікуємо появу хоча б 3 карток (типово dashboard рендерить 6: В роботі/Очікують/Виручка/Місяць/Несплачені/Низький залишок)
    await expect
      .poll(async () => kpiCards.count(), {
        message: 'Має бути ≥3 KPI картки на дашборді',
        timeout: 15_000,
      })
      .toBeGreaterThanOrEqual(3);

    // Реальна перевірка контенту — хоча б одна картка з відомим лейблом
    await expect(
      page
        .locator('text=/В роботі|Очікують|Оплати сьогодні|Несплачені рахунки|Низький залишок/')
        .first(),
    ).toBeVisible({ timeout: 10_000 });
  });

  test('quick actions присутні', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });

    // Кнопки швидких дій
    await expect(
      page.locator('a[href*="/work-orders"], button:has-text("Новий наряд")').first(),
    ).toBeVisible({ timeout: 15_000 });
  });

  test('sidebar навігація — є посилання на основні розділи', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    // Sidebar містить посилання на основні розділи
    await expect(page.locator('a[href*="/work-orders"]').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('a[href*="/counterparties"]').first()).toBeVisible({
      timeout: 15_000,
    });
  });

  test('навігація з дашборду на наряди', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });

    // Клік на sidebar посилання Наряди. Sidebar nav — aside або nav елемент.
    // Уникаємо .first() бо перший a[href*="/work-orders"] може бути KPI-картка у main,
    // а не sidebar nav — KPI-картка може мати onClick захист або бути під overlay.
    // Bug: .first() вибирав KPI-картку, клік проходив але навігація не спрацьовувала
    // через Next.js prefetch + hydration lag на повільному CI. Рішення: явно брати
    // sidebar nav link по тексту "Наряди".
    const woLink = page.locator('nav a, aside a').filter({ hasText: 'Наряди' }).first();
    await expect(woLink).toBeVisible({ timeout: 10_000 });
    await Promise.all([page.waitForURL(/\/work-orders/, { timeout: 15_000 }), woLink.click()]);
  });

  // BR-CAL-013: підсумки календаря за поточний місяць — на дашборді, на місці колишнього віджета
  // «Гарантії, що закінчуються»; посилання веде у вид «Місяць».
  test('картка «Календар» із підсумками місяця; гарантій немає', async ({ page }) => {
    await page.goto('/dashboard');
    const card = page.getByTestId('dashboard-calendar-summary');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card.getByText(/^Календар — /)).toBeVisible();
    await expect(
      card.getByTestId('month-summary').or(card.getByTestId('month-summary-empty')),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(/Гарантії, що закінчуються/)).toHaveCount(0);
    await Promise.all([
      page.waitForURL(/\/calendar\/?\?view=month/, { timeout: 15_000 }),
      card.getByRole('link', { name: 'Відкрити календар' }).click(),
    ]);
  });

  // BR-DASH-001/002 (рішення власника 2026-10-30, TECH-DEBT (б) №73): «Очікують», «завершено
  // сьогодні» й суми неоплачених — з GET /dashboard/summary, а не з перших 200 записів списків;
  // суми різних валют не додаються — рядок на валюту.
  test('«Очікують», «завершено сьогодні» і неоплачені за валютами — числа /dashboard/summary', async ({
    page,
  }) => {
    const summaryRes = page.waitForResponse(
      r => r.url().includes('/dashboard/summary') && r.request().method() === 'GET',
      { timeout: 30_000 },
    );
    await page.goto('/dashboard');
    const res = await summaryRes;
    expect(res.status()).toBe(200);
    const s = (await res.json()) as {
      waitingWo: number | null;
      completedTodayWo: number | null;
      unpaidByCurrency: { currencyCode: string; amount: number; count: number }[] | null;
      draftInvoices: number | null;
      draftByCurrency: { currencyCode: string; amount: number; count: number }[] | null;
    };
    const norm = (t: string) => t.replace(/\s+/g, ' ').trim();
    const card = (label: string) =>
      page.locator('a').filter({ has: page.getByText(label, { exact: true }) });

    await expect(card('Очікують')).toContainText(String(s.waitingWo ?? '—'), { timeout: 20_000 });
    await expect(card('В роботі')).toContainText(`${s.completedTodayWo ?? '—'} завершено сьогодні`);

    // Адміністратор читає рахунки (BR-DASH-003) — масив, не null.
    expect(Array.isArray(s.unpaidByCurrency)).toBe(true);
    const money = new Intl.NumberFormat('uk-UA', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const fmt = (rows: { currencyCode: string; amount: number }[] | null) =>
      (rows ?? [])
        .filter(u => u.amount > 0)
        .map(u =>
          norm(`${money.format(u.amount)} ${u.currencyCode === 'UAH' ? '₴' : u.currencyCode}`),
        );
    const expected = fmt(s.unpaidByCurrency);
    // BR-DASH-002 (2026-12-05): чернетки — окремим рядком після виставлених.
    // Сум чернеток немає (підзапит сум не встиг) — сторінка пише лише кількість, без « · ».
    if ((s.draftInvoices ?? 0) > 0) {
      const draftAmounts = fmt(s.draftByCurrency);
      expected.push(
        draftAmounts.length > 0
          ? norm(`Чернетки: ${s.draftInvoices} · ${draftAmounts.join(' · ')}`)
          : `Чернетки: ${s.draftInvoices}`,
      );
    }
    const lines = card('Несплачені рахунки').getByTestId('kpi-lines');
    if (expected.length === 0) {
      await expect(lines).toHaveCount(0);
    } else {
      await expect
        .poll(async () => (await lines.locator('span').allTextContents()).map(norm), {
          timeout: 15_000,
        })
        .toEqual(expected);
    }
  });
});

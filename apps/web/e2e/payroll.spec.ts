import { test, expect, type Locator, type Page } from '@playwright/test';
import { API_ORIGIN as API } from './api-url';

test.use({ storageState: 'e2e/.auth/admin.json' });
test.describe.configure({ mode: 'serial' });

// Широкий діапазон — покриває всі завершені наряди, включно зі щойно створеним у тесті.
const FROM = '2020-01-01';
const TO = '2030-12-31';
// Порожнє вікно в далекому майбутньому — для тестів, яким наряди не потрібні. Наряд входить лише
// в одну відомість (BR-PAYR-015), тож розрахована або виплачена відомість на широкий діапазон
// забирає всі завершені наряди бази: наступний тест (і людина у dev-базі) їх уже не побачить.
const EMPTY_FROM = '2099-01-01';
const EMPTY_TO = '2099-01-31';

async function token(page: Page): Promise<string> {
  // poll, а не одноразове читання: токен у sessionStorage кладе AuthProvider під час гідрації,
  // а `page.goto` повертається раніше. У afterAll (без очікування заголовка) одноразове читання
  // давало null, помилку ковтав `.catch`, і прибирання періодів мовчки не виконувалось.
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem('sto_access_token')), {
      timeout: 20_000,
      message: 'E2E-hatch має покласти токен у sessionStorage',
    })
    .toBeTruthy();
  return (await page.evaluate(() => sessionStorage.getItem('sto_access_token'))) as string;
}

// Прибирання створених у тесті періодів (усі, окрім PAID — ті не видаляються за бізнес-правилом).
async function cleanupTestPeriods(page: Page): Promise<void> {
  const t = await token(page);
  await page.evaluate(
    async ({ API, t }) => {
      // GET /payroll/periods тепер paginated — беремо великий limit, щоб покрити всі [e2e]-періоди.
      const res = (await (
        await fetch(`${API}/api/v1/payroll/periods?page=1&limit=200`, {
          headers: { Authorization: `Bearer ${t}` },
        })
      ).json()) as { items: { id: string; status: string; note?: string | null }[] };
      for (const p of res.items ?? []) {
        if (p.status !== 'PAID' && p.note?.startsWith('[e2e]')) {
          await fetch(`${API}/api/v1/payroll/periods/${p.id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${t}` },
          });
        }
      }
    },
    { API, t },
  );
}

/** `YYYY-MM-DD` → поля «Період з» / «по» вікна розрахунку (DatePickerInput, ДД.ММ.РРРР). */
async function fillPeriod(dialog: Locator, from: string, to: string): Promise<void> {
  const ddmmyyyy = (iso: string) => iso.split('-').reverse().join('.');
  // «по» спершу ширше за «з»: межі обмежують одна одну (max/min), і поле відкидає дату за межею.
  await dialog.getByLabel('по', { exact: true }).fill(ddmmyyyy('2099-12-31'));
  await dialog.getByLabel('Період з', { exact: true }).fill(ddmmyyyy(from));
  await dialog.getByLabel('по', { exact: true }).fill(ddmmyyyy(to));
  await expect(dialog.getByLabel('Період з', { exact: true })).toHaveValue(ddmmyyyy(from));
  await expect(dialog.getByLabel('по', { exact: true })).toHaveValue(ddmmyyyy(to));
}

test.describe('Зарплата — сторінка', () => {
  test('сторінка завантажується із заголовком «Зарплата»', async ({ page }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    // Немає Next.js error-overlay.
    await expect(page.locator('nextjs-portal, [data-nextjs-dialog]')).not.toBeVisible();
  });

  // Стандарт списку (рішення власника 2026-10-22): на весь екран, статуси кнопками над фільтрами,
  // розрахунок за період — у вікні з основної кнопки.
  test('статуси — кнопки над рядком фільтрів; «Розрахувати період» відкриває вікно розрахунку', async ({
    page,
  }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const statuses = page.getByRole('group', { name: 'Статус періоду' });
    await expect(statuses.getByRole('button')).toHaveText([
      'Всі',
      'Чернетка',
      'Розраховано',
      'Виплачено',
      'Скасовано',
    ]);
    const open = page.getByRole('button', { name: 'Розрахувати період' });
    const [statusBox, openBox] = [await statuses.boundingBox(), await open.boundingBox()];
    expect(openBox!.y, 'рядок фільтрів — під статусами').toBeGreaterThan(statusBox!.y);
    await page.screenshot({ path: test.info().outputPath('payroll_list.png') });

    await open.click();
    const dialog = page.getByRole('dialog', { name: 'Розрахунок за період' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByLabel('Період з', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('по', { exact: true })).toBeVisible();
  });

  test('пункт меню «Зарплата» веде на /payroll', async ({ page }) => {
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    // Sidebar nav link по тексту (nav/aside), а не за href — щоб не зловити KPI-картку у main
    // (той самий патерн, що dashboard.spec.ts).
    const navLink = page.locator('nav a, aside a').filter({ hasText: 'Зарплата' }).first();
    await expect(navLink).toBeVisible({ timeout: 20_000 });
    await Promise.all([page.waitForURL(/\/payroll/, { timeout: 15_000 }), navLink.click()]);
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 15_000 });
  });
});

test.describe('Зарплата — розрахунок за період (preview)', () => {
  test('«Розрахувати» показує таблицю нарахувань або empty-state', async ({ page }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });

    // Вікно розрахунку; широкий діапазон дат — у спільних полях «Період з … по» (ДД.ММ.РРРР).
    await page.getByRole('button', { name: 'Розрахувати період' }).click();
    const dialog = page.getByRole('dialog', { name: 'Розрахунок за період' });
    await fillPeriod(dialog, FROM, TO);
    await dialog.getByRole('button', { name: 'Розрахувати', exact: true }).click();

    // Після розрахунку: або таблиця з колонкою «Нараховано», або empty-state «Немає нарахувань».
    await expect(
      dialog.locator('th:has-text("Нараховано")').or(dialog.getByText('Немає нарахувань')).first(),
    ).toBeVisible({ timeout: 20_000 });
  });
});

test.describe('Зарплата — життєвий цикл періоду (FSM)', () => {
  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: 'e2e/.auth/admin.json' });
    await page.goto('/payroll');
    await cleanupTestPeriods(page).catch(() => {});
    await page.close();
  });

  test('create(DRAFT) → compute(COMPUTED) → pay(PAID) через UI-кнопки', async ({ page }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const t = await token(page);

    // Створюємо період через API (детермінований note-маркер для пошуку рядка й cleanup).
    // Вікно — ПОРОЖНЄ майбутнє (EMPTY_FROM…EMPTY_TO): виплачену відомість видалити не можна, а
    // наряд входить лише в одну відомість (BR-PAYR-015) — широкий діапазон назавжди забирав би
    // всі завершені наряди бази у тестову виплату.
    const note = `[e2e] ${Date.now()}`;
    const period = await page.evaluate(
      async ({ API, t, FROM, TO, note }) => {
        const r = await fetch(`${API}/api/v1/payroll/periods`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
          body: JSON.stringify({ periodStart: FROM, periodEnd: TO, note }),
        });
        return (await r.json()) as { id: string; status: string };
      },
      { API, t, FROM: EMPTY_FROM, TO: EMPTY_TO, note },
    );
    expect(period.id, 'Період створено').toBeTruthy();
    expect(period.status).toBe('DRAFT');

    // Перезавантажуємо — рядок ЦЬОГО періоду за стабільним data-testid (keyed by id).
    // Усі статус-перевірки скоупимо на periodRow (не page-global), бо у списку можуть бути інші
    // [e2e]-періоди — інакше .first() дає false-positive до реального переходу цього рядка.
    await page.reload();
    const periodRow = page.getByTestId(`payroll-period-${period.id}`);
    await expect(periodRow).toBeVisible({ timeout: 20_000 });
    await expect(periodRow.getByText('Чернетка')).toBeVisible();

    // Compute через UI — кнопка «Розрахувати» у рядку періоду.
    await periodRow.getByRole('button', { name: 'Розрахувати' }).click();
    await expect(periodRow.getByText('Розраховано')).toBeVisible({ timeout: 20_000 });

    // Pay через UI — кнопка «Виплатити» у рядку відкриває модалку «Провести виплату»
    // (вибір каси + футер-кнопка «Виплатити … ₴»). Це НЕ простий ConfirmDialog «Так» —
    // pay-flow отримав власну модалку з опційним cash-out (page.tsx: payPeriod modal).
    await periodRow.getByRole('button', { name: 'Виплатити' }).click();
    const payModal = page.locator('[role="dialog"]').filter({ hasText: 'Провести виплату' });
    await expect(payModal).toBeVisible({ timeout: 10_000 });
    // Каса за замовчуванням «— без каси (лише фіксація) —» → уникаємо вимоги відкритої
    // фіскальної зміни; перевіряємо чистий FSM-перехід COMPUTED → PAID.
    await payModal.getByRole('button', { name: /^Виплатити/ }).click();
    // Чекаємо перехід САМЕ цього рядка у «Виплачено» (scoped) — гарантує, що API вже flip-нув статус.
    await expect(periodRow.getByText('Виплачено')).toBeVisible({ timeout: 20_000 });

    // Верифікація через API: статус PAID, виплачено рівно нараховане (у порожньому вікні це
    // оклади окладників, якщо вони є, або нуль).
    const verify = await page.evaluate(
      async ({ API, t, id }) => {
        const r = await fetch(`${API}/api/v1/payroll/periods/${id}`, {
          headers: { Authorization: `Bearer ${t}` },
        });
        return (await r.json()) as { status: string; totalAccrued: number; totalPaid: number };
      },
      { API, t, id: period.id },
    );
    expect(verify.status).toBe('PAID');
    expect(verify.totalPaid).toBe(verify.totalAccrued);
  });

  // guards: BR-PAYR-016
  test('drill-down: розшифровка по нарядах з «Нараховано, ₴»; умови свіжої відомості — без «≈»', async ({
    page,
  }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const t = await token(page);

    // Власний завершений наряд: наряд входить лише в ОДНУ відомість (BR-PAYR-015), тож «широкий
    // діапазон гарантує наряди» більше не працює — усі старі наряди вже чиїсь. Свіжий наряд ще
    // нічий, і саме він дасть розшифровку. Наприкінці відомість видаляємо (звільняє наряди),
    // а наряд скасовуємо й видаляємо.
    const seeded = await page.evaluate(
      async ({ API, t }) => {
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` };
        const get = async (path: string) =>
          (await fetch(`${API}/api/v1/${path}`, { headers })).json() as Promise<unknown>;
        const first = (r: unknown): { id: string } | undefined =>
          (Array.isArray(r) ? r : ((r as { items?: unknown[] }).items ?? []))[0] as
            { id: string } | undefined;
        const [branch, vehicle, client, work, employee] = await Promise.all([
          get('branches').then(first),
          get('vehicles?limit=1').then(first),
          get('counterparties?type=CLIENT&limit=1').then(first),
          get('works?limit=1').then(first),
          get('employees?role=MECHANIC&sortBy=createdAt&sortDir=asc&limit=1').then(first),
        ]);
        if (!branch || !vehicle || !client || !work || !employee) return { error: 'seed' };
        const post = async (path: string, body: unknown) => {
          const r = await fetch(`${API}/api/v1/${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          });
          return { ok: r.ok, status: r.status, body: (await r.json()) as { id: string } };
        };
        const wo = await post('work-orders', {
          branchId: branch.id,
          vehicleId: vehicle.id,
          counterpartyId: client.id,
        });
        if (!wo.ok) return { error: `work-order ${wo.status}` };
        const line = await post(`work-orders/${wo.body.id}/lines`, {
          workId: work.id,
          employeeId: employee.id,
        });
        if (!line.ok) return { error: `line ${line.status}`, workOrderId: wo.body.id };
        for (const status of ['ESTIMATE', 'APPROVED', 'IN_PROGRESS', 'COMPLETED']) {
          const tr = await post(`work-orders/${wo.body.id}/transition`, { status });
          if (!tr.ok) return { error: `${status} ${tr.status}`, workOrderId: wo.body.id };
        }
        return { workOrderId: wo.body.id };
      },
      { API, t },
    );
    expect(seeded.error, 'завершений наряд для розшифровки створено').toBeUndefined();

    // Створюємо+рахуємо період через API (широкий діапазон покриває сьогоднішній наряд).
    const note = `[e2e] drill ${Date.now()}`;
    const period = await page.evaluate(
      async ({ API, t, FROM, TO, note }) => {
        const c = await fetch(`${API}/api/v1/payroll/periods`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
          body: JSON.stringify({ periodStart: FROM, periodEnd: TO, note }),
        });
        const p = (await c.json()) as { id: string };
        await fetch(`${API}/api/v1/payroll/periods/${p.id}/compute`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
        });
        // Читаємо деталь — чи є хоч один рядок із розшифровкою (workOrders).
        const d = (await (
          await fetch(`${API}/api/v1/payroll/periods/${p.id}`, {
            headers: { Authorization: `Bearer ${t}` },
          })
        ).json()) as { lines?: { workOrders?: unknown[] }[] };
        const hasWo = (d.lines ?? []).some(l => (l.workOrders ?? []).length > 0);
        return { id: p.id, hasWo };
      },
      { API, t, FROM, TO, note },
    );

    try {
      expect(period.id).toBeTruthy();
      expect(period.hasWo, 'у періоді має бути хоча б один рядок із розшифровкою').toBe(true);

      await page.reload();
      const periodRow = page.getByTestId(`payroll-period-${period.id}`);
      await expect(periodRow).toBeVisible({ timeout: 20_000 });
      await expect(periodRow.getByText('Розраховано')).toBeVisible({ timeout: 20_000 });

      // Розгортаємо період.
      await periodRow.getByRole('button', { name: 'Розгорнути' }).click();
      // Перший рядок співробітника → кнопка «Показати наряди».
      const showWo = periodRow.getByRole('button', { name: 'Показати наряди' }).first();
      await expect(showWo).toBeVisible({ timeout: 15_000 });
      await showWo.click();

      // Розшифровка розкрита: заголовок, колонка «Нараховано, ₴» і tfoot «Разом».
      await expect(periodRow.getByText('Розшифровка по нарядах')).toBeVisible({ timeout: 15_000 });
      const breakdown = periodRow
        .getByText('Розшифровка по нарядах')
        .locator('xpath=following-sibling::table');
      await expect(breakdown.getByRole('columnheader', { name: 'Нараховано, ₴' })).toBeVisible();
      await expect(breakdown.getByText('Разом', { exact: true })).toBeVisible();
      // Свіжа відомість має знімок умов (BR-PAYR-016) — ставка не виведена, «≈» немає.
      await expect(periodRow.getByText(/≈/)).toHaveCount(0);
      // Хоча б один клікабельний № наряду веде на картку наряду.
      const woLink = periodRow.locator('a[href^="/work-orders/"]').first();
      await expect(woLink).toBeVisible();
    } finally {
      // Розрахована відомість тримає наряди (BR-PAYR-015) — видаляємо одразу, не чекаючи afterAll.
      await page.evaluate(
        async ({ API, t, periodId, workOrderId }) => {
          const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` };
          if (periodId) {
            await fetch(`${API}/api/v1/payroll/periods/${periodId}`, { method: 'DELETE', headers });
          }
          if (workOrderId) {
            // COMPLETED → CANCELLED сторнує борг (CREDIT_NOTE); скасований наряд видаляється.
            await fetch(`${API}/api/v1/work-orders/${workOrderId}/transition`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ status: 'CANCELLED' }),
            });
            await fetch(`${API}/api/v1/work-orders/${workOrderId}`, { method: 'DELETE', headers });
          }
        },
        { API, t, periodId: period.id, workOrderId: seeded.workOrderId },
      );
    }
  });

  test('FSM-guard: повторний compute вже-розрахованого періоду → 400 (API)', async ({ page }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const t = await token(page);

    const res = await page.evaluate(
      async ({ API, t, FROM, TO }) => {
        const create = await fetch(`${API}/api/v1/payroll/periods`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
          body: JSON.stringify({ periodStart: FROM, periodEnd: TO, note: '[e2e] guard' }),
        });
        const p = (await create.json()) as { id: string };
        const c1 = await fetch(`${API}/api/v1/payroll/periods/${p.id}/compute`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
        });
        const c2 = await fetch(`${API}/api/v1/payroll/periods/${p.id}/compute`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${t}` },
        });
        // Розрахований період видаляється (заборонено лише PAID) — прибираємо за собою.
        const del = await fetch(`${API}/api/v1/payroll/periods/${p.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${t}` },
        });
        return { first: c1.status, second: c2.status, deleted: del.status };
      },
      // Порожнє вікно: guard-у наряди не потрібні, а широкий діапазон забрав би їх у цю відомість.
      { API, t, FROM: EMPTY_FROM, TO: EMPTY_TO },
    );
    expect(res.first).toBe(200); // перший compute успішний (дія над періодом — 200)
    expect(res.second).toBe(400); // повторний compute заборонено (не-DRAFT)
    expect(res.deleted).toBe(204);
  });
});

// Створення періоду через вікно розрахунку (стандарт списку 2026-10-22; документи — через UI).
// «Створити період» з'являється лише за нарахуваннями, а наряди дев-бази вже розібрані іншими
// відомостями (BR-PAYR-015), тож передумова — окладник (API), прийнятий і звільнений у межах
// CREATE_FROM…CREATE_TO: у відомість він потрапляє без робіт (BR-PAYR-001), в інші вікна — ні.
test.describe('Зарплата — період із вікна розрахунку', () => {
  const CREATE_FROM = '2099-03-01';
  const CREATE_TO = '2099-03-31';
  let employeeId: string | null = null;

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: 'e2e/.auth/admin.json' });
    await page.goto('/payroll');
    const t = await token(page);
    const res = await page.evaluate(
      async ({ API, t, from, employeeId }) => {
        const headers = { Authorization: `Bearer ${t}` };
        const list = (await (
          await fetch(`${API}/api/v1/payroll/periods?page=1&limit=200`, { headers })
        ).json()) as { items: { id: string; status: string; periodStart: string }[] };
        const statuses: number[] = [];
        // Спершу відомість (тримає працівника), потім сам працівник.
        for (const p of list.items ?? []) {
          if (p.periodStart.startsWith(from) && p.status === 'DRAFT') {
            const r = await fetch(`${API}/api/v1/payroll/periods/${p.id}`, {
              method: 'DELETE',
              headers,
            });
            statuses.push(r.status);
          }
        }
        if (employeeId) {
          const r = await fetch(`${API}/api/v1/employees/${employeeId}`, {
            method: 'DELETE',
            headers,
          });
          statuses.push(r.status);
        }
        return statuses;
      },
      { API, t, from: CREATE_FROM, employeeId },
    );
    for (const status of res) expect.soft(status, 'прибирання').toBeLessThan(300);
    await page.close();
  });

  test('«Розрахувати період» → дати → «Розрахувати» → «Створити період»: чернетка у списку', async ({
    page,
  }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const t = await token(page);
    const emp = await page.evaluate(
      async ({ API, t, from, to }) => {
        const r = await fetch(`${API}/api/v1/employees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
          body: JSON.stringify({
            firstName: 'Окладник',
            lastName: `000 E2E ${Date.now()}`,
            role: 'MECHANIC',
            rateScheme: {
              type: 'fixed_plus_bonus',
              params: { fixedMonthly: 3100, bonusPercent: 0 },
            },
            dateOfHire: from,
            dateOfFire: to,
          }),
        });
        return { status: r.status, body: (await r.json()) as { id: string } };
      },
      { API, t, from: CREATE_FROM, to: CREATE_TO },
    );
    expect(emp.status, 'окладника створено').toBeLessThan(300);
    employeeId = emp.body.id;

    await page.getByRole('button', { name: 'Розрахувати період' }).click();
    const dialog = page.getByRole('dialog', { name: 'Розрахунок за період' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    // До розрахунку створювати нічого.
    await expect(dialog.getByRole('button', { name: 'Створити період' })).toHaveCount(0);
    await fillPeriod(dialog, CREATE_FROM, CREATE_TO);
    await dialog.getByRole('button', { name: 'Розрахувати', exact: true }).click();
    await expect(dialog.getByText('Окладник').first()).toBeVisible({ timeout: 20_000 });
    await page.screenshot({ path: test.info().outputPath('payroll_preview_modal.png') });

    await dialog.getByRole('button', { name: 'Створити період' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Нова чернетка — у списку, під фільтром «Чернетка».
    await page
      .getByRole('group', { name: 'Статус періоду' })
      .getByRole('button', { name: 'Чернетка', exact: true })
      .click();
    const row = page
      .locator('[data-testid^="payroll-period-"]')
      // Список показує межі як ДД.ММ.РРРР.
      .filter({ hasText: '01.03.2099 — 31.03.2099' });
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await expect(row.getByText('Чернетка')).toBeVisible();
  });
});

// BR-PAYR-006: оклад лише за дні між прийомом і звільненням. Окладник, прийнятий 16.05, у травневій
// відомості отримує 16/31 окладу, а розшифровка каже «за 16 дн. з 31». Відомість створюється й
// рахується через інтерфейс; окладник — передумова (API). Вікно 2099-05 не перетинається з іншими
// тестами файла (2099-01 — виплата, 2099-03 — створення з вікна).
test.describe('Зарплата — оклад за частину періоду', () => {
  const FROM_MAY = '2099-05-01';
  const TO_MAY = '2099-05-31';
  // Масив, а не одне id: повтор тесту (retry) створює ще одного окладника — прибрати треба всіх.
  const employeeIds: string[] = [];

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage({ storageState: 'e2e/.auth/admin.json' });
    await page.goto('/payroll');
    const t = await token(page);
    const res = await page.evaluate(
      async ({ API, t, from, employeeIds }) => {
        const headers = { Authorization: `Bearer ${t}` };
        const list = (await (
          await fetch(`${API}/api/v1/payroll/periods?page=1&limit=200`, { headers })
        ).json()) as { items: { id: string; status: string; periodStart: string }[] };
        const statuses: number[] = [];
        // Спершу відомість (тримає рядок працівника), потім сам працівник.
        for (const p of list.items ?? []) {
          if (p.periodStart.startsWith(from) && p.status !== 'PAID') {
            const r = await fetch(`${API}/api/v1/payroll/periods/${p.id}`, {
              method: 'DELETE',
              headers,
            });
            statuses.push(r.status);
          }
        }
        for (const id of employeeIds) {
          const r = await fetch(`${API}/api/v1/employees/${id}`, { method: 'DELETE', headers });
          statuses.push(r.status);
        }
        return statuses;
      },
      { API, t, from: FROM_MAY, employeeIds },
    );
    for (const status of res) expect.soft(status, 'прибирання').toBeLessThan(300);
    await page.close();
  });

  // guards: BR-PAYR-006
  test('прийнятий 16.05 → у розшифровці «(за 16 дн. з 31)» і 16/31 окладу', async ({ page }) => {
    await page.goto('/payroll');
    await expect(page.locator('h1:has-text("Зарплата")')).toBeVisible({ timeout: 20_000 });
    const t = await token(page);
    const emp = await page.evaluate(
      async ({ API, t }) => {
        const r = await fetch(`${API}/api/v1/employees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
          body: JSON.stringify({
            firstName: 'Окладник',
            lastName: `000 E2E Частина ${Date.now()}`,
            role: 'MECHANIC',
            rateScheme: {
              type: 'fixed_plus_bonus',
              params: { fixedMonthly: 3100, bonusPercent: 0 },
            },
            dateOfHire: '2099-05-16',
          }),
        });
        return { status: r.status, body: (await r.json()) as { id: string } };
      },
      { API, t },
    );
    expect(emp.status, 'окладника створено').toBeLessThan(300);
    employeeIds.push(emp.body.id);

    // Відомість — через вікно розрахунку.
    await page.getByRole('button', { name: 'Розрахувати період' }).click();
    const dialog = page.getByRole('dialog', { name: 'Розрахунок за період' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await fillPeriod(dialog, FROM_MAY, TO_MAY);
    await dialog.getByRole('button', { name: 'Розрахувати', exact: true }).click();
    await expect(dialog.getByText('000 E2E Частина').first()).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole('button', { name: 'Створити період' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Розрахунок — кнопкою в рядку відомості.
    const row = page
      .locator('[data-testid^="payroll-period-"]')
      .filter({ hasText: '01.05.2099 — 31.05.2099' });
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await row.getByRole('button', { name: 'Розрахувати' }).click();
    await expect(row.getByText('Розраховано')).toBeVisible({ timeout: 20_000 });

    await row.getByRole('button', { name: 'Розгорнути' }).click();
    // Рядок відомості теж містить ім'я (вкладена таблиця) — беремо найглибший, тобто останній.
    const empRow = page.getByRole('row').filter({ hasText: '000 E2E Частина' }).last();
    await expect(empRow).toBeVisible({ timeout: 15_000 });
    // 3 100 × 16/31 = 1 600,00
    await expect(empRow).toContainText('1 600,00');
    await empRow.getByRole('button', { name: 'Показати наряди' }).click();
    await expect(page.getByText('(за 16 дн. з 31)')).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath('payroll_salary_days.png') });
  });
});

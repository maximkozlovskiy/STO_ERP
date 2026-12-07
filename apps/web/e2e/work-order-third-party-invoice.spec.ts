import { test, expect, type Page } from '@playwright/test';
import { apiCall, emptyAndDeleteCashRegister, getToken } from './api-helpers';
import { ensureVehicleModel } from './vehicle-directory';

test.use({ storageState: 'e2e/.auth/admin.json' });
test.describe.configure({ mode: 'serial' });

/**
 * Рахунок наряду іншому платнику (страховій), модель «два рахунки» — TECH-DEBT (б) №52:
 *
 *   наряд «Виконано» (робота 1000, разом із ПДВ — T) → «Рахунок іншому платнику…» страховій на 700
 *   → «Виставити» — борг 700 переходить із замовника на страхову (BR-INV-031, BR-SETL-017) →
 *   «Рахунок замовнику» на франшизу T − 700 (BR-INV-029) → страхова платить 700 за своїм рахунком,
 *   замовник — франшизу з
 *   «Оплатити» в шапці (BR-PAY-034) → наряд «Оплачено», баланси обох — нуль.
 *
 * Рахунки й оплати — через інтерфейс картки наряду. Передумови через API (інтерфейс тут не
 * предмет тесту): каса і спосіб оплати спеку, замовник із гаражем і авто, страхова, робота
 * каталогу, наряд з однією роботою, доведений до «Виконано» — як у `work-order-payment.spec.ts`.
 * Наряди, рахунки й оплати лишаються в базі (фінансовий слід); спосіб оплати, касу й роботу
 * прибираємо.
 */

const api = <T = unknown>(
  page: Page,
  token: string,
  method: string,
  path: string,
  body?: unknown,
) => apiCall<T>(page, token, method, path, body);

const listOf = <T>(b: unknown): T[] =>
  Array.isArray(b) ? (b as T[]) : (((b as { items?: T[] } | null)?.items ?? []) as T[]);

interface WorkOrderDto {
  id: string;
  number: string;
  status: string;
  totalAmount: number;
  paidAmount: number;
}

const stamp = Date.now();
const CUSTOMER = `000 E2E Замовник страхова ${stamp}`;
const INSURER = `000 E2E Страхова ${stamp}`;
const ctx = {
  registerId: '',
  methodId: '',
  methodCode: `tpi_e2e_${stamp}`,
  clientId: '',
  insurerId: '',
  garageId: '',
  vehicleId: '',
  branchId: '',
  employeeId: '',
  categoryId: '',
  workId: '',
  woId: '',
  /** Сума наряду (з ПДВ, якщо організація платник ПДВ) — франшиза = сума − частка страхової. */
  total: 0,
};

/** Частка страхової. */
const INSURED = 700;
const money = (v: number) =>
  v.toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function getWo(page: Page, token: string): Promise<WorkOrderDto> {
  const res = await api<WorkOrderDto>(page, token, 'GET', `/work-orders/${ctx.woId}`);
  expect(res.status, `читання наряду: ${JSON.stringify(res.body)}`).toBe(200);
  return res.body;
}

async function balance(page: Page, token: string, counterpartyId: string): Promise<number> {
  const res = await api<{ balance: number | string }>(
    page,
    token,
    'GET',
    `/counterparties/${counterpartyId}/balance`,
  );
  expect(res.status, `баланс: ${JSON.stringify(res.body)}`).toBe(200);
  return Number(res.body.balance);
}

async function openWorkOrderPage(page: Page, wo: WorkOrderDto) {
  await page.goto(`/work-orders/${wo.id}`);
  await expect(page.locator('h1', { hasText: wo.number })).toBeVisible({ timeout: 20_000 });
}

/** Вікно оплати (ClientPaymentModal): спосіб спеку — його каса за замовчуванням. */
async function confirmPayment(page: Page, title: string | RegExp, amount?: number) {
  const dialog = page.getByRole('dialog', { name: title });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByLabel('Метод оплати').selectOption(ctx.methodCode);
  await expect(dialog.getByLabel(/^Каса/)).toHaveValue(ctx.registerId);
  if (amount !== undefined) await dialog.getByLabel('Сума, ₴').fill(String(amount));
  await dialog.getByRole('button', { name: 'Підтвердити оплату' }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
}

test.describe('Рахунок наряду іншому платнику (страховій)', () => {
  test.beforeAll(async ({ browser }) => {
    const bctx = await browser.newContext({ storageState: 'e2e/.auth/admin.json' });
    const p = await bctx.newPage();
    await p.goto('/work-orders');
    const token = await getToken(p);

    const [currencies, branches, employees] = await Promise.all([
      api(p, token, 'GET', '/currencies'),
      api(p, token, 'GET', '/branches'),
      api(p, token, 'GET', '/employees?limit=1&role=MECHANIC&sortBy=createdAt&sortDir=asc'),
    ]);
    const uah = listOf<{ id: string; code: string }>(currencies.body).find(c => c.code === 'UAH');
    ctx.branchId = listOf<{ id: string }>(branches.body)[0]?.id ?? '';
    ctx.employeeId = listOf<{ id: string }>(employees.body)[0]?.id ?? '';
    expect(ctx.branchId && ctx.employeeId && uah?.id, 'філія, механік, гривня').toBeTruthy();

    const reg = await api<{ id: string }>(p, token, 'POST', '/cash-registers', {
      name: `000 E2E Каса страхова ${stamp}`,
      currencyId: uah!.id,
      branchId: ctx.branchId,
    });
    expect(reg.status, `каса: ${JSON.stringify(reg.body)}`).toBe(201);
    ctx.registerId = reg.body.id;
    const method = await api<{ id: string }>(p, token, 'POST', '/payment-methods', {
      code: ctx.methodCode,
      name: `000 E2E Оплата страхова ${stamp}`,
      sortOrder: 999,
      requiresFiscal: false,
      defaultSourceType: 'CASH_REGISTER',
      defaultCashRegisterId: ctx.registerId,
    });
    expect(method.status, `спосіб оплати: ${JSON.stringify(method.body)}`).toBe(201);
    ctx.methodId = method.body.id;

    // Страхова — клієнт (BR-CP-001: рахунок виставляється клієнту).
    const [client, insurer] = await Promise.all([
      api<{ id: string }>(p, token, 'POST', '/counterparties', {
        type: 'CLIENT',
        companyName: CUSTOMER,
      }),
      api<{ id: string }>(p, token, 'POST', '/counterparties', {
        type: 'CLIENT',
        companyName: INSURER,
      }),
    ]);
    expect(client.status, `замовник: ${JSON.stringify(client.body)}`).toBe(201);
    expect(insurer.status, `страхова: ${JSON.stringify(insurer.body)}`).toBe(201);
    ctx.clientId = client.body.id;
    ctx.insurerId = insurer.body.id;
    const garage = await api<{ id: string }>(
      p,
      token,
      'POST',
      `/counterparties/${ctx.clientId}/garages`,
      { name: '000 E2E гараж' },
    );
    expect(garage.status, `гараж: ${JSON.stringify(garage.body)}`).toBe(201);
    ctx.garageId = garage.body.id;
    const vehicle = await api<{ id: string }>(p, token, 'POST', '/vehicles', {
      customerGarageId: ctx.garageId,
      ...(await ensureVehicleModel(
        (m, url, data) => api(p, token, m, url, data),
        'Toyota',
        'Corolla',
      )),
      licensePlate: `TP${String(stamp).slice(-6)}`,
    });
    expect(vehicle.status, `авто: ${JSON.stringify(vehicle.body)}`).toBe(201);
    ctx.vehicleId = vehicle.body.id;

    const category = await api<{ id: string }>(p, token, 'POST', '/work-categories', {
      name: `000 E2E страхова ${stamp}`,
    });
    expect(category.status, `категорія робіт: ${JSON.stringify(category.body)}`).toBe(201);
    ctx.categoryId = category.body.id;
    const work = await api<{ id: string }>(p, token, 'POST', '/works', {
      categoryId: ctx.categoryId,
      name: `000 E2E робота страхова ${stamp}`,
      normoHours: 1,
      price: 1000,
    });
    expect(work.status, `робота: ${JSON.stringify(work.body)}`).toBe(201);
    ctx.workId = work.body.id;

    const wo = await api<WorkOrderDto>(p, token, 'POST', '/work-orders', {
      counterpartyId: ctx.clientId,
      branchId: ctx.branchId,
      vehicleId: ctx.vehicleId,
      description: `000 E2E страхова ${stamp}`,
    });
    expect(wo.status, `наряд: ${JSON.stringify(wo.body)}`).toBe(201);
    ctx.woId = wo.body.id;
    const line = await api(p, token, 'POST', `/work-orders/${ctx.woId}/lines`, {
      workId: ctx.workId,
      employeeId: ctx.employeeId,
      normoHours: 1,
      price: 1000,
    });
    expect(line.status, `рядок роботи: ${JSON.stringify(line.body)}`).toBe(201);
    for (const status of ['ESTIMATE', 'APPROVED', 'IN_PROGRESS', 'COMPLETED']) {
      const res = await api(p, token, 'POST', `/work-orders/${ctx.woId}/transition`, { status });
      expect(res.status, `перехід у ${status}: ${JSON.stringify(res.body)}`).toBe(200);
    }
    await bctx.close();
  });

  test.afterAll(async ({ browser }) => {
    const bctx = await browser.newContext({ storageState: 'e2e/.auth/admin.json' });
    const p = await bctx.newPage();
    await p.goto('/work-orders');
    const token = await getToken(p);
    const removed = async (path: string) => {
      const res = await api(p, token, 'DELETE', path);
      expect.soft(res.status, `прибирання ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    };
    if (ctx.methodId) await removed(`/payment-methods/${ctx.methodId}`);
    if (ctx.workId) await removed(`/works/${ctx.workId}`);
    if (ctx.categoryId) await removed(`/work-categories/${ctx.categoryId}`);
    // Каса спеку отримує оплату — без обнулення позначити її на видалення не можна (BR-CASH-035).
    if (ctx.registerId) {
      const del = await emptyAndDeleteCashRegister(
        (m, path, b) => apiCall(p, token, m, path, b),
        ctx.registerId,
      );
      expect.soft(del.status, `прибирання каси: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
    await bctx.close();
  });

  // guards: BR-INV-029, BR-INV-031, BR-SETL-017
  test('страховій — частина наряду: «Рахунок іншому платнику…» → «Виставити» → борг на страховій', async ({
    page,
  }) => {
    await page.goto('/work-orders');
    const token = await getToken(page);
    const wo = await getWo(page, token);
    expect(wo.status).toBe('COMPLETED');
    expect(wo.totalAmount).toBeGreaterThan(INSURED);
    ctx.total = wo.totalAmount;

    await openWorkOrderPage(page, wo);
    await page.getByRole('button', { name: 'Рахунок іншому платнику…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Рахунок іншому платнику' });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('combobox', { name: 'Платник' }).fill(INSURER);
    await page.getByText(INSURER, { exact: true }).click();
    await dialog.getByLabel('Сума').fill(String(INSURED));
    await dialog.getByRole('button', { name: 'Створити рахунок' }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    const list = page.getByTestId('third-party-invoices');
    await expect(list).toContainText(INSURER, { timeout: 15_000 });
    await expect(list).toContainText('Чернетка');
    await expect(list).toContainText(money(INSURED));
    // Чернетка борг не переносить (BR-INV-031).
    expect(await balance(page, token, ctx.insurerId)).toBe(0);

    await list.getByRole('button', { name: 'Виставити' }).click();
    await expect(list).toContainText('Надіслано', { timeout: 15_000 });
    await expect(list.getByRole('button', { name: 'Виставити' })).toHaveCount(0);
    await expect(page.getByTestId('payer-shares')).toContainText(
      `Іншим платникам: ${money(INSURED)} ₴ · Замовнику (франшиза): ${money(ctx.total - INSURED)} ₴`,
    );

    // BR-SETL-017: борг наряду в частині страхової — на страховій, у замовника — франшиза.
    await expect.poll(() => balance(page, token, ctx.insurerId), { timeout: 10_000 }).toBe(INSURED);
    expect(await balance(page, token, ctx.clientId)).toBeCloseTo(ctx.total - INSURED, 2);
    await page.screenshot({
      path: test.info().outputPath('tp_third_party_issued.png'),
      fullPage: true,
    });
  });

  // guards: BR-INV-029
  test('«Рахунок замовнику» — на франшизу (сума наряду мінус виставлене страховій)', async ({
    page,
  }) => {
    expect(ctx.woId).toBeTruthy();
    await page.goto('/work-orders');
    const token = await getToken(page);
    const wo = await getWo(page, token);

    await openWorkOrderPage(page, wo);
    await page.getByRole('button', { name: 'Рахунок замовнику' }).click();
    await expect(page.getByText(/^Рахунок № \S+$/)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Замовник', { exact: true })).toBeVisible();

    const all = await api<{
      items: Array<{ isThirdParty: boolean; amount: number; counterpartyId: string }>;
    }>(page, token, 'GET', `/invoices/from-work-order/${ctx.woId}/all`);
    expect(all.status).toBe(200);
    const customerInvoice = all.body.items.find(i => !i.isThirdParty);
    expect(customerInvoice?.counterpartyId).toBe(ctx.clientId);
    expect(customerInvoice?.amount).toBeCloseTo(ctx.total - INSURED, 2);
    // Рахунок замовнику боргу не дублює: баланси ті самі.
    expect(await balance(page, token, ctx.clientId)).toBeCloseTo(ctx.total - INSURED, 2);
    expect(await balance(page, token, ctx.insurerId)).toBe(INSURED);
  });

  // guards: BR-PAY-034
  test('дві оплати — страхова за своїм рахунком, замовник франшизу → наряд «Оплачено», баланси 0', async ({
    page,
  }) => {
    expect(ctx.woId).toBeTruthy();
    await page.goto('/work-orders');
    const token = await getToken(page);
    const wo = await getWo(page, token);
    await openWorkOrderPage(page, wo);

    const list = page.getByTestId('third-party-invoices');
    await list.getByRole('button', { name: 'Оплатити' }).click();
    await confirmPayment(page, /^Оплата рахунку № /, INSURED);
    await expect(list).toContainText('Оплачено', { timeout: 15_000 });
    await expect.poll(() => balance(page, token, ctx.insurerId), { timeout: 10_000 }).toBe(0);
    const half = await getWo(page, token);
    expect(half.paidAmount).toBe(INSURED);
    expect(half.status, 'франшизу ще не сплачено').not.toBe('PAID');

    // Сплачений рахунок страхової «Оплатити» вже не має — лишилась кнопка шапки (оплата замовника).
    await page.getByRole('button', { name: 'Оплатити', exact: true }).click();
    // Порожня сума — несплачена частка замовника (франшиза).
    await confirmPayment(page, /Оплата наряду|Оплата рахунку/);

    await expect
      .poll(async () => (await getWo(page, token)).status, { timeout: 15_000 })
      .toBe('PAID');
    const paid = await getWo(page, token);
    expect(paid.paidAmount).toBeCloseTo(ctx.total, 2);
    expect(await balance(page, token, ctx.clientId)).toBe(0);
    expect(await balance(page, token, ctx.insurerId)).toBe(0);
    await expect(page.locator('h1', { hasText: wo.number }).locator('..')).toContainText(
      'Оплачено',
      { timeout: 15_000 },
    );
    await page.screenshot({ path: test.info().outputPath('tp_paid.png'), fullPage: true });
  });
});

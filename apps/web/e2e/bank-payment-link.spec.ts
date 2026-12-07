import { test, expect, type Page } from '@playwright/test';
import { rowBodyCell, rowMenuButton } from './row-click';
import { apiCall, apiRequest, getToken } from './api-helpers';

test.use({ storageState: 'e2e/.auth/admin.json' });
test.describe.configure({ mode: 'serial' });

/**
 * Рядок виписки підтверджує НАЯВНІ оплати клієнтів (BR-BANK-050, TECH-DEBT (б) №32 етап 2) і
 * походження оплати з рядка (BR-PAY-037), через браузер:
 *  1. рахунок клієнта створено вікном «Новий рахунок», «Надіслано»; дві оплати карткою на банківський
 *     рахунок (1000 і 600) — вікном оплати рахунку; вхідний платіж еквайра 1570 внесено вікном «Новий
 *     платіж» без рознесення; «Рознести» → «Наявні оплати» → обидві оплати, комісія 30 → стаття
 *     витрат → рядок «Підтвердження оплат · Оплат: 2 · комісія 30,00 ₴»; у реєстрі оплат — «Звірено з
 *     випискою», борг клієнта не змінився; «Сторнувати» підтвердженої оплати вимкнене з датою рядка
 *     (і сервер відмовляє `err.payment.reversalLinkedBankRow`); «Зняти рознесення» → оплати знову
 *     «Чекає виписки»;
 *  2. оплата, створена з рядка («Новий платіж» → «Оплата послуг» на клієнта), після сторно далі
 *     знаходиться відбором «З виписки», панель каже «повернуто в нерознесені».
 *
 * Передумови через API (інтерфейс їх не дає в межах сценарію): власний гривневий рахунок (наявний з
 * цією назвою або новий — без накопичення), спосіб оплати з цим рахунком за замовчуванням, клієнт,
 * стаття витрат для комісії. Прибирання: рядки виписки (зняти рознесення / сторно → видалити),
 * оплати рахунку — сторно, рахунок — скасувати (видалити можна лише чернетку), спосіб оплати,
 * стаття, клієнт. Сторновані оплати й скасований рахунок лишаються — фінансовий слід.
 */

const uid = Date.now().toString().slice(-6);
const CLIENT = `000 E2E TST-LINK ${uid}`;
const OWN_ACCOUNT = '000 E2E Банк UAH (прив’язка оплат)';
const METHOD_CODE = `link_e2e_${uid}`;
const METHOD_NAME = `000 E2E TST-LINK Картка ${uid}`;
const FEE_CATEGORY = `000 E2E TST-LINK Комісія ${uid}`;
const PACK_PURPOSE = `000 E2E TST-LINK еквайринг ${uid}`;
const FROM_ROW_PURPOSE = `000 E2E TST-LINK з рядка ${uid}`;
const REASON = 'E2E: не той пакет еквайра';

const state: {
  token?: string;
  accountId?: string;
  methodId?: string;
  categoryId?: string;
  cpId?: string;
  invoice?: { id: string; number: string };
  paymentIds: string[];
  packTxId?: string;
  fromRowTxId?: string;
  fromRowPaymentId?: string;
} = { paymentIds: [] };

const api = async <T = unknown>(page: Page, method: string, path: string, body?: unknown) =>
  apiCall<T>(page, state.token ?? (await getToken(page)), method, path, body);

const balance = async (page: Page) =>
  Number(
    (await api<{ balance?: number | string }>(page, 'GET', `/counterparties/${state.cpId}/balance`))
      .body.balance ?? 0,
  );

interface PaymentDto {
  id: string;
  reversedAt: string | null;
  settledBankTransactionId?: string | null;
  fromBankTransactionId?: string | null;
}

const getPayment = async (page: Page, id: string) =>
  (await api<{ items: PaymentDto[] }>(page, 'GET', `/payments?id=${id}`)).body.items[0];

/** Вікно оплати рахунку (бокова панель списку «Оплатити»): спосіб спеку, сума, «Підтвердити». */
async function payInvoice(page: Page, amount: string): Promise<string> {
  const inv = state.invoice!;
  await page.goto('/invoices');
  await expect(page.locator('h1:has-text("Рахунки")')).toBeVisible({ timeout: 20_000 });
  await page.locator('input[placeholder*="Пошук"]').first().fill(inv.number);
  const row = page.locator(`table tbody tr:has-text("${inv.number}")`).first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await rowBodyCell(row).click();
  const payBtn = page.getByRole('button', { name: 'Оплатити' }).first();
  await expect(payBtn).toBeVisible({ timeout: 15_000 });
  await payBtn.click();
  const dialog = page.getByRole('dialog', { name: `Реєстрація оплати по рахунку ${inv.number}` });
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByLabel('Метод оплати').selectOption(METHOD_CODE);
  await expect(dialog.getByLabel(/^Рахунок/)).toHaveValue(state.accountId!);
  await dialog.getByLabel(/^Сума/).fill(amount);
  const posted = page.waitForResponse(
    r => r.request().method() === 'POST' && /\/payments$/.test(new URL(r.url()).pathname),
  );
  await dialog.getByRole('button', { name: 'Підтвердити оплату' }).click();
  const res = await posted;
  expect(res.status(), `оплату ${amount} прийнято`).toBe(201);
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  return ((await res.json()) as { id: string }).id;
}

/** «Новий платіж» на вкладці вхідних: рахунок спеку, сума, призначення; рознесення — за потреби. */
async function createIncoming(
  page: Page,
  amount: string,
  purpose: string,
  allocate?: { type: string; client: string },
): Promise<{ id: string; paymentId: string | null }> {
  await page.goto('/bank-statements?direction=IN');
  await expect(page.locator('h1:has-text("Банківські платежі")')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Новий платіж' }).click();
  const create = page.getByRole('dialog', { name: 'Новий банківський платіж' });
  await expect(create).toBeVisible({ timeout: 8_000 });
  await create.getByLabel(/Банківський рахунок/).selectOption(state.accountId!);
  await create.getByLabel(/^Сума/).fill(amount);
  await create.getByLabel('Призначення платежу').fill(purpose);
  if (allocate) {
    await create.getByLabel('Рознести як').selectOption(allocate.type);
    await create.getByRole('button', { name: 'Обрати' }).first().click();
    const picker = page.getByRole('dialog', { name: 'Оберіть контрагента' });
    await expect(picker).toBeVisible({ timeout: 8_000 });
    await picker.getByPlaceholder('Пошук...').fill(allocate.client);
    await picker.getByRole('button', { name: new RegExp(allocate.client) }).click();
    await expect(picker).toBeHidden({ timeout: 8_000 });
  }
  const created = page.waitForResponse(
    r => r.url().endsWith('/bank-statements/transactions') && r.request().method() === 'POST',
    { timeout: 15_000 },
  );
  await create
    .getByRole('button', { name: allocate ? 'Внести й рознести' : 'Внести платіж' })
    .click();
  const res = await created;
  expect(res.status(), 'платіж внесено').toBeLessThan(300);
  await expect(create).toBeHidden({ timeout: 8_000 });
  return (await res.json()) as { id: string; paymentId: string | null };
}

/** Рядок платежу за призначенням — після того, як пошук відібрав рівно його. */
async function bankRow(page: Page, purpose: string) {
  await page.getByPlaceholder(/Пошук за контрагентом/).fill(purpose);
  await expect(page.locator('table tbody tr')).toHaveCount(1, { timeout: 15_000 });
  return page.locator('table tbody tr').filter({ hasText: purpose });
}

test.describe('Прив’язка рядка виписки до наявних оплат (BR-BANK-050)', () => {
  test.beforeAll(async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: 'e2e/.auth/admin.json' });
    const page = await ctx.newPage();
    await page.goto('/bank-statements');
    state.token = await getToken(page);

    const accounts = await api<
      { items?: { id: string; name: string }[] } | { id: string; name: string }[]
    >(page, 'GET', '/bank-accounts');
    const list = Array.isArray(accounts.body) ? accounts.body : (accounts.body.items ?? []);
    state.accountId = list.find(a => a.name === OWN_ACCOUNT)?.id;
    if (!state.accountId) {
      const currencies = await api<{ items?: { id: string; code: string }[] }>(
        page,
        'GET',
        '/currencies',
      );
      const curList = Array.isArray(currencies.body)
        ? (currencies.body as { id: string; code: string }[])
        : (currencies.body.items ?? []);
      const acc = await api<{ id: string }>(page, 'POST', '/bank-accounts', {
        name: OWN_ACCOUNT,
        ibanUA: `UA${String(Date.now()).slice(-9).padStart(27, '0')}`,
        currencyId: curList.find(c => c.code === 'UAH')?.id,
      });
      expect(acc.status, `рахунок: ${JSON.stringify(acc.body)}`).toBe(201);
      state.accountId = acc.body.id;
    }

    const method = await api<{ id: string }>(page, 'POST', '/payment-methods', {
      code: METHOD_CODE,
      name: METHOD_NAME,
      sortOrder: 999,
      requiresFiscal: false,
      defaultSourceType: 'BANK_ACCOUNT',
      defaultBankAccountId: state.accountId,
    });
    expect(method.status, `спосіб оплати: ${JSON.stringify(method.body)}`).toBe(201);
    state.methodId = method.body.id;

    const category = await api<{ id: string }>(page, 'POST', '/expense-categories', {
      name: FEE_CATEGORY,
      type: 'EXPENSE',
    });
    expect(category.status, `стаття: ${JSON.stringify(category.body)}`).toBe(201);
    state.categoryId = category.body.id;

    const cp = await api<{ id: string }>(page, 'POST', '/counterparties', {
      type: 'CLIENT',
      companyName: CLIENT,
    });
    expect(cp.status, `клієнт: ${JSON.stringify(cp.body)}`).toBe(201);
    state.cpId = cp.body.id;
    await ctx.close();
  });

  test.afterAll(async ({ request }) => {
    const token = state.token;
    if (!token) return;
    const call = <T = unknown>(method: string, path: string, body?: unknown) =>
      apiRequest<T>(request, token, method, path, body);

    // Рядок пакета: рознесений (тест упав посередині) — зняти рознесення, тоді видалити.
    if (state.packTxId) {
      const rows = await call<{ items: { id: string; status: string }[] }>(
        'GET',
        `/bank-statements/transactions?q=${encodeURIComponent(PACK_PURPOSE)}&limit=5`,
      );
      if (rows.body?.items?.find(i => i.id === state.packTxId)?.status === 'MATCHED') {
        const un = await call(
          'POST',
          `/bank-statements/transactions/${state.packTxId}/unreconcile`,
          {
            reason: 'E2E: прибирання',
          },
        );
        expect
          .soft(un.status, `зняти рознесення пакета: ${JSON.stringify(un.body)}`)
          .toBeLessThan(300);
      }
      const del = await call('DELETE', `/bank-statements/transactions/${state.packTxId}`);
      expect.soft(del.status, `DELETE рядка пакета: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
    // Оплати рахунку — сторно (вже відв'язані), щоб рахунок можна було скасувати.
    for (const id of state.paymentIds) {
      const p = await call<{ items: PaymentDto[] }>('GET', `/payments?id=${id}`);
      if (p.body?.items?.[0]?.reversedAt) continue;
      const rev = await call('POST', `/payments/${id}/reverse`, { reason: 'E2E: прибирання' });
      expect.soft(rev.status, `сторно оплати: ${JSON.stringify(rev.body)}`).toBeLessThan(300);
    }
    if (state.invoice) {
      const tr = await call('POST', `/invoices/${state.invoice.id}/transition`, {
        status: 'CANCELLED',
      });
      // Видалити можна лише чернетку: скасований рахунок з оплатами лишається, як і їх сторно.
      expect.soft(tr.status, `скасування рахунку: ${JSON.stringify(tr.body)}`).toBeLessThan(300);
    }
    // Рядок, з якого створено оплату: сторно (якщо тест упав до нього) → видалити.
    if (state.fromRowTxId) {
      if (state.fromRowPaymentId) {
        const p = await call<{ items: PaymentDto[] }>(
          'GET',
          `/payments?id=${state.fromRowPaymentId}`,
        );
        if (p.body?.items?.[0] && !p.body.items[0].reversedAt) {
          const rev = await call('POST', `/payments/${state.fromRowPaymentId}/reverse`, {
            reason: 'E2E: прибирання',
          });
          expect
            .soft(rev.status, `сторно оплати рядка: ${JSON.stringify(rev.body)}`)
            .toBeLessThan(300);
        }
      }
      const del = await call('DELETE', `/bank-statements/transactions/${state.fromRowTxId}`);
      expect.soft(del.status, `DELETE рядка: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
    if (state.methodId) {
      const del = await call('DELETE', `/payment-methods/${state.methodId}`);
      expect.soft(del.status, 'DELETE способу оплати').toBeLessThan(300);
    }
    if (state.categoryId) {
      const del = await call('DELETE', `/expense-categories/${state.categoryId}`);
      expect.soft(del.status, `DELETE статті: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
    if (state.cpId) {
      const del = await call('DELETE', `/counterparties/${state.cpId}`);
      expect.soft(del.status, `DELETE клієнта: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
  });

  // guards: BR-BANK-050, BR-BANK-052, BR-PAY-024, BR-PAY-036, BR-BANK-039
  test('пакет еквайра: дві оплати рахунку + комісія → «Наявні оплати» → звірено; сторно заборонене; зняти рознесення', async ({
    page,
  }) => {
    test.setTimeout(300_000);

    // ── Рахунок клієнта: «Новий рахунок» → рядок 1600 → «Надіслано» ──────────
    await page.goto('/invoices');
    await expect(page.locator('h1:has-text("Рахунки")')).toBeVisible({ timeout: 20_000 });
    await page
      .getByRole('button', { name: /^Рахунок$/ })
      .first()
      .click();
    const modal = page.getByRole('dialog').filter({ hasText: 'Новий рахунок' });
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await modal.locator('button[aria-label="Обрати"]').first().click();
    const picker = page
      .getByRole('dialog')
      .filter({ has: page.getByPlaceholder("Ім'я, телефон, компанія...") })
      .first();
    await picker.getByPlaceholder("Ім'я, телефон, компанія...").fill(CLIENT);
    await picker.locator('button.w-full.text-left', { hasText: CLIENT }).first().click();
    await expect(picker).toBeHidden({ timeout: 5_000 });
    await modal.getByRole('button', { name: 'Додати', exact: true }).click();
    await modal.getByPlaceholder('Опис позиції…').fill(`000 E2E TST-LINK послуги ${uid}`);
    await modal.getByPlaceholder('0.00').first().fill('1600');
    await modal.locator('button:has(svg.lucide-plus)').last().click();
    const created = page.waitForResponse(
      r => r.request().method() === 'POST' && /\/invoices$/.test(new URL(r.url()).pathname),
    );
    await modal.getByRole('button', { name: 'Створити рахунок' }).click();
    const inv = (await (await created).json()) as { id: string; number: string };
    state.invoice = { id: inv.id, number: inv.number };
    await expect(modal).toBeHidden({ timeout: 15_000 });

    await page.goto(`/invoices?open=${inv.id}`);
    const card = page.getByRole('dialog').filter({ hasText: inv.number });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card
      .getByRole('button', { name: /Надіслано/ })
      .first()
      .click();
    await expect(card.getByRole('button', { name: /Оплачено/ }).first()).toBeVisible({
      timeout: 10_000,
    });

    // ── Дві оплати карткою на банківський рахунок (термінал): 1000 і 600 ────
    state.paymentIds.push(await payInvoice(page, '1000'));
    state.paymentIds.push(await payInvoice(page, '600'));
    const debtBefore = await balance(page);

    // ── Банк зарахував пакет за вирахуванням комісії: 1570 ─────────────────
    const pack = await createIncoming(page, '1570', PACK_PURPOSE);
    state.packTxId = pack.id;
    const row = await bankRow(page, PACK_PURPOSE);
    await expect(row).toContainText('Не рознесено');
    await row.getByRole('button', { name: 'Рознести' }).click();

    const match = page.getByRole('dialog', { name: 'Рознести платіж' });
    await expect(match).toBeVisible({ timeout: 10_000 });
    await match.getByRole('button', { name: 'Наявні оплати' }).click();
    await match.getByLabel('Пошук: клієнт, рахунок, наряд').fill(CLIENT);
    const candidates = match.locator('fieldset label');
    await expect(candidates).toHaveCount(2, { timeout: 15_000 });
    await candidates.nth(0).getByRole('checkbox').check();
    await candidates.nth(1).getByRole('checkbox').check();
    const summary = match.getByRole('status');
    await expect(summary).toContainText(/Вибрано 2: 1\s600,00 ₴ · платіж: 1\s570,00 ₴/);
    await expect(summary).toContainText(/Комісія: 30,00 ₴ \(1,9\s?%\)/);

    // Комісія без статті — запиту немає, помилка біля поля.
    await match.getByRole('button', { name: 'Рознести', exact: true }).click();
    await expect(match.getByText(/Оберіть статтю витрат для комісії 30,00 ₴/)).toBeVisible();
    const category = match.getByLabel(/Стаття витрат для комісії/);
    await expect(category.locator('option', { hasText: FEE_CATEGORY })).toHaveCount(1, {
      timeout: 10_000,
    });
    await category.selectOption({ label: FEE_CATEGORY });
    await match.screenshot({ path: test.info().outputPath('link_match_modal.png') });
    const linked = page.waitForResponse(
      r => r.url().endsWith(`/transactions/${pack.id}/match`) && r.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await match.getByRole('button', { name: 'Рознести', exact: true }).click();
    expect((await linked).status(), 'оплати підтверджено').toBeLessThan(300);
    await expect(match).toBeHidden({ timeout: 10_000 });

    await expect(row).toContainText('Рознесено', { timeout: 15_000 });
    await expect(row).toContainText('Підтвердження оплат');
    await expect(row).toContainText(/Оплат: 2 · комісія 30,00 ₴/);
    await page.screenshot({ path: test.info().outputPath('link_bank_row.png') });

    // Нових оплат не з'явилось, борг клієнта не змінився (оплати вже були проведені).
    expect(await balance(page)).toBeCloseTo(debtBefore, 2);
    for (const id of state.paymentIds) {
      expect((await getPayment(page, id))?.settledBankTransactionId).toBe(pack.id);
    }

    // ── Реєстр оплат: «Звірено з випискою»; сторно підтвердженої — вимкнене ─
    await page.goto('/payments');
    await expect(page.locator('h1:has-text("Оплати клієнтів")')).toBeVisible({ timeout: 20_000 });
    await page.getByPlaceholder(/Номер документа, контрагент/).fill(CLIENT);
    await page
      .getByRole('combobox', { name: 'Звірка з випискою' })
      .selectOption({ label: 'Звірено з випискою' });
    const payRows = page.locator('table tbody tr').filter({ hasText: CLIENT });
    await expect(payRows).toHaveCount(2, { timeout: 15_000 });
    await rowMenuButton(payRows.first()).click();
    const reverseItem = page.getByRole('menuitem', { name: /Сторнувати/ });
    await expect(reverseItem).toHaveAttribute('aria-disabled', 'true');
    await expect(reverseItem).toContainText('Оплату підтверджено рядком виписки від');
    await page.screenshot({ path: test.info().outputPath('link_registry_settled.png') });
    await page.keyboard.press('Escape');
    // Сервер теж відмовляє — з датою рядка (BR-PAY-024, доповнення 2026-12-07).
    const refused = await api<{ message?: string }>(
      page,
      'POST',
      `/payments/${state.paymentIds[0]}/reverse`,
      { reason: 'E2E: спроба сторно' },
    );
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('рядком виписки');

    // ── Зняти рознесення: оплати лишаються, знову «Чекає виписки» ───────────
    await page.goto('/bank-statements?direction=IN');
    const again = await bankRow(page, PACK_PURPOSE);
    await rowMenuButton(again).click();
    await page.getByRole('menuitem', { name: 'Зняти рознесення' }).click();
    const unrec = page.getByRole('dialog', { name: 'Зняти рознесення' });
    await expect(unrec).toBeVisible({ timeout: 10_000 });
    await expect(unrec.getByRole('note')).toContainText('лишаться проведеними');
    await unrec.getByLabel(/Причина/).fill(REASON);
    await unrec.getByRole('button', { name: 'Зняти рознесення' }).click();
    await expect(unrec).toBeHidden({ timeout: 10_000 });
    await expect(again).toContainText('Не рознесено', { timeout: 15_000 });
    for (const id of state.paymentIds) {
      const p = await getPayment(page, id);
      expect(p?.settledBankTransactionId ?? null).toBeNull();
      expect(p?.reversedAt).toBeNull();
    }
    expect(await balance(page)).toBeCloseTo(debtBefore, 2);

    await page.goto('/payments');
    await page.getByPlaceholder(/Номер документа, контрагент/).fill(CLIENT);
    await page
      .getByRole('combobox', { name: 'Звірка з випискою' })
      .selectOption({ label: 'Чекає виписки' });
    await expect(page.locator('table tbody tr').filter({ hasText: CLIENT })).toHaveCount(2, {
      timeout: 15_000,
    });
  });

  // guards: BR-PAY-037, BR-PAY-036
  test('оплата з рядка після сторно — далі «З виписки», панель: «повернуто в нерознесені»', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const tx = await createIncoming(page, '250', FROM_ROW_PURPOSE, {
      type: 'SERVICE',
      client: CLIENT,
    });
    state.fromRowTxId = tx.id;
    state.fromRowPaymentId = tx.paymentId ?? undefined;
    expect(tx.paymentId).toBeTruthy();

    const row = await bankRow(page, FROM_ROW_PURPOSE);
    await rowMenuButton(row).click();
    await page.getByRole('menuitem', { name: 'Сторнувати оплату' }).click();
    const card = page.getByRole('dialog', { name: 'Сторно оплати', exact: true });
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByLabel(/^Причина сторно/).fill(REASON);
    await card.getByRole('button', { name: 'Сторнувати', exact: true }).click();
    const reversed = page.waitForResponse(
      r => /\/payments\/[^/]+\/reverse$/.test(r.url()) && r.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await card.getByRole('button', { name: 'Так, сторнувати' }).click();
    expect((await reversed).status()).toBeLessThan(300);
    await expect(row).toContainText('Не рознесено', { timeout: 15_000 });

    await page.goto('/payments');
    await page.getByPlaceholder(/Номер документа, контрагент/).fill(CLIENT);
    await page.getByRole('combobox', { name: 'Виписка' }).selectOption({ label: 'З виписки' });
    const payRow = page.locator('table tbody tr').filter({ hasText: CLIENT });
    await expect(payRow).toHaveCount(1, { timeout: 15_000 });
    await expect(payRow).toContainText('Сторновано');
    await rowBodyCell(payRow).click();
    await expect(page.getByText(/· повернуто в нерознесені/)).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: test.info().outputPath('link_from_row_released.png') });
    expect((await getPayment(page, tx.paymentId!))?.fromBankTransactionId).toBe(tx.id);
  });
});

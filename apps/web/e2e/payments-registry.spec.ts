import { test, expect, type Page } from '@playwright/test';
import { clickRowMenuItem, rowMenuButton } from './row-click';
import { apiCall, apiRequest, emptyAndDeleteCashRegister, getToken } from './api-helpers';
import {
  createCounterparty,
  createPlainRegister,
  getBalance,
  openCashCard,
  pickInCard,
} from './cash-desk.helpers';

test.use({ storageState: 'e2e/.auth/admin.json' });
test.describe.configure({ mode: 'serial' });

/**
 * Реєстр «Оплати клієнтів» (/payments, BR-PAY-036, рішення власника 2026-12-06), через браузер:
 *  1. рахунок створено й виставлено в картці, оплачено вікном «Оплатити» способом спеку з власним
 *     банківським рахунком → оплата в реєстрі з джерелом «Банк: <рахунок>»; фільтр джерела;
 *  2. «Сторнувати» з реєстру → «Сторновано», борг клієнта й залишок рахунку відновлені;
 *  3. оплата контрагента внесена в касі → у реєстрі «Каса: <каса>», сторно немає, «Відкрити в касі»
 *     веде в касу до первинного рядка з підсвіткою;
 *  4. посилання на оплату (журнал автоматизацій, дзвіночок, стара адреса /payments/<id>) показує
 *     саму оплату; «Показати всі оплати» знімає фільтр.
 *
 * Передумови через API (інтерфейс їх не дає в межах сценарію): клієнт, власний гривневий
 * банківський рахунок (наявний або новий — без накопичення), спосіб оплати з ним за замовчуванням,
 * звичайна каса. Прибирання: якщо тест упав до сторно — сторно оплати й рядка каси маршрутами API;
 * рахунок — «Скасовано» (видалити можна лише чернетку); спосіб, каса, клієнт. Сторновані оплати лишаються — фінансовий
 * слід.
 */

const uid = Date.now().toString().slice(-6);
const CLIENT = `000 E2E TST-REG ${uid}`;
const OWN_ACCOUNT = '000 E2E Банк UAH (реєстр оплат)';
const METHOD_CODE = `reg_e2e_${uid}`;
// «000» на початку: список кас віддає перші 200 за назвою, а в dev-базі сотні старих кас.
const REGISTER = `000 E2E Реєстр оплат каса ${uid}`;
const REASON = 'E2E: оплату з реєстру внесено помилково';

const state: {
  token?: string;
  accountId?: string;
  methodId?: string;
  registerId?: string;
  cpId?: string;
  invoice?: { id: string; number: string };
  bankPaymentId?: string;
  cashOpId?: string;
} = {};

const api = async <T = unknown>(page: Page, method: string, path: string, body?: unknown) =>
  apiCall<T>(page, state.token ?? (await getToken(page)), method, path, body);

const getInvoice = async (page: Page, id: string) =>
  (
    await api<{ status: string; paidAmount: number | string; amount: number | string }>(
      page,
      'GET',
      `/invoices/${id}`,
    )
  ).body;

/** Реєстр, відфільтрований пошуком за клієнтом спеку. */
async function openRegistry(page: Page) {
  await page.goto('/payments');
  await expect(page.getByRole('heading', { name: 'Оплати клієнтів' })).toBeVisible({
    timeout: 20_000,
  });
  // Пошук іде із затримкою (`useDebounce`): спершу приходить список БЕЗ пошуку, і рядок клієнта
  // вже видно; запит із `q` змінює ключ — список на мить порожніє й монтується заново, відкрите меню
  // рядка зникає («element was detached from the DOM» → тайм-аут на `menuitem`). Чекаємо саме
  // відповідь із пошуком, а не перший видимий рядок.
  const searched = page.waitForResponse(r => {
    const url = new URL(r.url());
    return (
      r.request().method() === 'GET' &&
      url.pathname.endsWith('/payments') &&
      url.searchParams.get('q') === CLIENT
    );
  });
  await page.getByPlaceholder('Номер документа, контрагент, примітка…').fill(CLIENT);
  expect((await searched).status(), 'список із пошуком').toBe(200);
}

const registryRow = (page: Page, text: string) =>
  page.locator('table tbody tr').filter({ hasText: CLIENT }).filter({ hasText: text });

test.describe('Реєстр «Оплати клієнтів» (BR-PAY-036)', () => {
  test.beforeAll(async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: 'e2e/.auth/admin.json' });
    const page = await ctx.newPage();
    await page.goto('/cash');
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
      name: `000 E2E TST-REG Банк ${uid}`,
      sortOrder: 999,
      requiresFiscal: false,
      defaultSourceType: 'BANK_ACCOUNT',
      defaultBankAccountId: state.accountId,
    });
    expect(method.status, `спосіб оплати: ${JSON.stringify(method.body)}`).toBe(201);
    state.methodId = method.body.id;

    state.registerId = await createPlainRegister(page, state.token, REGISTER);
    state.cpId = await createCounterparty(page, state.token, 'CLIENT', CLIENT);
    await ctx.close();
  });

  test.afterAll(async ({ request }) => {
    const token = state.token;
    if (!token) return;
    // Тест упав до сторно — оплата ще чинна: сторнуємо маршрутом API, щоб клієнта можна було
    // прибрати.
    if (state.bankPaymentId) {
      const cur = await apiRequest<{ items?: { reversedAt: string | null }[] }>(
        request,
        token,
        'GET',
        `/payments?id=${state.bankPaymentId}`,
      );
      const row = cur.body?.items?.[0];
      if (row && !row.reversedAt) {
        const rev = await apiRequest(
          request,
          token,
          'POST',
          `/payments/${state.bankPaymentId}/reverse`,
          {
            reason: 'E2E: прибирання',
          },
        );
        expect.soft(rev.status, `сторно оплати: ${JSON.stringify(rev.body)}`).toBeLessThan(300);
      }
    }
    if (state.cashOpId && state.registerId) {
      const rev = await apiRequest(
        request,
        token,
        'POST',
        `/cash-registers/${state.registerId}/operations/${state.cashOpId}/reverse`,
        { reason: 'E2E: прибирання' },
      );
      expect.soft(rev.status, `сторно рядка каси: ${JSON.stringify(rev.body)}`).toBeLessThan(300);
    }
    if (state.invoice) {
      const tr = await apiRequest(
        request,
        token,
        'POST',
        `/invoices/${state.invoice.id}/transition`,
        {
          status: 'CANCELLED',
        },
      );
      expect.soft(tr.status, `скасування рахунку: ${JSON.stringify(tr.body)}`).toBeLessThan(300);
    }
    if (state.methodId) {
      const del = await apiRequest(request, token, 'DELETE', `/payment-methods/${state.methodId}`);
      expect.soft(del.status, 'DELETE способу оплати').toBeLessThan(300);
    }
    if (state.registerId) {
      const del = await emptyAndDeleteCashRegister(
        (m, path, b) => apiRequest(request, token, m, path, b),
        state.registerId,
      );
      expect.soft(del.status, `DELETE каси: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
    if (state.cpId) {
      const del = await apiRequest(request, token, 'DELETE', `/counterparties/${state.cpId}`);
      expect.soft(del.status, `DELETE клієнта: ${JSON.stringify(del.body)}`).toBeLessThan(300);
    }
  });

  // guards: BR-PAY-036
  test('оплата рахунку на банківський рахунок → у реєстрі «Банк», фільтр джерела', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await page.goto('/invoices');
    await expect(page.locator('h1:has-text("Рахунки")')).toBeVisible({ timeout: 20_000 });

    // ── Рахунок у картці: клієнт спеку, рядок, «Створити рахунок» ──────
    await page
      .getByRole('button', { name: /^Рахунок$/ })
      .first()
      .click();
    const modal = page.getByRole('dialog').filter({ hasText: 'Новий рахунок' });
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await modal.locator('button[aria-label="Обрати"]').first().click();
    const pickerInput = page.getByPlaceholder("Ім'я, телефон, компанія...");
    const picker = page.getByRole('dialog').filter({ has: pickerInput }).first();
    await pickerInput.fill(CLIENT);
    await picker.locator('button.w-full.text-left').filter({ hasText: CLIENT }).first().click();
    await expect(picker).toBeHidden({ timeout: 10_000 });
    await modal.getByRole('button', { name: 'Додати', exact: true }).click();
    await modal.getByPlaceholder('Опис позиції…').fill('000 E2E реєстр оплат');
    await modal.getByPlaceholder('0.00').first().fill('140');
    await modal.locator('button:has(svg.lucide-plus)').last().click();
    const created = page.waitForResponse(
      r => r.request().method() === 'POST' && /\/invoices$/.test(new URL(r.url()).pathname),
    );
    await modal.getByRole('button', { name: 'Створити рахунок' }).click();
    const invoice = (await (await created).json()) as { id: string; number: string };
    state.invoice = invoice;
    await expect(modal).toBeHidden({ timeout: 15_000 });

    // ── Картка: «▶ Надіслано», «▶ Оплачено» → вікно оплати способом спеку ──────
    await page.goto(`/invoices?open=${invoice.id}`);
    const card = page.getByRole('dialog').filter({ hasText: invoice.number });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card
      .getByRole('button', { name: /Надіслано/ })
      .first()
      .click();
    const payArrow = card.getByRole('button', { name: /Оплачено/ }).first();
    await expect(payArrow).toBeVisible({ timeout: 10_000 });
    await payArrow.click();
    const pay = page.getByRole('dialog', {
      name: `Реєстрація оплати по рахунку ${invoice.number}`,
    });
    await expect(pay).toBeVisible({ timeout: 10_000 });
    await pay.getByLabel('Метод оплати').selectOption(METHOD_CODE);
    await expect(pay.getByLabel(/^Рахунок/)).toHaveValue(state.accountId!);
    const posted = page.waitForResponse(
      r => r.request().method() === 'POST' && /\/payments$/.test(new URL(r.url()).pathname),
    );
    await pay.getByRole('button', { name: 'Підтвердити оплату' }).click();
    const payment = await posted;
    expect(payment.status(), 'оплату прийнято').toBe(201);
    state.bankPaymentId = ((await payment.json()) as { id: string }).id;
    await expect(pay).toBeHidden({ timeout: 10_000 });

    // ── Реєстр: пункт меню, рядок оплати з джерелом «Банк» і документом ──────
    await openRegistry(page);
    await expect(page.locator('a[href^="/payments"]').first()).toBeAttached();
    const row = registryRow(page, invoice.number);
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await expect(row).toContainText(`Банк: ${OWN_ACCOUNT}`);
    await expect(row).toContainText('Чинна');

    // Фільтр джерела: «Каса» ховає банківську оплату, «Банк» повертає.
    const source = page.getByLabel('Джерело', { exact: true });
    await source.selectOption('CASH_REGISTER');
    await expect(row).toHaveCount(0, { timeout: 15_000 });
    await source.selectOption('BANK_ACCOUNT');
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await page.screenshot({ path: test.info().outputPath('reg_bank_row.png') });
  });

  // guards: BR-PAY-036, BR-PAY-024
  test('«Сторнувати» з реєстру → «Сторновано», борг і залишок рахунку відновлено', async ({
    page,
  }) => {
    expect(state.invoice, 'попередній тест мав оплатити рахунок').toBeTruthy();
    const invoice = state.invoice!;
    await openRegistry(page);
    const before = await getBalance(page, state.token!, state.cpId!);
    const row = registryRow(page, invoice.number);
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await clickRowMenuItem(page, row, 'Сторнувати');

    const dialog = page.getByRole('dialog', { name: 'Сторно оплати', exact: true });
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByLabel(/^Причина сторно/).fill(REASON);
    await dialog.getByRole('button', { name: 'Сторнувати', exact: true }).click();
    const reversed = page.waitForResponse(
      r => /\/payments\/[^/]+\/reverse$/.test(r.url()) && r.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await dialog.getByRole('button', { name: 'Так, сторнувати' }).click();
    expect((await reversed).status(), 'сторно проведено').toBeLessThan(300);
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    // Реєстр перечитано: «Сторновано», дії сторно в рядку більше немає.
    await expect(row).toContainText('Сторновано', { timeout: 15_000 });
    await expect(rowMenuButton(row)).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('reg_reversed_row.png') });

    const inv = await getInvoice(page, invoice.id);
    expect(Number(inv.paidAmount)).toBe(0);
    expect(inv.status).toBe('SENT');
    await expect
      .poll(async () => Math.abs((await getBalance(page, state.token!, state.cpId!)) - before), {
        timeout: 10_000,
        message: 'сторно має повернути борг клієнта на суму оплати',
      })
      .toBeCloseTo(Number(inv.amount), 2);
  });

  // guards: BR-PAY-036
  test('оплата з каси → у реєстрі «Каса» без сторно; «Відкрити в касі» підсвічує рядок', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto('/cash');
    await expect(page.locator('h1:has-text("Каса")')).toBeVisible({ timeout: 20_000 });
    const dialog = await openCashCard(page, state.registerId!, 'Внести');
    await dialog.getByLabel('Привід').selectOption('SALE_PAYMENT');
    await dialog.getByLabel(/^Сума/).fill('77');
    await pickInCard(page, dialog, /^Контрагент/, 'Оберіть клієнта', CLIENT);
    const created = page.waitForResponse(
      r =>
        r.request().method() === 'POST' &&
        new URL(r.url()).pathname.endsWith(`/${state.registerId}/operations`),
    );
    await dialog.getByRole('button', { name: 'Внести', exact: true }).click();
    const op = await created;
    expect(op.status(), 'операцію прийнято').toBe(201);
    state.cashOpId = ((await op.json()) as { id: string }).id;
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    await openRegistry(page);
    const row = registryRow(page, '77,00');
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await expect(row).toContainText(`Каса: ${REGISTER}`);

    // Касову оплату сторнують лише в касі: у меню рядка — лише перехід.
    await rowMenuButton(row).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem', { name: 'Сторнувати' })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Відкрити в касі', exact: true }).click();

    await expect(page).toHaveURL(
      new RegExp(
        `/cash/?\\?register=${state.registerId}&op=${state.cashOpId}&date=\\d{4}-\\d{2}-\\d{2}`,
      ),
      { timeout: 20_000 },
    );
    const cashRow = page.locator(`#cash-op-${state.cashOpId}`);
    await expect(cashRow).toBeVisible({ timeout: 20_000 });
    await expect(cashRow).toHaveClass(/bg-warning-subtle/);
    await expect(page.locator('select').first()).toHaveValue(state.registerId!);
    // Курсор лишився над рядком після кліку в меню — hover перекрив би підсвітку на знімку.
    await page.mouse.move(0, 0);
    await page.screenshot({ path: test.info().outputPath('reg_cash_jump.png') });
  });

  // guards: BR-PAY-036
  test('посилання на оплату: /payments/<id> → лише ця оплата, «Показати всі оплати»', async ({
    page,
  }) => {
    expect(state.bankPaymentId, 'перший тест мав створити оплату').toBeTruthy();
    await page.goto(`/payments/${state.bankPaymentId}`);
    await expect(page).toHaveURL(new RegExp(`/payments/?\\?open=${state.bankPaymentId}`), {
      timeout: 20_000,
    });
    const banner = page.getByRole('status').filter({ hasText: 'Показано одну оплату' });
    await expect(banner).toBeVisible({ timeout: 15_000 });
    const rows = page.locator('table tbody tr');
    await expect(rows).toHaveCount(1, { timeout: 15_000 });
    await expect(rows.first()).toContainText(CLIENT);

    await banner.getByRole('button', { name: 'Показати всі оплати' }).click();
    await expect(page).not.toHaveURL(/open=/, { timeout: 10_000 });
    await expect(banner).toHaveCount(0);
  });
});

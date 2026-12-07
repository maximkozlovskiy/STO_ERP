// НДІ → «Оплата»: куди надходять кошти способу оплати (каса чи банківський рахунок за
// замовчуванням). До 2026-10-14 ці поля ніде не задавались, тож оплата готівкою з рахунку
// йшла повз касу. Для «Готівки» каса тут — джерело каси у вікні оплати рахунку (BR-PAY-019).

import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { urlStore } from '@/__tests__/url-store';
import { tableRow } from '@/__tests__/row-click-standard';
import { rowMenuItem } from '@/__tests__/row-menu';

// Картка способу — в адресі (`?tab=payments&open=<id>`, TECH-DEBT №25): адреса мусить реагувати.
vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/ndi'),
);

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}));
vi.mock('@/hooks/api/useCash', () => ({
  useCashRegisters: () => ({
    data: [
      { id: 'cr-main', name: 'Каса головна' },
      { id: 'cr-second', name: 'Каса друга' },
    ],
  }),
}));
vi.mock('@/hooks/api/useBankStatements', () => ({
  useBankAccountOptions: () => ({ data: [{ id: 'ba-1', name: 'ПриватБанк' }] }),
}));
vi.mock('@/components/ui/template-picker-modal', () => ({ TemplatePickerModal: () => null }));

import PaymentsTab from '../PaymentsTab';

const CASH = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
  code: 'cash',
  name: 'Готівка',
  isActive: true,
  isSystem: true,
  sortOrder: 1,
  requiresFiscal: false,
  isCash: true,
  defaultSourceType: null,
  defaultCashRegisterId: null,
  defaultBankAccountId: null,
  defaultDestinationName: null,
};
const CARD = {
  ...CASH,
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002',
  code: 'card',
  name: 'Картка',
  isSystem: false,
  isCash: false,
  defaultSourceType: 'BANK_ACCOUNT',
  defaultBankAccountId: 'ba-1',
  defaultDestinationName: 'ПриватБанк',
};
let list: Record<string, unknown>[] = [];

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PaymentsTab />
    </QueryClientProvider>,
  );
}

const patchBody = () => {
  const call = apiFetchMock.mock.calls.find(
    ([, init]) => (init as { method?: string } | undefined)?.method === 'PATCH',
  );
  return call ? (JSON.parse((call[1] as { body: string }).body) as Record<string, unknown>) : null;
};

/** Картка способу — з меню «⋯» рядка (TECH-DEBT №25; до того — олівець у рядку-картці). */
async function openEdit(name: string) {
  urlStore.reset('tab=payments');
  renderTab();
  await screen.findByText(name);
  fireEvent.click(rowMenuItem(tableRow(name), 'Редагувати')!);
  return screen.findByRole('dialog');
}

const destinationSelect = (dialog: HTMLElement) =>
  within(dialog).getByRole('combobox', { name: /Куди надходять кошти/ }) as HTMLSelectElement;
const saveButton = (dialog: HTMLElement) =>
  within(dialog).getByRole('button', { name: 'Зберегти' });

describe('НДІ → способи оплати: куди надходять кошти', () => {
  beforeEach(() => {
    urlStore.reset('tab=payments');
    localStorage.clear();
    list = [CASH, CARD];
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation((path: string, init?: { method?: string; body?: string }) => {
      if (path === '/payment-methods' && !init?.method) return Promise.resolve(list);
      if (init?.method === 'PATCH') {
        const id = path.split('/').pop();
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        const current = list.find(m => m.id === id)!;
        return Promise.resolve({
          ...current,
          ...body,
          defaultDestinationName: body.defaultCashRegisterId === 'cr-main' ? 'Каса головна' : null,
        });
      }
      return Promise.resolve({});
    });
  });

  it('у списку видно, куди надходять кошти кожного способу', async () => {
    renderTab();

    expect(await screen.findByTestId('pm-destination-card')).toHaveTextContent(
      'Банківський рахунок: ПриватБанк',
    );
    expect(screen.getByTestId('pm-destination-cash')).toHaveTextContent('— не вказано —');
  });

  it('тип є, а касу видалено — це видно в списку', async () => {
    list = [
      { ...CASH, defaultSourceType: 'CASH_REGISTER', defaultCashRegisterId: 'cr-gone' },
      CARD,
    ];
    renderTab();

    expect(await screen.findByTestId('pm-destination-cash')).toHaveTextContent(
      'Каса: касу чи рахунок видалено',
    );
  });

  // guards: BR-PAY-019
  it('«Готівці» задають касу: без вибраної каси зберегти не можна; запит несе тип і касу', async () => {
    const dialog = await openEdit('Готівка');

    fireEvent.change(destinationSelect(dialog), { target: { value: 'CASH_REGISTER' } });
    const cash = within(dialog).getByRole('combobox', { name: /^Каса/ }) as HTMLSelectElement;
    expect(cash.value).toBe('');
    expect(saveButton(dialog)).toBeDisabled();
    expect(within(dialog).getByText('Оберіть касу чи рахунок')).toBeInTheDocument();

    fireEvent.change(cash, { target: { value: 'cr-main' } });
    fireEvent.click(saveButton(dialog));

    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(apiFetchMock).toHaveBeenCalledWith(`/payment-methods/${CASH.id}`, expect.anything());
    expect(patchBody()).toEqual({
      requiresFiscal: false,
      defaultSourceType: 'CASH_REGISTER',
      defaultCashRegisterId: 'cr-main',
    });
    expect(await screen.findByTestId('pm-destination-cash')).toHaveTextContent(
      'Каса: Каса головна',
    );
  });

  // guards: BR-PAY-019 — готівка лягає лише в касу (рішення власника 2026-10-14)
  it('«Готівка»: банківського рахунку немає серед варіантів; в іншого способу він є', async () => {
    const values = (dialog: HTMLElement) =>
      Array.from(destinationSelect(dialog).options).map(o => o.value);

    const cashDialog = await openEdit('Готівка');
    expect(values(cashDialog)).toEqual(['', 'CASH_REGISTER']);
    cleanup();

    const cardDialog = await openEdit('Картка');
    expect(values(cardDialog)).toEqual(['', 'CASH_REGISTER', 'BANK_ACCOUNT']);
  });

  // guards: BR-PAY-019 — банківський рахунок «Готівки», збережений до правила
  it('«Готівка» зі старим банківським рахунком: його видно з поясненням, змінити можна на «не вказано»', async () => {
    list = [
      {
        ...CASH,
        defaultSourceType: 'BANK_ACCOUNT',
        defaultBankAccountId: 'ba-1',
        defaultDestinationName: 'ПриватБанк',
      },
      CARD,
    ];
    const dialog = await openEdit('Готівка');
    const select = destinationSelect(dialog);

    // Поле показує збережений тип, а не «— не вказано —»: інакше вибрати «не вказано» браузер
    // не дав би (вибір уже показаної опції change не породжує).
    expect(select.value).toBe('BANK_ACCOUNT');
    const bankOption = Array.from(select.options).find(o => o.value === 'BANK_ACCOUNT')!;
    expect(bankOption.disabled).toBe(true);
    expect(within(dialog).getByText(/лише в касу/)).toBeInTheDocument();
    expect(saveButton(dialog)).toBeEnabled();

    fireEvent.change(select, { target: { value: '' } });
    expect(Array.from(select.options).map(o => o.value)).toEqual(['', 'CASH_REGISTER']);
    fireEvent.click(saveButton(dialog));

    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody()).toEqual({
      requiresFiscal: false,
      defaultSourceType: null,
      defaultCashRegisterId: null,
      defaultBankAccountId: null,
    });
  });

  it('«— не вказано —» знімає призначення: усі три поля null', async () => {
    const dialog = await openEdit('Картка');

    expect(destinationSelect(dialog).value).toBe('BANK_ACCOUNT');
    expect(
      (within(dialog).getByRole('combobox', { name: /^Банківський рахунок/ }) as HTMLSelectElement)
        .value,
    ).toBe('ba-1');
    fireEvent.change(destinationSelect(dialog), { target: { value: '' } });
    fireEvent.click(saveButton(dialog));

    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody()).toMatchObject({
      defaultSourceType: null,
      defaultCashRegisterId: null,
      defaultBankAccountId: null,
    });
  });

  it('призначення не змінювали — запит його не несе (збережена каса могла зникнути)', async () => {
    const dialog = await openEdit('Картка');

    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Фіскальний/ }));
    fireEvent.click(saveButton(dialog));

    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody()).toEqual({ name: 'Картка', requiresFiscal: true });
  });

  // guards: BR-PAY-019 — «готівка» — ознака способу в довіднику, не код `cash`
  it('ознака «Готівка» видна в списку й у картці; увімкнули — запит несе isCash, рахунок недоступний', async () => {
    renderTab();
    expect(await screen.findByText(/^cash · готівка/)).toBeTruthy();
    cleanup();

    const dialog = await openEdit('Картка');
    const cashFlag = within(dialog).getByRole('checkbox', { name: /^Готівка/ }) as HTMLInputElement;
    expect(cashFlag.checked).toBe(false);
    fireEvent.click(cashFlag);
    // Банківський рахунок за замовчуванням тепер суперечить ознаці — поле пояснює чому.
    expect(within(dialog).getByText(/Для готівки кошти надходять лише в касу/)).toBeTruthy();
    fireEvent.change(destinationSelect(dialog), { target: { value: '' } });
    fireEvent.click(saveButton(dialog));

    await waitFor(() => expect(patchBody()).not.toBeNull());
    expect(patchBody()).toMatchObject({ isCash: true, defaultSourceType: null });
  });

  // guards: BR-PAY-019
  it('новий спосіб з ознакою «Готівка» — POST несе isCash: true', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Метод оплати/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Код/), { target: { value: 'cash2' } });
    fireEvent.change(within(dialog).getByLabelText(/^Назва/), { target: { value: 'Каса 2' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^Готівка/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        '/payment-methods',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    const post = apiFetchMock.mock.calls.find(
      ([, i]) => (i as { method?: string })?.method === 'POST',
    )!;
    expect(JSON.parse((post[1] as { body: string }).body)).toMatchObject({
      code: 'CASH2',
      isCash: true,
    });
  });

  // TECH-DEBT (а) 2026-10-30: поле пояснювало суперечність, а «Додати» лишалась активною — сервер давав 400.
  // guards: BR-PAY-019, BR-PAY-031
  it('новий спосіб: «Готівка» + банківський рахунок чи онлайн-код + каса — «Додати» вимкнена', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Метод оплати/ }));
    const dialog = await screen.findByRole('dialog');
    const add = () => within(dialog).getByRole('button', { name: 'Додати' });
    fireEvent.change(within(dialog).getByLabelText(/^Код/), { target: { value: 'card2' } });
    fireEvent.change(within(dialog).getByLabelText(/^Назва/), { target: { value: 'Картка 2' } });
    fireEvent.change(destinationSelect(dialog), { target: { value: 'BANK_ACCOUNT' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: /^Банківський рахунок/ }), {
      target: { value: 'ba-1' },
    });
    expect(add()).toBeEnabled();

    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^Готівка/ }));
    expect(within(dialog).getByText(/Для готівки кошти надходять лише в касу/)).toBeTruthy();
    expect(add()).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /^Готівка/ }));
    expect(add()).toBeEnabled();

    fireEvent.change(destinationSelect(dialog), { target: { value: 'CASH_REGISTER' } });
    fireEvent.change(within(dialog).getByRole('combobox', { name: /^Каса/ }), {
      target: { value: 'cr-main' },
    });
    expect(add()).toBeEnabled();
    fireEvent.change(within(dialog).getByLabelText(/^Код/), { target: { value: 'monobank_qr' } });
    expect(add()).toBeDisabled();
  });

  // Review 2026-11-01: картка наявного способу — «Зберегти» вимкнена, коли суперечність вносить сама
  // правка (сервер відмовляє 400); рядок, збережений до правила, зберігається (тест вище).
  // Мутація: прибрати `editIntroducesConflict` з `disabled` → «Зберегти» активна, червоніє.
  // guards: BR-PAY-019
  it('картка способу з банківським рахунком: увімкнули «Готівку» — «Зберегти» вимкнена', async () => {
    const dialog = await openEdit('Картка');
    const cashFlag = within(dialog).getByRole('checkbox', { name: /^Готівка/ });
    expect(saveButton(dialog)).toBeEnabled();

    fireEvent.click(cashFlag);
    expect(saveButton(dialog)).toBeDisabled();
    fireEvent.click(cashFlag);
    expect(saveButton(dialog)).toBeEnabled();
  });

  // Bug #1010: відмова сервера («лише в касу») лишалась над списком і після успішного збереження.
  // Мутація: прибрати `setError('')` на початку `createPaymentMethod` — текст лишається, червоний.
  it('помилка попередньої спроби зникає після успішного додавання', async () => {
    const REJECT = 'Для готівки кошти надходять лише в касу — оберіть касу';
    let posts = 0;
    const base = apiFetchMock.getMockImplementation()!;
    apiFetchMock.mockImplementation((path: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        posts += 1;
        return posts === 1
          ? Promise.reject(new Error(REJECT))
          : Promise.resolve({
              ...CARD,
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005',
              code: 'CASH2',
              name: 'Каса 2',
              isCash: true,
            });
      }
      return base(path, init);
    });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Метод оплати/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Код/), { target: { value: 'cash2' } });
    fireEvent.change(within(dialog).getByLabelText(/^Назва/), { target: { value: 'Каса 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати' }));
    expect(await screen.findByText(REJECT)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Додати' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(REJECT)).toBeNull();
  });

  // Рішення власника 2026-10-30 (TECH-DEBT (б) №46): QR-оплата приходить від шлюзу на банківський
  // рахунок — каси серед варіантів призначення немає.
  // guards: BR-PAY-031
  it('онлайн-спосіб `monobank_qr`: каси серед варіантів немає; збережену касу видно з поясненням', async () => {
    list = [
      CASH,
      {
        ...CARD,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
        code: 'monobank_qr',
        name: 'MonoPay QR',
        isSystem: true,
      },
      {
        ...CARD,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004',
        code: 'liqpay_qr',
        name: 'LiqPay QR',
        isSystem: true,
        defaultSourceType: 'CASH_REGISTER',
        defaultCashRegisterId: 'cr-main',
        defaultBankAccountId: null,
        defaultDestinationName: 'Каса головна',
      },
    ];
    const dialog = await openEdit('MonoPay QR');
    const values = within(destinationSelect(dialog))
      .getAllByRole('option')
      .map(o => (o as HTMLOptionElement).value);
    expect(values).toEqual(['', 'BANK_ACCOUNT']);
    cleanup();

    const legacy = await openEdit('LiqPay QR');
    const cashOption = within(destinationSelect(legacy)).getByRole('option', {
      name: 'Каса',
    }) as HTMLOptionElement;
    expect(cashOption.disabled).toBe(true);
    expect(
      within(legacy).getByText(/QR\) надходить від шлюзу на банківський рахунок/),
    ).toBeVisible();
  });

  // Рішення власника 2026-10-30 (TECH-DEBT (б) №81): системний `cash` завжди готівковий.
  // guards: BR-PAY-032
  it('системна «Готівка»: прапорець «Готівка» заблокований з поясненням; у «Картки» — ні', async () => {
    const cashDialog = await openEdit('Готівка');
    const cashBox = within(cashDialog).getByRole('checkbox', { name: /Готівка/ });
    expect(cashBox).toBeDisabled();
    expect(within(cashDialog).getByText(/завжди готівковий/)).toBeVisible();
    cleanup();

    const cardDialog = await openEdit('Картка');
    expect(within(cardDialog).getByRole('checkbox', { name: /Готівка/ })).toBeEnabled();
  });

  // Review 2026-10-31: блокується лише збережена ознака. `cash`, з якого її зняли до правила,
  // інакше лишався б «безготівковим» назавжди — прапорець вимкнений, а сервер забороняє лише зняття.
  // guards: BR-PAY-032
  it('системна «Готівка» без ознаки (до правила): прапорець можна поставити, PATCH несе isCash: true', async () => {
    list = [{ ...CASH, isCash: false }, CARD];
    const dialog = await openEdit('Готівка');
    const box = within(dialog).getByRole('checkbox', { name: /Готівка/ });
    expect(box).toBeEnabled();
    fireEvent.click(box);
    fireEvent.click(saveButton(dialog));
    await waitFor(() => expect(patchBody()).toMatchObject({ isCash: true }));
  });
});

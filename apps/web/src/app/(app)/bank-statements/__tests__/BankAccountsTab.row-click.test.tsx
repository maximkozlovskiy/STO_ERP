// «Банківські платежі → Банк. рахунки» — стандарт списку з боковою панеллю (TECH-DEBT №25). До
// цього вкладка була стосом карток-div без панелі. Тепер: клік і Enter по рядку → панель (вимкнена
// — картка рахунку), меню «⋯» = дії панелі («Редагувати» → картка в адресі `?open=<id>`,
// «Видалити»), авто-pull видно в рядку й у панелі.
//
// Мутації: прибрати `open:` у `activate` (NdiDirectoryList) → падає «панель вимкнена: клік
// відкриває картку»; `mergeRow` у `onSaved` → нічого → падає «картка: «Зберегти» шле PATCH».

import { render as rtlRender, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';

/** Вкладка скидає запит рахунків для модалок платежу (React Query) — потрібен клієнт. */
const render = (ui: ReactElement) =>
  rtlRender(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, tableRow, panelShows } from '@/__tests__/row-click-standard';
import { rowMenuItem, rowMenuTrigger } from '@/__tests__/row-menu';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/bank-statements'),
);

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiBlobFetch: vi.fn(),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: vi.fn() }));
const auth = vi.hoisted(() => ({ role: 'OWNER' }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ employee: { role: auth.role } }) }));

import BankAccountsTab from '../BankAccountsTab';

const ACCOUNT = {
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
  orgId: 'org-1',
  name: 'Основний рахунок',
  ibanUA: 'UA213223130000026007233566001',
  currencyId: 'c-uah',
  currencyCode: 'UAH',
  bankName: 'ПриватБанк',
  branchId: null,
  branchName: null,
  mfo: '305299',
  edrpou: null,
  bankAddress: null,
  autoPullEnabled: true,
  provider: 'privat24',
  lastPulledAt: null,
  createdAt: '2026-11-01T08:00:00.000Z',
  updatedAt: '2026-11-01T08:00:00.000Z',
};
const RESERVE = {
  ...ACCOUNT,
  id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2',
  name: 'Резервний',
  ibanUA: 'UA999999999999999999999999999',
  autoPullEnabled: false,
  provider: null,
};

beforeEach(() => {
  auth.role = 'OWNER';
  urlStore.reset('tab=accounts');
  localStorage.clear();
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(
    (path: string, init?: { method?: string; body?: string }): Promise<unknown> => {
      if (init?.method === 'DELETE') return Promise.resolve(undefined);
      if (init?.method === 'PATCH')
        return Promise.resolve({ ...ACCOUNT, ...(JSON.parse(init.body ?? '{}') as object) });
      if (path === '/bank-accounts') return Promise.resolve({ items: [ACCOUNT, RESERVE] });
      if (path === '/currencies')
        return Promise.resolve({ items: [{ id: 'c-uah', code: 'UAH', name: 'Гривня' }] });
      if (path === '/bank-statement-providers')
        return Promise.resolve([{ code: 'privat24', name: 'Приват24' }]);
      return Promise.resolve([]);
    },
  );
});

const cardOpen = () =>
  screen.queryAllByRole('dialog').some(d => (d.textContent ?? '').includes('Редагувати рахунок'));

const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

describe('Банк. рахунки — стандарт списку з боковою панеллю', () => {
  itFollowsRowClickStandard({
    renderPage: () => render(<BankAccountsTab />),
    panelKey: 'bank-accounts',
    rowText: ACCOUNT.name,
    panelTitle: ACCOUNT.name,
    pencil: row => rowMenuItem(row, 'Редагувати')!,
    panelButton: 'Редагувати',
    isCardOpen: cardOpen,
  });

  it('посилання `?tab=accounts&open=<id>` відкриває картку з реквізитами рахунку', async () => {
    urlStore.reset(`tab=accounts&open=${ACCOUNT.id}`);
    render(<BankAccountsTab />);

    await waitFor(() => expect(cardOpen()).toBe(true));
    const dialog = screen.getByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByDisplayValue(ACCOUNT.ibanUA)).toBeInTheDocument(),
    );
  });

  it('панель: IBAN — підзаголовок, авто-pull з людською назвою банку', async () => {
    render(<BankAccountsTab />);
    await screen.findByText(/Авто-pull: Приват24/);

    fireEvent.click(tableRow(ACCOUNT.name));

    await waitFor(() => expect(panelShows(ACCOUNT.name)).toBe(true));
    const panel = panelRoot(ACCOUNT.name);
    expect(within(panel).getAllByText(ACCOUNT.ibanUA).length).toBeGreaterThan(0);
    expect(within(panel).getByText('Приват24')).toBeInTheDocument();
    expect(within(panel).getByText('ПриватБанк')).toBeInTheDocument();
  });

  it('картка: «Зберегти» шле PATCH рахунку, закриває картку, рядок — з новою назвою', async () => {
    urlStore.reset(`tab=accounts&open=${ACCOUNT.id}`);
    render(<BankAccountsTab />);
    await waitFor(() => expect(cardOpen()).toBe(true));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(await within(dialog).findByDisplayValue(ACCOUNT.name), {
      target: { value: 'Основний (новий)' },
    });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        `/bank-accounts/${ACCOUNT.id}`,
        expect.objectContaining({ method: 'PATCH' }),
      ),
    );
    await waitFor(() => expect(new URLSearchParams(urlStore.search).get('open')).toBeNull());
    expect(new URLSearchParams(urlStore.search).get('tab')).toBe('accounts');
    expect(await screen.findByText('Основний (новий)')).toBeInTheDocument();
  });

  it('«Видалити» з меню «⋯»: підтвердження → DELETE, рядок зникає', async () => {
    render(<BankAccountsTab />);
    await screen.findByText(RESERVE.name);

    fireEvent.click(rowMenuItem(tableRow(RESERVE.name), 'Видалити')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Так' }));

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/bank-accounts/${RESERVE.id}`, {
        method: 'DELETE',
      }),
    );
    await waitFor(() => expect(screen.queryByText(RESERVE.name)).not.toBeInTheDocument());
  });

  it('бухгалтер (POST / PATCH / DELETE /bank-accounts — лише OWNER / ADMIN): без «Додати», «⋯» і дій панелі', async () => {
    auth.role = 'ACCOUNTANT';
    render(<BankAccountsTab />);
    await screen.findByText(ACCOUNT.name);
    const row = tableRow(ACCOUNT.name);
    expect(screen.queryByRole('button', { name: 'Додати рахунок' })).not.toBeInTheDocument();
    expect(rowMenuTrigger(row)).toBeNull();

    fireEvent.click(row);
    await waitFor(() => expect(panelShows(ACCOUNT.name)).toBe(true));
    const panel = panelRoot(ACCOUNT.name);
    expect(within(panel).queryByRole('button', { name: 'Редагувати' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Видалити' })).not.toBeInTheDocument();
  });

  it('контроль: власник бачить «Додати» і «⋯» того самого рядка', async () => {
    render(<BankAccountsTab />);
    await screen.findByText(ACCOUNT.name);
    const row = tableRow(ACCOUNT.name);
    expect(screen.getByRole('button', { name: 'Додати рахунок' })).toBeInTheDocument();
    expect(rowMenuTrigger(row)).not.toBeNull();
  });
});

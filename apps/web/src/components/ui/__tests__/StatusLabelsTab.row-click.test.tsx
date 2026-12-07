// Довідник кольорових міток (`StatusLabelsTab`) на обох маршрутах — `/catalog?tab=good-statuses`
// і `/counterparties?tab=statuses` — за стандартом списку з боковою панеллю (TECH-DEBT №25,
// рішення власника 2026-12-07: виняток для довідників скасовано). Клік і Enter по рядку → панель
// (вимкнена — картка), олівець і «Відкрити картку» → картка в адресі (`?open=<id>`), мітка,
// позначена на видалення, — панель і картка лише на перегляд (TECH-DEBT №28). Налаштування списку
// (панель, колонки) в кожного довідника свої: ключ — з `basePath`.
//
// Мутації: прибрати `open:` з activateRow → падає «панель вимкнена: клік відкриває картку»;
// спільний ключ `useListPage` для обох довідників → падає кейс «свій ключ панелі»;
// прибрати `fieldset disabled={readOnly}` → падає «картка лише на перегляд».

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, it, expect, describe, beforeEach } from 'vitest';
import type { ComponentType } from 'react';
import { urlStore } from '@/__tests__/url-store';
import { itFollowsRowClickStandard, tableRow, panelShows } from '@/__tests__/row-click-standard';

vi.mock('next/navigation', async () =>
  (await import('@/__tests__/url-store')).navigationMock('/catalog'),
);

const apiFetchMock = vi.fn();
vi.mock('@/lib/api-client', () => ({
  apiFetch: (...a: unknown[]) => apiFetchMock(...a),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: () => undefined }));

import GoodStatusesTab from '@/app/(app)/catalog/GoodStatusesTab';
import CounterpartyStatusesTab from '@/app/(app)/counterparties/CounterpartyStatusesTab';

const DELETED_AT = '2026-12-01T09:00:00.000Z';
const PROMO_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const NEW_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';

/** Відкрита картка: діалог із цим заголовком і назвою мітки в полі. */
const cardOpen = (title: string, name: string) =>
  screen.queryAllByRole('dialog').some(
    d =>
      (d.textContent ?? '').includes(title) &&
      within(d)
        .queryAllByRole('textbox')
        .some(i => (i as HTMLInputElement).value === name),
  );

const pencil = (row: HTMLElement) =>
  within(row).queryByRole('button', { name: 'Редагувати статус' }) ??
  within(row).getByRole('button', { name: 'Відкрити картку' });

const panelRoot = (title: string) =>
  screen
    .getAllByRole('heading', { level: 2 })
    .find(h => h.textContent === title)!
    .closest<HTMLElement>('.rounded-xl')!;

const isWrite = (init?: { method?: string }) => !!init?.method && init.method !== 'GET';

describe.each<[string, ComponentType, string, string, string, string]>([
  [
    'товарів',
    GoodStatusesTab,
    '/good-statuses',
    'goodCount',
    'Товарів',
    'status-labels-good-statuses',
  ],
  [
    'контрагентів',
    CounterpartyStatusesTab,
    '/counterparty-statuses',
    'counterpartyCount',
    'Контрагентів',
    'status-labels-counterparty-statuses',
  ],
])(
  'Статуси %s — стандарт списку з боковою панеллю',
  (_l, Tab, base, countField, countLabel, panelKey) => {
    const PROMO = {
      id: PROMO_ID,
      name: 'Акція',
      color: '#f59e0b',
      deletedAt: null as string | null,
      createdAt: '2026-11-01T08:00:00.000Z',
      [countField]: 7,
    };
    const NEW = { ...PROMO, id: NEW_ID, name: 'Новинка', [countField]: 0 };
    let statuses = [PROMO, NEW];

    beforeEach(() => {
      urlStore.reset();
      localStorage.clear();
      statuses = [PROMO, NEW];
      apiFetchMock.mockReset();
      apiFetchMock.mockImplementation((_url: string, init?: { method?: string }) =>
        isWrite(init)
          ? Promise.resolve({})
          : Promise.resolve({ items: statuses, total: statuses.length }),
      );
    });

    itFollowsRowClickStandard({
      renderPage: () => render(<Tab />),
      panelKey,
      rowText: 'Акція',
      panelTitle: 'Акція',
      pencil,
      panelButton: 'Відкрити картку',
      isCardOpen: () => cardOpen('Редагувати статус', 'Акція'),
    });

    it('панель: лічильник зі своїм підписом і колір мітки; кількість у рядку — праворуч', async () => {
      render(<Tab />);
      await screen.findByText('Новинка');
      await screen.findByRole('button', { name: 'Сховати бокову панель' });
      const countCell = within(tableRow('Акція')).getByText('7');
      expect(countCell).toHaveClass('text-right', 'tabular-nums');

      fireEvent.click(tableRow('Акція'));

      await waitFor(() => expect(panelShows('Акція')).toBe(true));
      const panel = panelRoot('Акція');
      expect(within(panel).getByText(countLabel)).toBeInTheDocument();
      expect(within(panel).getByText('7')).toBeInTheDocument();
      expect(within(panel).getByText('Колір')).toBeInTheDocument();
    });

    it('`?open=<id>` відкриває картку; «Зберегти» — PATCH мітки й закрита картка', async () => {
      urlStore.reset(`open=${PROMO_ID}`);
      render(<Tab />);
      await waitFor(() => expect(cardOpen('Редагувати статус', 'Акція')).toBe(true));
      const dialog = screen.getByRole('dialog');
      fireEvent.change(within(dialog).getByDisplayValue('Акція'), {
        target: { value: 'Акція 2' },
      });

      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }));

      await waitFor(() =>
        expect(apiFetchMock).toHaveBeenCalledWith(`${base}/${PROMO_ID}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'Акція 2', color: '#f59e0b' }),
        }),
      );
      await waitFor(() => expect(new URLSearchParams(urlStore.search).get('open')).toBeNull());
    });

    it('видалена мітка, панель увімкнена: лише перегляд — «Відновити» замість видалення', async () => {
      statuses = [{ ...PROMO, deletedAt: DELETED_AT }, NEW];
      render(<Tab />);
      await screen.findByText('Акція');
      await screen.findByRole('button', { name: 'Сховати бокову панель' });
      expect(
        within(tableRow('Акція')).queryByRole('button', { name: 'Помітити на видалення' }),
      ).not.toBeInTheDocument();

      fireEvent.click(tableRow('Акція'));

      await waitFor(() => expect(panelShows('Акція')).toBe(true));
      const panel = panelRoot('Акція');
      expect(within(panel).getByTestId('status-label-deleted-banner')).toBeInTheDocument();
      expect(within(panel).queryByText('Помітити на видалення')).not.toBeInTheDocument();

      fireEvent.click(within(panel).getByText('Відновити'));
      await waitFor(() =>
        expect(apiFetchMock).toHaveBeenCalledWith(`${base}/${PROMO_ID}/restore`, {
          method: 'POST',
        }),
      );
    });

    it('видалена мітка, панель вимкнена: картка лише на перегляд — поле вимкнене, без «Зберегти»', async () => {
      statuses = [{ ...PROMO, deletedAt: DELETED_AT }, NEW];
      localStorage.setItem(`sto_detail_panel_${panelKey}`, 'false');
      render(<Tab />);
      await screen.findByText('Акція');
      await screen.findByRole('button', { name: 'Показати бокову панель' });

      fireEvent.click(tableRow('Акція'));

      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText('Статус — перегляд');
      expect(within(dialog).getByTestId('status-label-deleted-banner')).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).not.toBeInTheDocument();
      expect(within(dialog).getByDisplayValue('Акція')).toBeDisabled();
    });

    it('«Помітити на видалення» в панелі: текст підтвердження з кількістю → DELETE', async () => {
      render(<Tab />);
      await screen.findByText('Акція');
      await screen.findByRole('button', { name: 'Сховати бокову панель' });
      fireEvent.click(tableRow('Акція'));
      await waitFor(() => expect(panelShows('Акція')).toBe(true));

      fireEvent.click(within(panelRoot('Акція')).getByText('Помітити на видалення'));
      const confirm = await screen.findByRole('dialog');
      expect(within(confirm).getByText(/призначено 7/)).toBeInTheDocument();
      fireEvent.click(within(confirm).getByRole('button', { name: 'Так' }));

      await waitFor(() =>
        expect(apiFetchMock).toHaveBeenCalledWith(`${base}/${PROMO_ID}`, { method: 'DELETE' }),
      );
    });
  },
);

it('у двох довідників свої налаштування панелі: вимкнена в статусах товарів — увімкнена в контрагентів', async () => {
  urlStore.reset();
  localStorage.clear();
  apiFetchMock.mockReset();
  apiFetchMock.mockResolvedValue({ items: [], total: 0 });
  localStorage.setItem('sto_detail_panel_status-labels-good-statuses', 'false');

  render(<CounterpartyStatusesTab />);

  expect(await screen.findByRole('button', { name: 'Сховати бокову панель' })).toBeInTheDocument();
});

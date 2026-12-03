// Кнопки рядка вкладки статусів — лише іконки, тож назву для читача екрана й підказку дає
// `aria-label` / `title`. Олівець («редагувати») назви не мав ні в старих вкладках товарів і
// контрагентів, ні в спільній `StatusLabelsTab` (tester, 2026-12-03): у дереві доступності —
// безіменна кнопка поруч із «Помітити на видалення».
//
// Мутація: прибрати `aria-label` і `title` з олівця → кейси падають.

import { render, screen, within } from '@testing-library/react';
import { vi, it, expect, describe } from 'vitest';
import type { ComponentType } from 'react';

vi.mock('@/lib/api-client', () => ({
  apiFetch: () =>
    Promise.resolve({
      items: [{ id: 's1', name: 'Акція', color: '#f59e0b', deletedAt: null, goodCount: 0 }],
      total: 1,
    }),
}));
vi.mock('@/lib/ref-cache', () => ({ getCached: () => null, setCache: () => undefined }));

import GoodStatusesTab from '@/app/(app)/catalog/GoodStatusesTab';
import CounterpartyStatusesTab from '@/app/(app)/counterparties/CounterpartyStatusesTab';

describe.each<[string, ComponentType]>([
  ['товарів', GoodStatusesTab],
  ['контрагентів', CounterpartyStatusesTab],
])('вкладка статусів %s — назви кнопок рядка', (_l, Tab) => {
  it('кожна кнопка рядка має доступну назву; олівець — «Редагувати статус»', async () => {
    render(<Tab />);
    const row = (await screen.findByText('Акція')).closest('tr')!;

    expect(within(row).getByRole('button', { name: 'Редагувати статус' })).toBeTruthy();
    for (const b of within(row).getAllByRole('button')) {
      expect(b.getAttribute('aria-label') ?? b.getAttribute('title') ?? b.textContent).toBeTruthy();
    }
  });
});

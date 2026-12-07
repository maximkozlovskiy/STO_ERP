import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Комірка рядка списку для кліку «по рядку» (бічна панель): не чекбокс і не номер документа /
 * ім'я контрагента — клік по номеру відкриває КАРТКУ (UX-огляд 2026-10-29, `DocLink`).
 */
export function rowBodyCell(row: Locator): Locator {
  return row.locator('td:not(:has(input)):not(:has([data-doc-link]))').first();
}

/** Кнопка меню «⋯» рядка (`RowActionsMenu`): сторно й зняття рознесення живуть у ньому. */
export function rowMenuButton(row: Locator): Locator {
  return row.getByRole('button', { name: 'Дії рядка' });
}

/**
 * Відкрити меню «⋯» рядка й вибрати дію. Фонове перечитування списку (щойно відкрита сторінка
 * дочитує дані) перемальовує рядок і закриває відкрите меню — пункт «від'єднується від DOM», і
 * клік чекав його до тайм-ауту тесту (flaky `payments-registry` 2026-12-07). Тому: меню закрилось —
 * відкрити знову й повторити, поки не вийде клік по пункту.
 */
export async function clickRowMenuItem(page: Page, row: Locator, name: string): Promise<void> {
  const menu = page.getByRole('menu');
  await expect(async () => {
    if (!(await menu.isVisible())) await rowMenuButton(row).click();
    await menu.getByRole('menuitem', { name, exact: true }).click({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
}

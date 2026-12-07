'use client';

import { useMemo } from 'react';
import type { ColumnDef } from './useTableColumns';

/** Опис колонки списку з ключем перекладу замість готового підпису. */
export interface TranslatableColumnDef {
  key: string;
  labelKey: string;
  /** `false` — колонка типово прихована (решта видимі). */
  defaultVisible?: boolean;
}

/**
 * Колонки списку з перекладеними підписами для `useListPage` / `useListPageNoBulk`: `labelKey`
 * кожної колонки → `label` через `t` сторінки. Масив стабільний, доки не змінились опис і мова,
 * тож налаштування колонок не перераховуються на кожен рендер.
 *
 *   const columns = useTranslatedColumns(COLUMN_DEFS, t);
 */
export function useTranslatedColumns(
  defs: readonly TranslatableColumnDef[],
  t: (key: string) => string,
): ColumnDef[] {
  return useMemo(() => defs.map(c => ({ ...c, label: t(c.labelKey) })), [defs, t]);
}

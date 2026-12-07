import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./useTableColumns', () => ({
  useTableColumns: () => ({
    visibleColumns: [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
    ],
    orderedColumns: [],
    reorder: vi.fn(),
  }),
}));
vi.mock('./useColumnDrag', () => ({ useColumnDrag: () => ({ dragProps: {} }) }));
vi.mock('./useDetailPanel', () => ({
  useDetailPanel: () => ({ enabled: true, toggle: vi.fn() }),
}));
vi.mock('./useDetailPanelConfig', () => ({
  useDetailPanelConfig: () => ({ config: {}, toggleField: vi.fn(), reset: vi.fn() }),
}));
vi.mock('./useSavedFilters', () => ({
  useSavedFilters: () => ({ saved: [], save: vi.fn(), remove: vi.fn() }),
}));
vi.mock('./useUiFeatures', () => ({
  useUiFeatures: () => ({ toastEnabled: true, bulkActionsEnabled: true }),
}));

import { useListPageNoBulk } from './useListPageNoBulk';
import { useTranslatedColumns } from './useTranslatedColumns';

describe('useListPageNoBulk', () => {
  it('list — без масових дій навіть коли вони увімкнені в налаштуваннях', () => {
    const { result } = renderHook(() => useListPageNoBulk('test', []));
    expect(result.current.features.bulkActionsEnabled).toBe(true);
    expect(result.current.list.features.bulkActionsEnabled).toBe(false);
    expect(result.current.list.features.toastEnabled).toBe(true);
  });

  it('colSpan — колонки даних + колонка дій (без прапорця)', () => {
    const { result } = renderHook(() => useListPageNoBulk('test', []));
    expect(result.current.colSpan).toBe(3);
  });
});

describe('useTranslatedColumns', () => {
  it('підпис — з ключа перекладу; defaultVisible зберігається; масив стабільний', () => {
    const defs = [
      { key: 'a', labelKey: 'cols.a' },
      { key: 'b', labelKey: 'cols.b', defaultVisible: false },
    ] as const;
    const t = (k: string) => `T:${k}`;
    const { result, rerender } = renderHook(() => useTranslatedColumns(defs, t));
    expect(result.current.map(c => [c.key, c.label, c.defaultVisible])).toEqual([
      ['a', 'T:cols.a', undefined],
      ['b', 'T:cols.b', false],
    ]);
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});

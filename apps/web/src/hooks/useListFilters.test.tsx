import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useListFilters, type ListFiltersHost } from './useListFilters';

interface F extends Record<string, unknown> {
  search: string;
  status: string;
}
const EMPTY: F = { search: '', status: '' };

function makeHost() {
  const changeFilter = vi.fn((apply: () => void) => apply());
  const host: ListFiltersHost<F> = {
    changeFilter,
    filterSetter:
      <T,>(set: (value: T) => void) =>
      (value: T) =>
        changeFilter(() => set(value)),
    savedFilters: { save: vi.fn((_name: string, _filters: F) => ({ id: 'p1' })) },
    setActiveSavedFilterId: vi.fn(),
  };
  return host;
}

describe('useListFilters', () => {
  it('setField — нове значення поля через changeFilter (перша сторінка, без подання)', () => {
    const host = makeHost();
    const { result } = renderHook(() => useListFilters(host, EMPTY));
    act(() => result.current.setField('search')('шина'));
    expect(result.current.filters).toEqual({ search: 'шина', status: '' });
    expect(host.changeFilter).toHaveBeenCalledTimes(1);
  });

  it('applyFilter — подання поверх initial і активне подання', () => {
    const host = makeHost();
    const { result } = renderHook(() => useListFilters(host, EMPTY));
    act(() => result.current.setField('status')('active'));
    act(() => result.current.applyFilter({ id: 'v1', filters: { search: 'x' } as F }));
    expect(result.current.filters).toEqual({ search: 'x', status: '' });
    expect(host.setActiveSavedFilterId).toHaveBeenLastCalledWith('v1');
  });

  it('saveFilter — зберігає поточні фільтри й робить подання активним', () => {
    const host = makeHost();
    const { result } = renderHook(() => useListFilters(host, EMPTY));
    act(() => result.current.setField('search')('мастило'));
    act(() => result.current.saveFilter('Моє'));
    expect(host.savedFilters.save).toHaveBeenCalledWith('Моє', { search: 'мастило', status: '' });
    expect(host.setActiveSavedFilterId).toHaveBeenLastCalledWith('p1');
  });

  it('resetFilters — повертає initial', () => {
    const host = makeHost();
    const { result } = renderHook(() => useListFilters(host, EMPTY));
    act(() => result.current.setField('search')('x'));
    act(() => result.current.resetFilters());
    expect(result.current.filters).toBe(EMPTY);
  });
});

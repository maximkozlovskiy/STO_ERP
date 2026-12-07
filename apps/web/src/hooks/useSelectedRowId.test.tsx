import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSelectedRowId, type SelectedRowOptions } from './useSelectedRowId';

type Row = { id: string };
const A: Row = { id: 'a' };
const B: Row = { id: 'b' };

interface Props extends SelectedRowOptions {
  rows: readonly Row[];
}

function setup(initial: Props) {
  return renderHook((p: Props) => useSelectedRowId(p.rows, p), { initialProps: initial });
}

describe('useSelectedRowId', () => {
  it('вибір за id: `selected` — свіжий рядок списку', () => {
    const { result, rerender } = setup({ rows: [A, B], panelEnabled: true, loading: false });
    act(() => result.current.setSelectedId('b'));
    expect(result.current.selected).toBe(B);

    const freshB = { id: 'b' };
    rerender({ rows: [A, freshB], panelEnabled: true, loading: false });
    expect(result.current.selectedId).toBe('b');
    expect(result.current.selected).toBe(freshB);
  });

  it('панель вимкнули — вибір знімається', () => {
    const { result, rerender } = setup({ rows: [A, B], panelEnabled: true, loading: false });
    act(() => result.current.setSelectedId('a'));
    rerender({ rows: [A, B], panelEnabled: false, loading: false });
    expect(result.current.selectedId).toBeNull();
    expect(result.current.selected).toBeNull();
  });

  it('рядок пішов зі списку — вибір забувається і не повертається з рядком', () => {
    const { result, rerender } = setup({ rows: [A, B], panelEnabled: true, loading: false });
    act(() => result.current.setSelectedId('b'));
    rerender({ rows: [A], panelEnabled: true, loading: false });
    expect(result.current.selectedId).toBeNull();
    rerender({ rows: [A, B], panelEnabled: true, loading: false });
    expect(result.current.selectedId).toBeNull();
  });

  it('під час завантаження зниклий рядок вибору не знімає', () => {
    const { result, rerender } = setup({ rows: [A, B], panelEnabled: true, loading: false });
    act(() => result.current.setSelectedId('b'));
    rerender({ rows: [], panelEnabled: true, loading: true });
    expect(result.current.selectedId).toBe('b');
    rerender({ rows: [A, B], panelEnabled: true, loading: false });
    expect(result.current.selectedId).toBe('b');
  });

  it('`openId` — рядок за посиланням стає вибраним, щойно список відібрано до нього', () => {
    const { result, rerender } = setup({
      rows: [],
      panelEnabled: true,
      loading: true,
      openId: 'b',
    });
    expect(result.current.selectedId).toBeNull();
    rerender({ rows: [B], panelEnabled: true, loading: false, openId: 'b' });
    expect(result.current.selectedId).toBe('b');
    expect(result.current.selected).toBe(B);
  });

  it('`openId` — один раз: закритий рядок не повертається в панель після оновлення списку', () => {
    const { result, rerender } = setup({
      rows: [B],
      panelEnabled: true,
      loading: false,
      openId: 'b',
    });
    expect(result.current.selectedId).toBe('b');
    act(() => result.current.deselect());
    // Фонове оновлення після дії з «⋯» — новий масив із тим самим рядком.
    rerender({ rows: [{ id: 'b' }], panelEnabled: true, loading: false, openId: 'b' });
    expect(result.current.selectedId).toBeNull();
  });

  it('`openId` з вимкненою панеллю рядок не вибирає', () => {
    const { result } = setup({ rows: [B], panelEnabled: false, loading: false, openId: 'b' });
    expect(result.current.selectedId).toBeNull();
  });

  it('`activate`: панель увімкнена — показати / сховати; вимкнена — картка', () => {
    const open = vi.fn();
    const { result, rerender } = setup({ rows: [A, B], panelEnabled: true, loading: false });
    act(() => result.current.activate('a', open));
    expect(result.current.selectedId).toBe('a');
    act(() => result.current.activate('a', open));
    expect(result.current.selectedId).toBeNull();
    expect(open).not.toHaveBeenCalled();

    rerender({ rows: [A, B], panelEnabled: false, loading: false });
    act(() => result.current.activate('b', open));
    expect(open).toHaveBeenCalledTimes(1);
    expect(result.current.selectedId).toBeNull();
    // Без картки з вимкненою панеллю клік нічого не робить.
    act(() => result.current.activate('b'));
    expect(result.current.selectedId).toBeNull();
  });

  it('`deselect` — знімає вибір', () => {
    const { result } = setup({ rows: [A], panelEnabled: true, loading: false });
    act(() => result.current.setSelectedId('a'));
    act(() => result.current.deselect());
    expect(result.current.selectedId).toBeNull();
  });
});

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { activateRow } from '@/lib/row-activation';

export interface SelectedRowOptions {
  /** Чи увімкнена бокова панель списку (`detailPanel.enabled`). */
  panelEnabled: boolean;
  /** Список ще вантажиться — зниклий рядок поки не «пішов» зі списку. */
  loading: boolean;
  /**
   * Рядок за посиланням (`?open=<id>`), до якого список відібрано: щойно він перший у списку й
   * панель увімкнена — його видно в панелі одразу.
   */
  openId?: string | null;
}

/**
 * Вибраний рядок списку з боковою панеллю (стандарт TECH-DEBT №25). Вибір тримається за id, а не
 * копією рядка: панель завжди показує свіжий рядок списку (після сторно — «Сторновано», після
 * правки — нову назву).
 *
 *   · панель вимкнули — вибір знімається;
 *   · рядок пішов зі списку (фільтр, пошук, інша сторінка, позначили на видалення) — вибір
 *     забувається, щоб панель не відкрилась сама, коли рядок повернеться;
 *   · `openId` — рядок за посиланням стає вибраним, щойно список відібрано до нього. Один раз на
 *     id: фонове оновлення списку після дії (новий масив `rows`) не повертає в панель рядок, який
 *     користувач уже закрив.
 *
 * `activate(id, open?)` — клік / Enter по рядку за `activateRow`: панель увімкнена — показати /
 * сховати рядок у панелі; вимкнена — `open` (картка), а без неї нічого.
 *
 * `rows` — стабільний масив (`useMemo` чи дані запиту): від нього залежить ефект «рядок пішов».
 */
export function useSelectedRowId<T extends { id: string }>(
  rows: readonly T[],
  { panelEnabled, loading, openId }: SelectedRowOptions,
) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? (rows.find(r => r.id === selectedId) ?? null) : null;

  useEffect(() => {
    if (!panelEnabled) setSelectedId(null);
  }, [panelEnabled]);
  useEffect(() => {
    if (selectedId && !loading && !rows.some(r => r.id === selectedId)) setSelectedId(null);
  }, [selectedId, rows, loading]);
  const appliedOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openId || !panelEnabled || appliedOpenRef.current === openId) return;
    if (rows[0]?.id === openId) {
      appliedOpenRef.current = openId;
      setSelectedId(openId);
    }
  }, [openId, rows, panelEnabled]);

  const deselect = useCallback(() => setSelectedId(null), []);
  const activate = (id: string, open?: () => void) =>
    activateRow({
      panelEnabled,
      isSelected: selectedId === id,
      select: () => setSelectedId(id),
      deselect,
      ...(open ? { open } : {}),
    });

  return { selectedId, setSelectedId, selected, deselect, activate };
}

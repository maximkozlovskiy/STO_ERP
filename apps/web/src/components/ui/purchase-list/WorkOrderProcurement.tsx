'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { ListPlus } from 'lucide-react';
import { PROCUREMENT_READ_ROLES, WO_PROCUREMENT_ACTIVE_STATUSES } from '@sto/shared';
import { useAuth } from '@/lib/auth';
import { groupBy } from '@/lib/group-by';
import { toast } from '@/lib/toast';
import {
  purchaseListsKeys,
  useWorkOrderProcurement,
  type PurchaseListItem,
} from '@/hooks/api/usePurchaseLists';
import { SectionActionButton } from '@/components/ui/document-section';
import { AddToListDialog, type AddToListRow } from './AddToListDialog';

/** Позиції наряду в картці бачать ці ролі (BR-PL-015: + механік). */
const VIEW_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'STOREKEEPER', 'RECEPTIONIST', 'MECHANIC'];

export interface WorkOrderProcurementState {
  itemsByPart: Map<string, PurchaseListItem[]>;
  shortageByPart: Map<string, number>;
  /**
   * Базова одиниця товару рядка: нестача, прибуле й зарезервоване — у БАЗОВИХ одиницях
   * (BR-PL-002), тож підпис до них — вона, а не одиниця рядка наряду (Bug #886: «6 Пак» замість
   * «6 шт» для рядка «1.5 Пак»).
   */
  unitByPart: Map<string, string>;
}

/**
 * Стан закупівлі товарів наряду для його картки: позиції списків купівлі кожного рядка й непокрита
 * потреба (`GET /purchase-list-items/by-work-order/:id`). Для ролей без доступу — порожньо.
 */
export function useWorkOrderProcurementState(
  workOrderId: string | null | undefined,
): WorkOrderProcurementState | undefined {
  const { employee } = useAuth();
  const allowed = VIEW_ROLES.includes(employee?.role ?? '');
  const { data } = useWorkOrderProcurement(workOrderId, allowed);
  return useMemo(() => {
    // Відповідь неочікуваної форми (старий API, заглушка) не має ламати картку наряду.
    if (!data || !Array.isArray(data.items) || !Array.isArray(data.shortage)) return undefined;
    const linked = data.items.filter(
      (i): i is PurchaseListItem & { workOrderPartId: string } => !!i.workOrderPartId,
    );
    const itemsByPart: Map<string, PurchaseListItem[]> = groupBy(linked, i => i.workOrderPartId);
    const unitByPart = new Map<string, string>();
    for (const item of linked)
      if (item.goodUnit) unitByPart.set(item.workOrderPartId, item.goodUnit);
    const shortageByPart = new Map(data.shortage.map(s => [s.workOrderPartId, s.shortage]));
    for (const s of data.shortage) if (s.goodUnit) unitByPart.set(s.workOrderPartId, s.goodUnit);
    return { itemsByPart, shortageByPart, unitByPart };
  }, [data]);
}

/**
 * Скидає стан закупівлі після зміни товарів наряду (додано, змінено, видалено, імпорт): новий рядок
 * інакше не має нестачі в закешованій відповіді, і «До списку купівлі» каже «нестачі немає», а
 * менша кількість урізає позиції списків (BR-PL-013) — бейдж показував би старі.
 */
export function useInvalidateProcurement(): () => Promise<void> {
  const qc = useQueryClient();
  // Promise — до кінця перечитування активних запитів: картка після «Зберегти» чекає свіжої нестачі.
  return useCallback(() => qc.invalidateQueries({ queryKey: purchaseListsKeys.all }), [qc]);
}

interface SendToListButtonProps {
  workOrderId: string;
  status: string;
  /** Збережені рядки товарів наряду (з `id`). Одиниця — базова з `procurement.unitByPart`. */
  parts: Array<{ id: string; goodName: string }>;
  /**
   * Скільки товарів у картці не збережено (нові рядки, змінені кількості). Нестачу рахує сервер
   * за збереженими рядками, тож перед діалогом картка їх спершу зберігає (`onSaveFirst`).
   */
  unsavedParts?: number;
  /**
   * Є незбережені товари — картка питає «Зберегти зміни й продовжити?» і зберігає без закриття
   * (рішення власника 2026-12-04). `false` — відмова чи помилка збереження: діалог не відкривається.
   * Діалог після збереження рахує нестачу з уже свіжих `parts` і `procurement`.
   */
  onSaveFirst?: () => Promise<boolean>;
  procurement: WorkOrderProcurementState | undefined;
  disabled?: boolean;
  /** `link` (типово) — посилання над таблицею; `section` — кнопка в заголовку `DocumentSection`. */
  appearance?: 'link' | 'section';
}

/**
 * «До списку купівлі» в картці наряду: товари, яких бракує (непокрита потреба > 0), — у діалог
 * `AddToListDialog`. Кнопка лише для активного наряду (WO_PROCUREMENT_ACTIVE_STATUSES) і ролей,
 * що надсилають (BR-PL-015).
 */
export function SendToListButton({
  workOrderId,
  status,
  parts,
  unsavedParts = 0,
  onSaveFirst,
  procurement,
  disabled,
  appearance = 'link',
}: SendToListButtonProps) {
  const { t } = useTranslation('purchaseLists');
  const { employee } = useAuth();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<AddToListRow[]>([]);
  // Після збереження діалог відкривається в ефекті — з `parts` / `procurement` уже нового рендера,
  // а не з замикання кліку (там товари без `id` і нестача до збереження).
  const [openAfterSave, setOpenAfterSave] = useState(false);
  const savingRef = useRef(false);

  const showDialog = useCallback(() => {
    const missing = parts
      .map(p => ({ part: p, shortage: procurement?.shortageByPart.get(p.id) ?? 0 }))
      .filter(x => x.shortage > 0);
    if (missing.length === 0) {
      toast.info(t('card.noShortage'));
      return;
    }
    setRows(
      missing.map(({ part, shortage }) => ({
        workOrderId,
        workOrderPartId: part.id,
        label: part.goodName,
        shortage,
        unit: procurement?.unitByPart.get(part.id) ?? null,
      })),
    );
    setOpen(true);
  }, [parts, procurement, workOrderId, t]);

  useEffect(() => {
    if (!openAfterSave) return;
    setOpenAfterSave(false);
    showDialog();
  }, [openAfterSave, showDialog]);

  // Надсилати товари з наряду до списку купівлі (BR-PL-003, BR-PL-015).
  if (!PROCUREMENT_READ_ROLES.includes(employee?.role ?? '')) return null;
  if (!WO_PROCUREMENT_ACTIVE_STATUSES.includes(status)) return null;

  const openDialog = async () => {
    if (unsavedParts > 0 && onSaveFirst) {
      if (savingRef.current) return;
      savingRef.current = true;
      try {
        if (await onSaveFirst()) setOpenAfterSave(true);
      } finally {
        savingRef.current = false;
      }
      return;
    }
    showDialog();
  };
  const close = () => setOpen(false);
  // Збережених товарів ще немає, але є незбережені — кнопка активна: спершу збереже їх.
  const nothingToSend = parts.length === 0 && !(unsavedParts > 0 && onSaveFirst);

  return (
    <>
      {appearance === 'section' ? (
        <SectionActionButton
          onClick={() => void openDialog()}
          disabled={disabled || nothingToSend}
          title={nothingToSend ? t('card.saveFirst') : undefined}
        >
          <ListPlus className="h-3.5 w-3.5" aria-hidden="true" />
          {t('card.addToList')}
        </SectionActionButton>
      ) : (
        <button
          type="button"
          onClick={() => void openDialog()}
          disabled={disabled || nothingToSend}
          title={nothingToSend ? t('card.saveFirst') : undefined}
          className="flex items-center gap-1 text-xs text-primary hover:text-primary/80 font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <ListPlus className="h-3.5 w-3.5" />
          {t('card.addToList')}
        </button>
      )}
      <AddToListDialog open={open} onClose={close} rows={rows} />
    </>
  );
}

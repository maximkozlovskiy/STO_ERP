'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Wallet } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { paymentMethodsKeys } from '@/hooks/api/usePaymentMethods';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { TableCell } from '@/components/ui/table';
import { TemplatePickerModal, type SystemTemplate } from '@/components/ui/template-picker-modal';
import { PAYMENT_METHOD_PANEL_SCHEMA } from '@/lib/panel-schemas/payment-method';
import { cn } from '@/lib/utils';
import {
  ActiveBadge,
  ActiveSwitchCell,
  NdiDirectoryList,
  useActiveToggle,
  useConfirmedDelete,
  useDirectoryRows,
  useYesNo,
} from './NdiDirectoryList';
import { PaymentMethodCreateModal, PaymentMethodEditModal } from './PaymentMethodModals';
import { type PaymentMethod } from './shared';

const COLUMNS = [
  { key: 'name', labelKey: 'payments.colName' },
  { key: 'code', labelKey: 'payments.colCode' },
  { key: 'destination', labelKey: 'payments.destinationColumn' },
  { key: 'active', labelKey: 'payments.colActive' },
] as const;

const searchText = (pm: PaymentMethod) => [pm.name, pm.code, pm.defaultDestinationName];
const methodUrl = (pm: PaymentMethod) => `/payment-methods/${pm.id}`;

/**
 * НДІ → «Оплата»: способи оплати за стандартом списку з боковою панеллю (TECH-DEBT №25).
 * Клік по рядку — панель (вимкнена — картка способу); меню «⋯» і панель — «Редагувати»,
 * «Увімкнути / Вимкнути», «Видалити» (лише не системний спосіб). Перемикач у колонці «Стан»
 * лишився — швидке вмикання без меню.
 */
export default function PaymentsTab() {
  const { t } = useTranslation('ndi');
  const yesNo = useYesNo();
  const dir = useDirectoryRows<PaymentMethod>(signal =>
    apiFetch<PaymentMethod[]>('/payment-methods', { signal }),
  );
  const { rows, mergeRow, appendRows } = dir;
  const active = useActiveToggle(methodUrl, dir);
  const del = useConfirmedDelete(t('payments.deleteConfirmTitle'), methodUrl, dir);
  const [templatePicker, setTemplatePicker] = useState(false);

  // Способи оплати у вікнах оплати й реєстрах (React Query) — зі свіжого довідника після правки,
  // увімкнення чи видалення тут (T1.3-012).
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!dir.loading && !dir.loadError)
      void queryClient.invalidateQueries({ queryKey: paymentMethodsKeys.all });
  }, [rows, dir.loading, dir.loadError, queryClient]);

  // Колонка «Надходження»: тип і назва від сервера; тип без назви — касу чи рахунок видалено.
  const destinationText = (pm: PaymentMethod) => {
    if (!pm.defaultSourceType) return t('payments.destinationNone');
    const kind = t(
      pm.defaultSourceType === 'CASH_REGISTER'
        ? 'payments.destinationCash'
        : 'payments.destinationBank',
    );
    return `${kind}: ${pm.defaultDestinationName ?? t('payments.destinationMissing')}`;
  };

  const importFromTemplates = async (templates: SystemTemplate[]) => {
    // Кожен POST незалежний (унікальні коди в шаблонах) — паралельно; allSettled лишає вдалі
    // навіть тоді, коли частина впала.
    const results = await Promise.allSettled(
      templates.map(tpl =>
        apiFetch<PaymentMethod>('/payment-methods', {
          method: 'POST',
          body: JSON.stringify(tpl.data),
        }),
      ),
    );
    appendRows(results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : [])));
  };

  const renderCell = (pm: PaymentMethod, key: string) => {
    switch (key) {
      case 'name':
        return (
          <TableCell key={key} className="text-[13px] font-medium text-foreground">
            <span>{pm.name}</span>
            {pm.isSystem && (
              <Badge variant="secondary" className="ml-2 text-[10px] uppercase tracking-wide">
                {t('payments.system')}
              </Badge>
            )}
          </TableCell>
        );
      case 'code':
        return (
          <TableCell key={key} className="text-xs text-muted-foreground">
            <span>
              {pm.code}
              {pm.isCash ? t('payments.cashSuffix') : ''}
              {pm.requiresFiscal ? t('payments.fiscalSuffix') : ''}
            </span>
          </TableCell>
        );
      case 'destination':
        return (
          <TableCell key={key} className="text-xs">
            <span
              className={cn(
                pm.defaultSourceType && !pm.defaultDestinationName
                  ? 'text-destructive-text'
                  : 'text-foreground',
              )}
              data-testid={`pm-destination-${pm.code}`}
            >
              {destinationText(pm)}
            </span>
          </TableCell>
        );
      case 'active':
        return (
          <ActiveSwitchCell
            key={key}
            active={pm.isActive}
            busy={active.togglingId === pm.id}
            label={t('payments.activeAria', { name: pm.name })}
            onToggle={() => void active.toggle(pm)}
          />
        );
      default:
        return null;
    }
  };

  return (
    <>
      <NdiDirectoryList<PaymentMethod>
        pageKey="ndi-payment-methods"
        columns={COLUMNS}
        rows={rows}
        loading={dir.loading}
        loadError={dir.loadError}
        onRetry={dir.reload}
        actionError={dir.actionError}
        onDismissError={() => dir.setActionError('')}
        searchText={searchText}
        renderCell={renderCell}
        schema={PAYMENT_METHOD_PANEL_SCHEMA}
        panelOverrides={pm => ({
          isActive: () => <ActiveBadge active={pm.isActive} />,
          defaultSourceType: () => destinationText(pm),
          isCash: yesNo,
          requiresFiscal: yesNo,
          isSystem: () => (pm.isSystem ? t('payments.system') : t('payments.custom')),
        })}
        panelTitle={pm => pm.name}
        panelSubtitle={pm => pm.code}
        extraActions={pm => [active.action(pm)]}
        isBusy={active.isBusy}
        onDelete={del.remove}
        canDelete={pm => !pm.isSystem}
        toolbar={
          <Button variant="outline" onClick={() => setTemplatePicker(true)}>
            {t('common.fromTemplate')}
          </Button>
        }
        addLabel={t('payments.addButton')}
        emptyIcon={Wallet}
        emptyTitle={t('payments.empty')}
        renderCard={({ editOpen, editItem, creating, close }) => (
          <>
            <PaymentMethodEditModal
              open={editOpen}
              item={editItem}
              onClose={close}
              onSaved={mergeRow}
            />
            <PaymentMethodCreateModal
              open={creating}
              onClose={close}
              onCreated={created => appendRows([created])}
            />
          </>
        )}
      />
      <TemplatePickerModal
        open={templatePicker}
        onClose={() => setTemplatePicker(false)}
        entityType="payment_method"
        title={t('payments.templateTitle')}
        existingKeys={rows.map(p => p.code)}
        onImport={importFromTemplates}
      />
      <ConfirmDialog {...del.dialogProps} />
    </>
  );
}

'use client';

import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { PanelSection } from '@/components/ui/detail-panel';
import type { RowMenuAction } from '@/components/ui/row-actions-menu';

/**
 * Дії бокової панелі вкладок каси — ті самі, що в рядку (стандарт списку з боковою панеллю,
 * TECH-DEBT №25): кнопка на всю ширину; недоступна дія видна вимкненою, причина — під нею
 * (BR-CASH-035 «на касі є гроші», BR-PAY-029 «чек у черзі ПРРО»).
 */
export function CashPanelActions({
  actions,
  busyKey,
}: {
  actions: RowMenuAction[];
  /** Дія, що зараз виконується (спінер на її кнопці). */
  busyKey?: string | null;
}) {
  const { t } = useTranslation('cash');
  if (actions.length === 0) return null;
  return (
    <PanelSection title={t('panel.sectionActions')}>
      <div className="flex flex-col gap-2">
        {actions.map(a => (
          <div key={a.key} className="flex flex-col gap-1">
            <Button
              variant={a.destructive ? 'destructive' : 'outline'}
              size="sm"
              className="w-full"
              disabled={!!a.disabledReason || (!!busyKey && busyKey !== a.key)}
              loading={busyKey === a.key}
              onClick={a.onSelect}
            >
              {a.label}
            </Button>
            {a.disabledReason && (
              <p className="text-[12px] text-muted-foreground">{a.disabledReason}</p>
            )}
          </div>
        ))}
      </div>
    </PanelSection>
  );
}

'use client';

import { useTranslation } from 'react-i18next';
import { Car, Plus } from 'lucide-react';
import type { UseQueryResult } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PanelSection } from '@/components/ui/detail-panel';
import { EmptyState } from '@/components/ui/empty-state';
import { RowActionsMenu, type RowMenuAction } from '@/components/ui/row-actions-menu';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableLoadingRow,
  TableRow,
} from '@/components/ui/table';
import type { VehicleMake, VehicleModel } from '@/hooks/api/useVehicleMakes';
import { cn } from '@/lib/utils';

const COLS = 3;

/**
 * Секція «Моделі <марки>» бокової панелі марки (BR-VEH-006…013): список моделей із лічильником
 * авто, «+ Модель» і меню дій кожної моделі (перейменувати, злити, видалити / відновити).
 * Марка позначена на видалення — список лише на перегляд: ні додавання, ні дій (TECH-DEBT №28).
 */
export function VehicleMakeModels({
  make,
  query,
  canAdd,
  onAdd,
  actionsFor,
}: {
  make: VehicleMake;
  /** Моделі марки (`useVehicleModels`). */
  query: UseQueryResult<VehicleModel[]>;
  /** Показати «+ Модель» (право запису й жива марка). */
  canAdd: boolean;
  onAdd: () => void;
  /** Дії моделі — порожньо, коли марка лише на перегляд чи роль без права запису. */
  actionsFor: (model: VehicleModel) => RowMenuAction[];
}) {
  const { t } = useTranslation('counterparties');
  const models = query.data ?? [];

  return (
    <PanelSection title={t('vehicleMakesTab.model.titleOf', { make: make.name })}>
      {canAdd && (
        <Button size="sm" variant="outline" leftIcon={<Plus className="h-4 w-4" />} onClick={onAdd}>
          {t('vehicleMakesTab.model.add')}
        </Button>
      )}
      <div className="border border-border rounded-lg overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('vehicleMakesTab.model.colName')}</TableHead>
              <TableHead className="text-right">{t('vehicleMakesTab.colVehicles')}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.isLoading && <TableLoadingRow colSpan={COLS} className="py-6" />}
            {query.isError && (
              <TableRow>
                <TableCell colSpan={COLS} className="py-4 text-center text-destructive-text">
                  {query.error instanceof Error && query.error.message
                    ? query.error.message
                    : t('vehicleMakesTab.loadFailed')}
                </TableCell>
              </TableRow>
            )}
            {query.isSuccess && models.length === 0 && (
              <TableRow>
                <TableCell colSpan={COLS} className="p-0">
                  <EmptyState icon={Car} size="sm" title={t('vehicleMakesTab.model.empty')} />
                </TableCell>
              </TableRow>
            )}
            {models.map(m => (
              <TableRow
                key={m.id}
                data-testid="vehicle-model-row"
                className={cn(m.deletedAt && 'opacity-60')}
              >
                <TableCell className="text-[13px]">
                  {m.name}
                  {m.deletedAt && (
                    <Badge variant="secondary" className="ml-2">
                      {t('badges.deleted')}
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums text-[13px] text-muted-foreground">
                  {m.vehicleCount}
                </TableCell>
                <TableCell className="text-right">
                  <RowActionsMenu
                    actions={actionsFor(m)}
                    label={t('vehicleMakesTab.model.rowActions', { name: m.name })}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </PanelSection>
  );
}

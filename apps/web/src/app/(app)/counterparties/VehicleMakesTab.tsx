'use client';

import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslation } from 'react-i18next';
import { Car, GitMerge, Plus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TableColumnsDropdown } from '@/components/ui/columns-dropdown';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { PanelField } from '@/components/ui/detail-panel';
import { DetailPanelToggle } from '@/components/ui/detail-panel-toggle';
import { ListEmptyState } from '@/components/ui/empty-state';
import { ListLoadError } from '@/components/ui/list-load-error';
import { ListSearchInput } from '@/components/ui/list-search-input';
import { ListFiltersRow, ShowDeletedToggle } from '@/components/ui/list-toolbar';
import { PanelListTable, RowActionsCell } from '@/components/ui/panel-list-table';
import type { RowMenuAction } from '@/components/ui/row-actions-menu';
import { PanelActionsSection, SchemaDetailPanel } from '@/components/ui/schema-detail-panel';
import { TableCell, TableRow } from '@/components/ui/table';
import { useConfirm } from '@/hooks/useConfirm';
import { useListPageNoBulk } from '@/hooks/useListPageNoBulk';
import { useSelectedRowId } from '@/hooks/useSelectedRowId';
import { useSortState } from '@/hooks/useSortState';
import { useTranslatedColumns } from '@/hooks/useTranslatedColumns';
import { useAuth, useRequireAuth } from '@/lib/auth';
import { buildPanelFields } from '@/lib/panel-schema';
import { VEHICLE_MAKE_PANEL_SCHEMA, type VehicleMakeRow } from '@/lib/panel-schemas/vehicle-make';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  VEHICLE_DIRECTORY_MANAGE_ROLES,
  VEHICLE_DIRECTORY_WRITE_ROLES,
  useCreateVehicleMake,
  useCreateVehicleModel,
  useDeleteVehicleMake,
  useDeleteVehicleModel,
  useMergeVehicleMake,
  useMergeVehicleModel,
  useRenameVehicleMake,
  useRenameVehicleModel,
  useRestoreVehicleMake,
  useRestoreVehicleModel,
  useVehicleMakes,
  useVehicleModels,
} from '@/hooks/api/useVehicleMakes';
import {
  VehicleMergeDialog,
  VehicleNameDialog,
  type VehicleDirectoryEntry as Entry,
  type VehicleDirectoryKind as Kind,
  type VehicleMergeDialogState,
  type VehicleNameDialogState,
} from './VehicleMakeDialogs';
import { VehicleMakeModels } from './VehicleMakeModels';

/** Відмова видалити (BR-VEH-009): текст сервера + пропозиція злити цей запис. */
interface PageError {
  message: string;
  merge?: { kind: Kind; source: Entry };
}

const COLUMNS = [
  { key: 'name', labelKey: 'vehicleMakesTab.make.colName' },
  { key: 'vehicleCount', labelKey: 'vehicleMakesTab.colVehicles' },
  { key: 'modelCount', labelKey: 'vehicleMakesTab.colModels' },
] as const;
const RIGHT_ALIGNED = ['vehicleCount', 'modelCount'] as const;
const DEFAULT_KEYS_JSON = JSON.stringify(COLUMNS.map(c => c.key));

const errorText = (e: unknown, fallback: string): string =>
  e instanceof Error && e.message ? e.message : fallback;

/**
 * Довідник марок і моделей авто (BR-VEH-006…013) за стандартом списку з боковою панеллю
 * (TECH-DEBT №25, рішення власника 2026-12-07):
 *   · клік / Enter по рядку марки — `activateRow`: показати / сховати панель марки; окремої картки
 *     марки немає, тож із вимкненою панеллю рядок не клікабельний;
 *   · панель — поля марки зі схеми, моделі марки (з «+ Модель» і меню дій кожної моделі) і дії
 *     марки; меню «⋯» рядка — ті самі дії марки (перейменувати, злити, видалити / відновити);
 *   · `?open=<makeId>` (і давнє `?make=<makeId>` з підказки форми авто) — марка одразу в панелі;
 *   · марка, позначена на видалення, — панель лише на перегляд, її моделі теж (TECH-DEBT №28).
 * Додати й перейменувати — власник, адмін, приймальник; видалити, відновити, злити — власник і адмін.
 * Марку чи модель з живими авто сервер не видаляє (400) — показуємо його текст і кнопку злиття.
 */
export default function VehicleMakesTab() {
  // Ті самі ролі, що й список контрагентів (сторінка), — механік обирає марку лише у формі авто.
  useRequireAuth(['OWNER', 'ADMIN', 'RECEPTIONIST', 'ACCOUNTANT']);
  const { t } = useTranslation('counterparties');
  const { t: tc } = useTranslation('common');
  const { employee } = useAuth();
  const role = employee?.role ?? '';
  const canWrite = VEHICLE_DIRECTORY_WRITE_ROLES.includes(role);
  const canManage = VEHICLE_DIRECTORY_MANAGE_ROLES.includes(role);
  const searchParams = useSearchParams();
  const { confirm, dialogProps } = useConfirm();

  const columns = useTranslatedColumns(COLUMNS, t);
  const listPage = useListPageNoBulk('counterparty-vehicle-makes', columns);
  const { list, visibleColumns, detailPanel, panelConfig, showDeleted, toggleShowDeleted } =
    listPage;
  const sorting = useSortState('name', 'asc');
  const withDeleted = showDeleted && canManage;

  const [search, setSearch] = useState('');
  const [pageError, setPageError] = useState<PageError | null>(null);
  const [nameDialog, setNameDialog] = useState<VehicleNameDialogState | null>(null);
  const [nameError, setNameError] = useState('');
  const [mergeDialog, setMergeDialog] = useState<VehicleMergeDialogState | null>(null);
  const [mergeError, setMergeError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  // `fresh`: лічильники авто міняють записи авто поза вкладкою — список перечитується щоразу (Bug #957).
  const makesQuery = useVehicleMakes(withDeleted, { fresh: true });
  const makes = useMemo(() => makesQuery.data ?? [], [makesQuery.data]);
  const needle = search.trim().toLowerCase();
  const visibleMakes = useMemo(
    () => (needle ? makes.filter(m => m.name.toLowerCase().includes(needle)) : makes),
    [makes, needle],
  );

  // ── Бокова панель: вибір за id — панель завжди показує свіжий рядок (лічильники, назва) ──
  const { selectedId, setSelectedId, selected, deselect, activate } = useSelectedRowId(
    visibleMakes,
    { panelEnabled: detailPanel.enabled, loading: makesQuery.isLoading },
  );
  // Марка, яку треба показати в панелі, щойно вона з'явиться у списку: за посиланням, щойно
  // створена чи ціль злиття. Одразу `setSelectedId` не годиться — рядка ще немає (список
  // перечитується), і вибір «пішов зі списку» скинувся б.
  const [pendingId, setPendingId] = useState<string | null>(
    () => searchParams.get('open') ?? searchParams.get('make'),
  );
  // Список устиг, а рядка в ньому немає (пошук його ховає, посилання на чужу / видалену марку) —
  // очікування знімається: інакше марка сама вискочила б у панель пізніше, коли користувач змінить
  // пошук.
  const makesSettled = !makesQuery.isFetching;
  useEffect(() => {
    if (!pendingId || !detailPanel.enabled) return;
    if (visibleMakes.some(m => m.id === pendingId)) {
      setSelectedId(pendingId);
      setPendingId(null);
    } else if (makesSettled) {
      setPendingId(null);
    }
  }, [pendingId, visibleMakes, detailPanel.enabled, makesSettled, setSelectedId]);

  const modelsQuery = useVehicleModels(selected?.id ?? null, withDeleted, { fresh: true });
  const models = modelsQuery.data ?? [];

  const createMake = useCreateVehicleMake();
  const renameMake = useRenameVehicleMake();
  const deleteMake = useDeleteVehicleMake();
  const restoreMake = useRestoreVehicleMake();
  const mergeMake = useMergeVehicleMake();
  const createModel = useCreateVehicleModel();
  const renameModel = useRenameVehicleModel();
  const deleteModel = useDeleteVehicleModel();
  const restoreModel = useRestoreVehicleModel();
  const mergeModel = useMergeVehicleModel();

  const label = (kind: Kind, key: string) => t(`vehicleMakesTab.${kind}.${key}`);

  const nameSaving =
    createMake.isPending || renameMake.isPending || createModel.isPending || renameModel.isPending;

  const openName = (kind: Kind, entry: Entry | null, name = '') => {
    setNameError('');
    setNameDialog({ kind, id: entry?.id ?? null, name: entry?.name ?? name });
  };

  const saveName = async () => {
    // Enter у полі назви повторює збереження, поки перший запит ще йде (друга марка → 409).
    if (!nameDialog || nameSaving) return;
    const name = nameDialog.name.trim();
    if (!name) {
      setNameError(label(nameDialog.kind, 'nameRequired'));
      return;
    }
    setNameError('');
    try {
      if (nameDialog.kind === 'make') {
        if (nameDialog.id) await renameMake.mutateAsync({ id: nameDialog.id, name });
        else setPendingId((await createMake.mutateAsync(name)).id);
      } else if (nameDialog.id) {
        await renameModel.mutateAsync({ id: nameDialog.id, name });
      } else if (selected) {
        await createModel.mutateAsync({ makeId: selected.id, name });
      }
      setNameDialog(null);
      toast.success(t('vehicleMakesTab.saved'));
    } catch (e: unknown) {
      setNameError(errorText(e, t('vehicleMakesTab.saveFailed')));
    }
  };

  const remove = async (kind: Kind, entry: Entry) => {
    const ok = await confirm({
      title: label(kind, 'confirmDeleteTitle'),
      message: t('vehicleMakesTab.confirmDeleteMessage', { name: entry.name }),
      variant: 'destructive',
    });
    if (!ok) return;
    setPageError(null);
    setBusyId(entry.id);
    try {
      if (kind === 'make') await deleteMake.mutateAsync(entry.id);
      else await deleteModel.mutateAsync(entry.id);
      toast.success(t('vehicleMakesTab.deleted'));
    } catch (e: unknown) {
      // Єдина причина відмови, яку виправляє користувач, — живі авто (BR-VEH-009): поряд із
      // текстом сервера — злиття цього запису.
      setPageError({
        message: errorText(e, t('vehicleMakesTab.deleteFailed')),
        merge: { kind, source: entry },
      });
    } finally {
      setBusyId(null);
    }
  };

  const restore = async (kind: Kind, entry: Entry) => {
    if (busyId) return;
    setPageError(null);
    setBusyId(entry.id);
    try {
      if (kind === 'make') await restoreMake.mutateAsync(entry.id);
      else await restoreModel.mutateAsync(entry.id);
      toast.success(t('vehicleMakesTab.restored'));
    } catch (e: unknown) {
      setPageError({ message: errorText(e, t('vehicleMakesTab.restoreFailed')) });
    } finally {
      setBusyId(null);
    }
  };

  const openMerge = (kind: Kind, source: Entry) => {
    setPageError(null);
    setMergeError('');
    setMergeDialog({ kind, source, targetId: '' });
  };

  const mergeTargets = (dialog: VehicleMergeDialogState): Entry[] =>
    (dialog.kind === 'make' ? makes : models).filter(
      e => e.id !== dialog.source.id && !e.deletedAt,
    );

  const runMerge = async () => {
    if (!mergeDialog?.targetId) return;
    const { kind, source, targetId } = mergeDialog;
    const target = mergeTargets(mergeDialog).find(e => e.id === targetId);
    const ok = await confirm({
      title: label(kind, 'mergeConfirmTitle'),
      message: t('vehicleMakesTab.mergeConfirmMessage', {
        source: source.name,
        target: target?.name ?? '',
        count: source.vehicleCount,
      }),
      confirmLabel: t('vehicleMakesTab.mergeAction'),
      variant: 'destructive',
    });
    if (!ok) return;
    setMergeError('');
    try {
      if (kind === 'make') {
        await mergeMake.mutateAsync({ id: source.id, targetId });
        // Злита марка зникає зі списку — у панелі ціль злиття з перенесеними моделями.
        setPendingId(targetId);
      } else {
        await mergeModel.mutateAsync({ id: source.id, targetId });
      }
      setMergeDialog(null);
      toast.success(t('vehicleMakesTab.merged'));
    } catch (e: unknown) {
      setMergeError(errorText(e, t('vehicleMakesTab.mergeFailed')));
    }
  };

  /**
   * Дії запису — однакові в меню «⋯» рядка марки, у секції «Дії» панелі й у меню моделі.
   * `readOnly` — модель марки, позначеної на видалення: список лише на перегляд.
   */
  const actionsFor = (kind: Kind, entry: Entry, readOnly = false): RowMenuAction[] => {
    if (readOnly) return [];
    if (entry.deletedAt) {
      return canManage
        ? [
            {
              key: 'restore',
              label: t('vehicleMakesTab.restore'),
              onSelect: () => void restore(kind, entry),
            },
          ]
        : [];
    }
    const actions: RowMenuAction[] = [];
    if (canWrite)
      actions.push({
        key: 'rename',
        label: t('vehicleMakesTab.rename'),
        onSelect: () => openName(kind, entry),
      });
    if (canManage)
      actions.push(
        {
          key: 'merge',
          label: t('vehicleMakesTab.mergeInto'),
          onSelect: () => openMerge(kind, entry),
        },
        {
          key: 'delete',
          label: t('vehicleMakesTab.delete'),
          destructive: true,
          onSelect: () => void remove(kind, entry),
        },
      );
    return actions;
  };

  const panelTabs = (m: VehicleMakeRow) => [
    {
      key: 'info',
      label: tc('refList.tabInfo'),
      content: (
        <div className="space-y-4">
          {m.deletedAt && (
            <p
              role="status"
              data-testid="vehicle-make-read-only-banner"
              className="rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[13px] font-medium text-foreground"
            >
              {tc('refList.readOnlyBanner')}
            </p>
          )}
          <div className="space-y-3">
            {buildPanelFields(m, VEHICLE_MAKE_PANEL_SCHEMA, panelConfig.config).map(f => (
              <PanelField
                key={f.key}
                fieldKey={f.key}
                label={f.label}
                value={f.value}
                hidden={f.hidden}
              />
            ))}
          </div>
          <VehicleMakeModels
            make={m}
            query={modelsQuery}
            canAdd={canWrite && !m.deletedAt}
            onAdd={() => openName('model', null)}
            actionsFor={model => actionsFor('model', model, !!m.deletedAt)}
          />
          <PanelActionsSection
            title={tc('actions')}
            actions={actionsFor('make', m)}
            isBusy={a => busyId === m.id && (a.key === 'delete' || a.key === 'restore')}
          />
        </div>
      ),
    },
  ];

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2" data-testid="vehicle-makes-tab">
      <p className="shrink-0 text-[13px] text-muted-foreground">
        {t('vehicleMakesTab.description')}
      </p>
      {pageError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 shrink-0 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2.5"
        >
          <span className="flex-1">{pageError.message}</span>
          {pageError.merge && canManage && (
            <Button
              size="sm"
              variant="outline"
              leftIcon={<GitMerge className="h-3.5 w-3.5" />}
              onClick={() =>
                pageError.merge && openMerge(pageError.merge.kind, pageError.merge.source)
              }
            >
              {t('vehicleMakesTab.mergeInto')}
            </Button>
          )}
        </div>
      )}

      <ListFiltersRow
        actions={
          <>
            {canManage && <ShowDeletedToggle shown={showDeleted} onToggle={toggleShowDeleted} />}
            <TableColumnsDropdown
              table={listPage.tableColumns}
              defaultKeysJson={DEFAULT_KEYS_JSON}
            />
            <DetailPanelToggle enabled={detailPanel.enabled} onToggle={detailPanel.toggle} />
            {canWrite && (
              <Button
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => openName('make', null, search.trim())}
              >
                {t('vehicleMakesTab.make.add')}
              </Button>
            )}
          </>
        }
      >
        <ListSearchInput
          value={search}
          onChange={setSearch}
          label={t('vehicleMakesTab.searchPlaceholder')}
        />
      </ListFiltersRow>

      <ListLoadError
        error={makesQuery.error}
        onRetry={() => void makesQuery.refetch()}
        className="shrink-0"
      />

      <PanelListTable
        list={list}
        sorting={sorting}
        rightAligned={RIGHT_ALIGNED}
        loading={makesQuery.isLoading}
        empty={
          !makesQuery.isError &&
          visibleMakes.length === 0 && (
            <ListEmptyState
              withoutDates
              icon={Car}
              title={t('vehicleMakesTab.make.empty')}
              filtered={!!needle}
              onResetFilters={() => setSearch('')}
            />
          )
        }
        panel={
          <SchemaDetailPanel
            open={!!selected && detailPanel.enabled}
            onClose={deselect}
            title={selected?.name ?? ''}
            tabs={selected ? panelTabs(selected) : undefined}
            schema={VEHICLE_MAKE_PANEL_SCHEMA}
            panelConfig={panelConfig}
          />
        }
      >
        {visibleMakes.map(m => (
          <TableRow
            key={m.id}
            data-testid="vehicle-make-row"
            // Картки марки немає: з вимкненою панеллю рядок не клікабельний (Bug #1045).
            onClick={detailPanel.enabled ? () => activate(m.id) : undefined}
            className={cn(
              m.deletedAt && 'opacity-60',
              selectedId === m.id && detailPanel.enabled && 'bg-primary/5',
            )}
          >
            {visibleColumns.map(col => {
              switch (col.key) {
                case 'name':
                  return (
                    <TableCell key="name" className="text-[13px] font-medium">
                      {m.name}
                      {m.deletedAt && (
                        <Badge variant="secondary" className="ml-2">
                          {t('badges.deleted')}
                        </Badge>
                      )}
                    </TableCell>
                  );
                case 'vehicleCount':
                case 'modelCount':
                  return (
                    <TableCell
                      key={col.key}
                      className="text-right tabular-nums text-[13px] text-muted-foreground"
                    >
                      {m[col.key]}
                    </TableCell>
                  );
                default:
                  return null;
              }
            })}
            <RowActionsCell actions={actionsFor('make', m)} />
          </TableRow>
        ))}
      </PanelListTable>

      <VehicleNameDialog
        dialog={nameDialog}
        error={nameError}
        saving={nameSaving}
        onChange={name => setNameDialog(d => (d ? { ...d, name } : d))}
        onSave={() => void saveName()}
        onClose={() => setNameDialog(null)}
      />
      <VehicleMergeDialog
        dialog={mergeDialog}
        targets={mergeDialog ? mergeTargets(mergeDialog) : []}
        error={mergeError}
        saving={mergeMake.isPending || mergeModel.isPending}
        onTarget={targetId => setMergeDialog(d => (d ? { ...d, targetId } : d))}
        onMerge={() => void runMerge()}
        onClose={() => setMergeDialog(null)}
      />
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

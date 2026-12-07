'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Warehouse as WarehouseIcon } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';
import { TableCell } from '@/components/ui/table';
import type { BranchRow } from '@/lib/panel-schemas/branch';
import { WAREHOUSE_PANEL_SCHEMA, type WarehouseRow } from '@/lib/panel-schemas/warehouse';
import { cn } from '@/lib/utils';
import {
  WAREHOUSE_TYPE_KEYS,
  errorText,
  isKnownKey,
  useInfraList,
  useInvalidateInfra,
} from './infra-data';
import {
  InfraDeletedBanner,
  InfraFormError,
  InfraListTab,
  type InfraColumn,
  type InfraEditorProps,
} from './InfraListTab';

const COLUMNS: readonly InfraColumn[] = [
  { key: 'name', labelKey: 'warehouses.colName' },
  { key: 'type', labelKey: 'warehouses.colType' },
  { key: 'branch', labelKey: 'warehouses.colBranch' },
  { key: 'isMain', labelKey: 'warehouses.colIsMain' },
];

const matches = (w: WarehouseRow, q: string) => w.name.toLowerCase().includes(q);

export default function WarehousesTab() {
  const { t } = useTranslation('infrastructure');
  const invalidate = useInvalidateInfra();
  // Назви філій — зокрема позначених на видалення: склад видаленої філії не показує «—».
  const { data: branches } = useInfraList<BranchRow>('branches', true);
  // Активні склади — для попередження «основний буде знятий з …» у картці.
  const { data: activeWarehouses } = useInfraList<WarehouseRow>('warehouses', false);
  const branchName = useCallback(
    (id: string) => branches?.find(b => b.id === id)?.name ?? t('common.dash'),
    [branches, t],
  );
  const typeLabel = useCallback(
    (type: string) => (isKnownKey(WAREHOUSE_TYPE_KEYS, type) ? t(`warehouseType.${type}`) : type),
    [t],
  );

  // «Зробити основним» — з прапорця рядка й з панелі; помилка — у смузі над таблицею.
  const [mainError, setMainError] = useState('');
  const [makingMainId, setMakingMainId] = useState<string | null>(null);
  const makingMainRef = useRef(false);
  const makeMain = useCallback(
    async (w: WarehouseRow) => {
      if (w.isMain || w.deletedAt || makingMainRef.current) return;
      makingMainRef.current = true;
      setMakingMainId(w.id);
      setMainError('');
      try {
        await apiFetch<WarehouseRow>(`/warehouses/${w.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isMain: true }),
        });
        invalidate();
      } catch (e: unknown) {
        setMainError(errorText(e, t('common.error')));
      } finally {
        makingMainRef.current = false;
        setMakingMainId(null);
      }
    },
    [invalidate, t],
  );

  const renderCell = useCallback(
    (w: WarehouseRow, key: string) => {
      switch (key) {
        case 'type':
          return (
            <TableCell key="type" className="text-[13px] text-muted-foreground">
              {typeLabel(w.type)}
            </TableCell>
          );
        case 'branch':
          return (
            <TableCell key="branch" className="text-[13px] text-muted-foreground">
              {branchName(w.branchId)}
            </TableCell>
          );
        case 'isMain':
          return (
            // Прапорець — власна дія: клік по ньому рядок не відкриває.
            <TableCell key="isMain" onClick={e => e.stopPropagation()}>
              {!w.deletedAt && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={w.isMain}
                  title={w.isMain ? t('warehouses.isMainTitle') : t('warehouses.makeMain')}
                  aria-label={w.isMain ? t('warehouses.isMainTitle') : t('warehouses.makeMain')}
                  disabled={makingMainId !== null}
                  onClick={() => void makeMain(w)}
                  className={cn(
                    'w-4 h-4 rounded border-2 flex items-center justify-center',
                    w.isMain
                      ? 'bg-primary border-primary'
                      : 'border-border hover:border-primary/60',
                  )}
                >
                  {w.isMain && <span className="block w-2 h-2 rounded-sm bg-white" />}
                </button>
              )}
            </TableCell>
          );
        default:
          return null;
      }
    },
    [typeLabel, branchName, makeMain, makingMainId, t],
  );

  const panelOverrides = useCallback(
    (w: WarehouseRow) => ({
      type: () => typeLabel(w.type),
      branchId: () => branchName(w.branchId),
      isMain: () => (w.isMain ? t('panel.yes') : t('panel.no')),
    }),
    [typeLabel, branchName, t],
  );

  const extraPanelActions = useCallback(
    (w: WarehouseRow) =>
      w.isMain ? null : (
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          loading={makingMainId === w.id}
          disabled={makingMainId !== null}
          onClick={() => void makeMain(w)}
        >
          {t('warehouses.makeMain')}
        </Button>
      ),
    [makeMain, makingMainId, t],
  );

  return (
    <InfraListTab<WarehouseRow>
      kind="warehouses"
      columns={COLUMNS}
      matches={matches}
      renderCell={renderCell}
      schema={WAREHOUSE_PANEL_SCHEMA}
      panelOverrides={panelOverrides}
      panelSubtitle={w => typeLabel(w.type)}
      extraPanelActions={extraPanelActions}
      emptyIcon={WarehouseIcon}
      externalError={mainError}
      renderEditor={p => (
        <WarehouseModal {...p} branches={branches ?? []} warehouses={activeWarehouses ?? []} />
      )}
    />
  );
}

function WarehouseModal({
  open,
  item,
  readOnly,
  onClose,
  branches,
  warehouses,
}: InfraEditorProps<WarehouseRow> & { branches: BranchRow[]; warehouses: WarehouseRow[] }) {
  const { t } = useTranslation('infrastructure');
  const invalidate = useInvalidateInfra();
  const [branchId, setBranchId] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<WarehouseRow['type']>('MAIN');
  const [isMain, setIsMain] = useState(false);
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');

  // Новий склад — лише в активній філії; у відкритому — його філія, навіть позначена на видалення.
  const branchOptions = useMemo(
    () => branches.filter(b => !b.deletedAt || b.id === item?.branchId),
    [branches, item?.branchId],
  );
  const firstActiveBranchId = branches.find(b => !b.deletedAt)?.id ?? '';

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setBranchId(item?.branchId ?? firstActiveBranchId);
    setName(item?.name ?? '');
    setType(item?.type ?? 'MAIN');
    setIsMain(item?.isMain ?? false);
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);
  // Філії довантажились уже після відкриття нового складу — підставити першу.
  useEffect(() => {
    if (open && !item && !branchId && firstActiveBranchId) setBranchId(firstActiveBranchId);
  }, [open, item, branchId, firstActiveBranchId]);

  const currentMain = warehouses.find(w => w.isMain && !w.deletedAt);
  const anotherMainExists = !!currentMain && currentMain.id !== item?.id;

  const canSave = !readOnly && !!name.trim() && !!branchId;
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      // UpdateWarehouseDto не дозволяє branchId — філія складу незмінна після створення.
      const body = item ? { name, type, isMain } : { branchId, name, type, isMain };
      await apiFetch<WarehouseRow>(item ? `/warehouses/${item.id}` : '/warehouses', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      });
      invalidate();
      onClose();
    } catch (e: unknown) {
      setError(errorText(e, t('common.saveError')));
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        readOnly
          ? t('warehouses.modalTitleView')
          : item
            ? t('warehouses.modalTitleEdit')
            : t('warehouses.modalTitleNew')
      }
      onSubmit={() => void save()}
      footer={
        readOnly ? undefined : (
          <Button
            onClick={() => void save()}
            loading={saving}
            disabled={!canSave}
            className="w-full"
          >
            {t('common.save')}
          </Button>
        )
      }
    >
      {readOnly && <InfraDeletedBanner className="mb-4" />}
      <InfraFormError message={error} />
      <fieldset disabled={readOnly} className="space-y-4">
        <Select
          label={t('warehouses.fieldBranch')}
          required
          // Філія складу незмінна після створення (UpdateWarehouseDto без branchId).
          disabled={readOnly || !!item}
          value={branchId}
          onChange={e => setBranchId(e.target.value)}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {branchOptions.map(b => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </Select>
        <Input
          label={t('warehouses.fieldName')}
          required
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder={t('warehouses.namePlaceholder')}
          className="h-8 text-[13px]"
        />
        <Select
          label={t('warehouses.fieldType')}
          required
          value={type}
          onChange={e => setType(e.target.value as WarehouseRow['type'])}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {WAREHOUSE_TYPE_KEYS.map(k => (
            <option key={k} value={k}>
              {t(`warehouseType.${k}`)}
            </option>
          ))}
        </Select>
        <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
          <input
            type="checkbox"
            checked={isMain}
            onChange={e => setIsMain(e.target.checked)}
            className="w-4 h-4 accent-primary"
          />
          <span className="text-foreground">{t('warehouses.checkboxMain')}</span>
        </label>
        {!readOnly && isMain && anotherMainExists && (
          <p className="text-xs text-warning-text bg-warning-subtle border border-warning-border rounded-lg px-3 py-2">
            {t('warehouses.mainWillBeUnset', { name: currentMain.name })}
          </p>
        )}
      </fieldset>
    </Modal>
  );
}

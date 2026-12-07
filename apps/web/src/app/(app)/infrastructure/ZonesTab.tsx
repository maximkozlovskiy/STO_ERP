'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LayoutGrid } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { TableCell } from '@/components/ui/table';
import type { BranchRow } from '@/lib/panel-schemas/branch';
import { ZONE_PANEL_SCHEMA, type ZoneRow } from '@/lib/panel-schemas/zone';
import { ZONE_TYPE_KEYS, isKnownKey, useInfraList } from './infra-data';
import {
  InfraFormModal,
  InfraParentSelect,
  useInfraBranchField,
  useInfraSubmit,
} from './infra-form';
import { InfraListTab, type InfraColumn, type InfraEditorProps } from './InfraListTab';

const COLUMNS: readonly InfraColumn[] = [
  { key: 'name', labelKey: 'zones.colName' },
  { key: 'type', labelKey: 'zones.colType' },
  { key: 'branch', labelKey: 'zones.colBranch' },
];

const matches = (z: ZoneRow, q: string) => z.name.toLowerCase().includes(q);

export default function ZonesTab() {
  const { t } = useTranslation('infrastructure');
  // Назви філій — зокрема позначених на видалення: зона видаленої філії не показує «—».
  const { data: branches } = useInfraList<BranchRow>('branches', true);
  const branchName = useCallback(
    (id: string) => branches?.find(b => b.id === id)?.name ?? t('common.dash'),
    [branches, t],
  );
  const typeLabel = useCallback(
    (type: string) => (isKnownKey(ZONE_TYPE_KEYS, type) ? t(`zoneType.${type}`) : type),
    [t],
  );

  const renderCell = useCallback(
    (z: ZoneRow, key: string) => {
      switch (key) {
        case 'type':
          return (
            <TableCell key="type" className="text-[13px] text-muted-foreground">
              {typeLabel(z.type)}
            </TableCell>
          );
        case 'branch':
          return (
            <TableCell key="branch" className="text-[13px] text-muted-foreground">
              {branchName(z.branchId)}
            </TableCell>
          );
        default:
          return null;
      }
    },
    [typeLabel, branchName],
  );

  const panelOverrides = useCallback(
    (z: ZoneRow) => ({
      type: () => typeLabel(z.type),
      branchId: () => branchName(z.branchId),
    }),
    [typeLabel, branchName],
  );

  return (
    <InfraListTab<ZoneRow>
      kind="zones"
      columns={COLUMNS}
      matches={matches}
      renderCell={renderCell}
      schema={ZONE_PANEL_SCHEMA}
      panelOverrides={panelOverrides}
      panelSubtitle={z => typeLabel(z.type)}
      emptyIcon={LayoutGrid}
      renderEditor={p => <ZoneModal {...p} branches={branches ?? []} />}
    />
  );
}

function ZoneModal({
  open,
  item,
  readOnly,
  onClose,
  branches,
}: InfraEditorProps<ZoneRow> & { branches: BranchRow[] }) {
  const { t } = useTranslation('infrastructure');
  const [name, setName] = useState('');
  const [type, setType] = useState<ZoneRow['type']>('MECHANICAL');
  const { branchId, setBranchId, branchOptions } = useInfraBranchField(open, item, branches);
  const { saving, error, submit } = useInfraSubmit({ open, item, onDone: onClose });

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setName(item?.name ?? '');
    setType(item?.type ?? 'MECHANICAL');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);

  const canSave = !readOnly && !!name.trim() && !!branchId;
  const save = () => {
    if (!canSave) return;
    // UpdateZoneDto не дозволяє branchId — філія зони незмінна після створення.
    const body = item ? { name, type } : { branchId, name, type };
    void submit(() =>
      apiFetch<ZoneRow>(item ? `/zones/${item.id}` : '/zones', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify(body),
      }),
    );
  };

  return (
    <InfraFormModal
      kind="zones"
      open={open}
      onClose={onClose}
      readOnly={readOnly}
      isEdit={!!item}
      saving={saving}
      canSave={canSave}
      onSave={save}
      error={error}
    >
      <InfraParentSelect
        label={t('zones.fieldBranch')}
        // Філія зони незмінна після створення (UpdateZoneDto без branchId).
        disabled={readOnly || !!item}
        value={branchId}
        onChange={setBranchId}
        options={branchOptions}
      />
      <Input
        label={t('zones.fieldName')}
        required
        value={name}
        onChange={e => setName(e.target.value)}
        placeholder={t('zones.namePlaceholder')}
        className="h-8 text-[13px]"
      />
      <Select
        label={t('zones.fieldType')}
        required
        value={type}
        onChange={e => setType(e.target.value as ZoneRow['type'])}
        className="h-8 text-[13px] py-0.5 px-2 pr-7"
      >
        {ZONE_TYPE_KEYS.map(k => (
          <option key={k} value={k}>
            {t(`zoneType.${k}`)}
          </option>
        ))}
      </Select>
    </InfraFormModal>
  );
}

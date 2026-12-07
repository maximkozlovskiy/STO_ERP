'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LayoutGrid } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';
import { TableCell } from '@/components/ui/table';
import type { BranchRow } from '@/lib/panel-schemas/branch';
import { ZONE_PANEL_SCHEMA, type ZoneRow } from '@/lib/panel-schemas/zone';
import {
  ZONE_TYPE_KEYS,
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
  const invalidate = useInvalidateInfra();
  const [branchId, setBranchId] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<ZoneRow['type']>('MECHANICAL');
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');

  // Нова зона — лише в активній філії; у відкритій — її філія, навіть позначена на видалення.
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
    setType(item?.type ?? 'MECHANICAL');
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);
  // Філії довантажились уже після відкриття нової зони — підставити першу.
  useEffect(() => {
    if (open && !item && !branchId && firstActiveBranchId) setBranchId(firstActiveBranchId);
  }, [open, item, branchId, firstActiveBranchId]);

  const canSave = !readOnly && !!name.trim() && !!branchId;
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      // UpdateZoneDto не дозволяє branchId — філія зони незмінна після створення.
      const body = item ? { name, type } : { branchId, name, type };
      await apiFetch<ZoneRow>(item ? `/zones/${item.id}` : '/zones', {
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
          ? t('zones.modalTitleView')
          : item
            ? t('zones.modalTitleEdit')
            : t('zones.modalTitleNew')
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
          label={t('zones.fieldBranch')}
          required
          // Філія зони незмінна після створення (UpdateZoneDto без branchId).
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
      </fieldset>
    </Modal>
  );
}

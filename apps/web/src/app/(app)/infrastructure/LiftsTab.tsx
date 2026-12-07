'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Wrench } from 'lucide-react';
import { LIFT_STATUS_DESCRIPTIONS } from '@sto/shared';
import { apiFetch } from '@/lib/api-client';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';
import { TableCell } from '@/components/ui/table';
import { fmtDate } from '@/lib/format';
import type { BranchRow } from '@/lib/panel-schemas/branch';
import { LIFT_PANEL_SCHEMA, type LiftRow } from '@/lib/panel-schemas/lift';
import type { ZoneRow } from '@/lib/panel-schemas/zone';
import { cn, daysUntil } from '@/lib/utils';
import {
  LIFT_STATUS_KEYS,
  LIFT_TYPE_KEYS,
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
  { key: 'name', labelKey: 'lifts.colName' },
  { key: 'type', labelKey: 'lifts.colType' },
  { key: 'status', labelKey: 'lifts.colStatus' },
  { key: 'maxWeight', labelKey: 'lifts.colMaxWeight' },
  { key: 'zone', labelKey: 'lifts.colZone' },
];
const RIGHT_ALIGNED = ['maxWeight'] as const;

const LIFT_STATUS_BADGE: Record<LiftRow['status'], BadgeVariant> = {
  ACTIVE: 'success',
  MAINTENANCE: 'warning',
  BROKEN: 'destructive',
  DECOMMISSIONED: 'secondary',
};

const matches = (l: LiftRow, q: string) => l.name.toLowerCase().includes(q);

/** Наступне ТО в найближчі 14 днів — «незабаром». */
function isWithin14Days(value: string | null | undefined, nowMs: number): boolean {
  const diff = daysUntil(value, nowMs);
  return diff !== null && diff >= 0 && diff <= 14;
}

export default function LiftsTab() {
  const { t } = useTranslation('infrastructure');
  // nowMs з useEffect замість Date.now() у рендері — без розбіжності гідратації.
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    setNowMs(Date.now());
  }, []);

  // Назви зон і філій — зокрема позначених на видалення: пост видаленої зони не показує «—».
  const { data: zones } = useInfraList<ZoneRow>('zones', true);
  const { data: branches } = useInfraList<BranchRow>('branches', true);
  const zoneName = useCallback(
    (id: string) => zones?.find(z => z.id === id)?.name ?? t('common.dash'),
    [zones, t],
  );
  const branchName = useCallback(
    (id: string) => branches?.find(b => b.id === id)?.name ?? t('common.dash'),
    [branches, t],
  );
  const typeLabel = useCallback(
    (type: string) => (isKnownKey(LIFT_TYPE_KEYS, type) ? t(`liftType.${type}`) : type),
    [t],
  );
  const statusBadge = useCallback(
    (status: LiftRow['status']) => (
      <Badge
        variant={LIFT_STATUS_BADGE[status] ?? 'secondary'}
        dot
        tooltip={LIFT_STATUS_DESCRIPTIONS[status]}
      >
        {isKnownKey(LIFT_STATUS_KEYS, status) ? t(`liftStatus.${status}`) : status}
      </Badge>
    ),
    [t],
  );

  const renderCell = useCallback(
    (l: LiftRow, key: string) => {
      switch (key) {
        case 'type':
          return (
            <TableCell key="type" className="text-[13px] text-muted-foreground">
              {typeLabel(l.type)}
            </TableCell>
          );
        case 'status':
          return <TableCell key="status">{statusBadge(l.status)}</TableCell>;
        case 'maxWeight':
          return (
            <TableCell
              key="maxWeight"
              className="text-[13px] text-right tabular-nums text-muted-foreground"
            >
              {l.maxWeightKg ?? t('common.dash')}
            </TableCell>
          );
        case 'zone':
          return (
            <TableCell key="zone" className="text-[13px] text-muted-foreground">
              {zoneName(l.zoneId)}
            </TableCell>
          );
        default:
          return null;
      }
    },
    [typeLabel, statusBadge, zoneName, t],
  );

  const panelOverrides = useCallback(
    (l: LiftRow) => ({
      status: () => statusBadge(l.status),
      type: () => typeLabel(l.type),
      zoneId: () => zoneName(l.zoneId),
      branchId: () => branchName(l.branchId),
      nextMaintenanceDate: () => {
        if (!l.nextMaintenanceDate) return undefined;
        const soon = isWithin14Days(l.nextMaintenanceDate, nowMs);
        return (
          <span className={cn(soon && 'text-warning font-medium')}>
            {fmtDate(l.nextMaintenanceDate)}
            {soon && <span className="ml-1 text-xs">{t('lifts.detailSoon')}</span>}
          </span>
        );
      },
    }),
    [statusBadge, typeLabel, zoneName, branchName, nowMs, t],
  );

  return (
    <InfraListTab<LiftRow>
      kind="lifts"
      columns={COLUMNS}
      rightAligned={RIGHT_ALIGNED}
      matches={matches}
      renderCell={renderCell}
      schema={LIFT_PANEL_SCHEMA}
      panelOverrides={panelOverrides}
      panelSubtitle={l => zoneName(l.zoneId)}
      emptyIcon={Wrench}
      renderEditor={p => <LiftModal {...p} zones={zones ?? []} />}
    />
  );
}

interface LiftForm {
  zoneId: string;
  name: string;
  type: LiftRow['type'];
  status: LiftRow['status'];
  maxWeightKg: string;
  serialNumber: string;
  purchaseDate: string;
  warrantyUntil: string;
  maintenanceIntervalDays: string;
  lastMaintenanceDate: string;
}

const dateOnly = (v: string | null | undefined) => (v ? v.slice(0, 10) : '');
const numText = (v: number | null | undefined) => (v != null ? String(v) : '');

function formFrom(l: LiftRow | null, firstZoneId: string): LiftForm {
  return {
    zoneId: l?.zoneId ?? firstZoneId,
    name: l?.name ?? '',
    type: l?.type ?? 'TWO_POST',
    status: l?.status ?? 'ACTIVE',
    maxWeightKg: numText(l?.maxWeightKg),
    serialNumber: l?.serialNumber ?? '',
    purchaseDate: dateOnly(l?.purchaseDate),
    warrantyUntil: dateOnly(l?.warrantyUntil),
    maintenanceIntervalDays: numText(l?.maintenanceIntervalDays),
    lastMaintenanceDate: dateOnly(l?.lastMaintenanceDate),
  };
}

function LiftModal({
  open,
  item,
  readOnly,
  onClose,
  zones,
}: InfraEditorProps<LiftRow> & { zones: ZoneRow[] }) {
  const { t } = useTranslation('infrastructure');
  const invalidate = useInvalidateInfra();
  const firstActiveZoneId = zones.find(z => !z.deletedAt)?.id ?? '';
  const [form, setForm] = useState<LiftForm>(() => formFrom(null, ''));
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');
  const [createdId, setCreatedId] = useState<string | null>(null);
  const set = <K extends keyof LiftForm>(key: K, value: LiftForm[K]) =>
    setForm(f => ({ ...f, [key]: value }));

  // Новий пост — лише в активній зоні; у відкритому — його зона, навіть позначена на видалення.
  const zoneOptions = useMemo(
    () => zones.filter(z => !z.deletedAt || z.id === item?.zoneId),
    [zones, item?.zoneId],
  );

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setForm(formFrom(item, firstActiveZoneId));
    setError('');
    setCreatedId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);
  // Зони довантажились уже після відкриття нового поста — підставити першу.
  useEffect(() => {
    if (open && !item && !form.zoneId && firstActiveZoneId)
      setForm(f => ({ ...f, zoneId: firstActiveZoneId }));
  }, [open, item, form.zoneId, firstActiveZoneId]);

  const canSave = !readOnly && !!form.name.trim() && !!form.zoneId;
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    const weight = form.maxWeightKg ? Number(form.maxWeightKg) : undefined;
    if (weight !== undefined && (!Number.isFinite(weight) || weight <= 0)) {
      setError(t('lifts.maxWeightPositive'));
      return;
    }
    const interval = form.maintenanceIntervalDays
      ? Number(form.maintenanceIntervalDays)
      : undefined;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    // Паспорт поста й статус — лише в UpdateLiftDto (CreateLiftDto їх не приймає).
    const passport = {
      status: form.status,
      serialNumber: form.serialNumber || undefined,
      purchaseDate: form.purchaseDate || undefined,
      warrantyUntil: form.warrantyUntil || undefined,
      maintenanceIntervalDays: interval,
      lastMaintenanceDate: form.lastMaintenanceDate || undefined,
    };
    // Пост уже створено цим вікном, а впав лише паспорт — повторне збереження його правка, не дубль.
    const editId = item?.id ?? createdId;
    try {
      if (editId) {
        // UpdateLiftDto не дозволяє zoneId — зона поста незмінна після створення.
        await apiFetch<LiftRow>(`/lifts/${editId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: form.name,
            type: form.type,
            maxWeightKg: weight,
            ...passport,
          }),
        });
      } else {
        const created = await apiFetch<LiftRow>('/lifts', {
          method: 'POST',
          body: JSON.stringify({
            zoneId: form.zoneId,
            name: form.name,
            type: form.type,
            maxWeightKg: weight,
          }),
        });
        setCreatedId(created.id);
        // Паспорт, заповнений одразу при створенні, — другим запитом (раніше POST з ним давав 400).
        const hasPassport =
          form.status !== 'ACTIVE' ||
          Object.entries(passport).some(([k, v]) => k !== 'status' && v !== undefined);
        if (hasPassport) {
          await apiFetch<LiftRow>(`/lifts/${created.id}`, {
            method: 'PATCH',
            body: JSON.stringify(passport),
          });
        }
      }
      invalidate();
      onClose();
    } catch (e: unknown) {
      // Пост міг уже створитись (впав лише паспорт) — список однаково оновлюємо.
      invalidate();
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
          ? t('lifts.modalTitleView')
          : item
            ? t('lifts.modalTitleEdit')
            : t('lifts.modalTitleNew')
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
          label={t('lifts.fieldZone')}
          required
          // Зона поста незмінна після створення (UpdateLiftDto без zoneId).
          disabled={readOnly || !!item || !!createdId}
          value={form.zoneId}
          onChange={e => set('zoneId', e.target.value)}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {zoneOptions.map(z => (
            <option key={z.id} value={z.id}>
              {z.name}
            </option>
          ))}
        </Select>
        <Input
          label={t('lifts.fieldName')}
          required
          value={form.name}
          onChange={e => set('name', e.target.value)}
          placeholder={t('lifts.namePlaceholder')}
          className="h-8 text-[13px]"
        />
        <Select
          label={t('lifts.fieldType')}
          required
          value={form.type}
          onChange={e => set('type', e.target.value as LiftRow['type'])}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {LIFT_TYPE_KEYS.map(k => (
            <option key={k} value={k}>
              {t(`liftType.${k}`)}
            </option>
          ))}
        </Select>
        <Select
          label={t('lifts.fieldStatus')}
          required
          value={form.status}
          onChange={e => set('status', e.target.value as LiftRow['status'])}
          className="h-8 text-[13px] py-0.5 px-2 pr-7"
        >
          {LIFT_STATUS_KEYS.map(k => (
            <option key={k} value={k}>
              {t(`liftStatus.${k}`)}
            </option>
          ))}
        </Select>
        <Input
          label={t('lifts.fieldMaxWeight')}
          type="number"
          min="0"
          value={form.maxWeightKg}
          onChange={e => set('maxWeightKg', e.target.value)}
          placeholder={t('lifts.maxWeightPlaceholder')}
          className="h-8 text-[13px]"
        />
        <Input
          label={t('lifts.fieldSerialNumber')}
          value={form.serialNumber}
          onChange={e => set('serialNumber', e.target.value)}
          placeholder={t('lifts.serialNumberPlaceholder')}
          className="h-8 text-[13px]"
        />
        <div className="grid grid-cols-2 gap-3">
          <DatePickerInput
            label={t('lifts.fieldPurchaseDate')}
            value={form.purchaseDate}
            onChange={v => set('purchaseDate', v)}
            disabled={readOnly}
          />
          <DatePickerInput
            label={t('lifts.fieldWarrantyUntil')}
            value={form.warrantyUntil}
            onChange={v => set('warrantyUntil', v)}
            disabled={readOnly}
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Input
            label={t('lifts.fieldMaintenanceInterval')}
            type="number"
            min="0"
            value={form.maintenanceIntervalDays}
            onChange={e => set('maintenanceIntervalDays', e.target.value)}
            placeholder={t('lifts.maintenanceIntervalPlaceholder')}
            className="h-8 text-[13px]"
          />
          <DatePickerInput
            label={t('lifts.fieldLastMaintenance')}
            value={form.lastMaintenanceDate}
            onChange={v => set('lastMaintenanceDate', v)}
            disabled={readOnly}
          />
        </div>
      </fieldset>
    </Modal>
  );
}

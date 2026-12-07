'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Building2 } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { TableCell } from '@/components/ui/table';
import { BRANCH_PANEL_SCHEMA, type BranchRow } from '@/lib/panel-schemas/branch';
import { errorText, useInvalidateInfra } from './infra-data';
import {
  InfraDeletedBanner,
  InfraFormError,
  InfraListTab,
  type InfraColumn,
  type InfraEditorProps,
} from './InfraListTab';

const COLUMNS: readonly InfraColumn[] = [
  { key: 'name', labelKey: 'branches.colName' },
  { key: 'address', labelKey: 'branches.colAddress' },
  { key: 'timezone', labelKey: 'branches.colTimezone' },
];

const matches = (b: BranchRow, q: string) =>
  b.name.toLowerCase().includes(q) || b.address.toLowerCase().includes(q);

const noOverrides = () => ({});

function renderCell(b: BranchRow, key: string) {
  switch (key) {
    case 'address':
      return (
        <TableCell key="address" className="text-[13px] text-muted-foreground">
          {b.address}
        </TableCell>
      );
    case 'timezone':
      return (
        <TableCell key="timezone" className="text-[13px] text-muted-foreground">
          {b.timezone}
        </TableCell>
      );
    default:
      return null;
  }
}

export default function BranchesTab() {
  return (
    <InfraListTab<BranchRow>
      kind="branches"
      columns={COLUMNS}
      matches={matches}
      renderCell={renderCell}
      schema={BRANCH_PANEL_SCHEMA}
      panelOverrides={noOverrides}
      emptyIcon={Building2}
      renderEditor={p => <BranchModal {...p} />}
    />
  );
}

function BranchModal({ open, item, readOnly, onClose }: InfraEditorProps<BranchRow>) {
  const { t } = useTranslation('infrastructure');
  const invalidate = useInvalidateInfra();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [saving, setSaving] = useState(false);
  // Подвійний клік / Ctrl+Enter до перемальовки — один запит (стан `saving` ще старий).
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');

  // Форма — з рядка при кожному відкритті й при переході на інший рядок (не при оновленні списку).
  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setName(item?.name ?? '');
    setAddress(item?.address ?? '');
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);

  const canSave = !readOnly && !!name.trim() && !!address.trim();
  const save = async () => {
    if (!canSave || inFlightRef.current) return;
    inFlightRef.current = true;
    setSaving(true);
    setError('');
    try {
      await apiFetch<BranchRow>(item ? `/branches/${item.id}` : '/branches', {
        method: item ? 'PATCH' : 'POST',
        body: JSON.stringify({ name, address }),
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
          ? t('branches.modalTitleView')
          : item
            ? t('branches.modalTitleEdit')
            : t('branches.modalTitleNew')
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
        <Input
          label={t('branches.fieldName')}
          required
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder={t('branches.namePlaceholder')}
          className="h-8 text-[13px]"
        />
        <Input
          label={t('branches.fieldAddress')}
          required
          value={address}
          onChange={e => setAddress(e.target.value)}
          placeholder={t('branches.addressPlaceholder')}
          className="h-8 text-[13px]"
        />
      </fieldset>
    </Modal>
  );
}

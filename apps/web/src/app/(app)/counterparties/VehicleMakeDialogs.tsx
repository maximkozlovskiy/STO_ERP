'use client';

import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';

/** Запис довідника марок: марка чи модель (BR-VEH-006…013). */
export type VehicleDirectoryKind = 'make' | 'model';
export interface VehicleDirectoryEntry {
  id: string;
  name: string;
  vehicleCount: number;
  deletedAt?: string | null;
}
/** Вікно назви: нова марка / модель (`id` — `null`) чи перейменування. */
export interface VehicleNameDialogState {
  kind: VehicleDirectoryKind;
  id: string | null;
  name: string;
}
/** Вікно злиття: що зливаємо і куди (`targetId` — порожній, доки не обрано). */
export interface VehicleMergeDialogState {
  kind: VehicleDirectoryKind;
  source: VehicleDirectoryEntry;
  targetId: string;
}

function DialogError({ text }: { text: string }) {
  if (!text) return null;
  return (
    <div
      role="alert"
      className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
    >
      {text}
    </div>
  );
}

/** Вікно назви марки чи моделі: створення й перейменування (Enter — зберегти). */
export function VehicleNameDialog({
  dialog,
  error,
  saving,
  onChange,
  onSave,
  onClose,
}: {
  dialog: VehicleNameDialogState | null;
  error: string;
  saving: boolean;
  onChange: (name: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('counterparties');
  const label = (key: string) => (dialog ? t(`vehicleMakesTab.${dialog.kind}.${key}`) : '');
  return (
    <Modal
      open={dialog !== null}
      onClose={onClose}
      title={dialog ? label(dialog.id ? 'renameTitle' : 'createTitle') : undefined}
      footer={
        <Button
          onClick={onSave}
          loading={saving}
          disabled={!dialog?.name.trim()}
          className="w-full"
        >
          {t('vehicleMakesTab.save')}
        </Button>
      }
    >
      <DialogError text={error} />
      {dialog && (
        <Input
          label={label('nameLabel')}
          required
          value={dialog.name}
          maxLength={100}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') onSave();
          }}
          autoFocus
          className="h-8 text-[13px]"
        />
      )}
    </Modal>
  );
}

/** Вікно злиття марки чи моделі в іншу живу (BR-VEH-010): ціль, підказка, кнопка «Злити». */
export function VehicleMergeDialog({
  dialog,
  targets,
  error,
  saving,
  onTarget,
  onMerge,
  onClose,
}: {
  dialog: VehicleMergeDialogState | null;
  targets: readonly VehicleDirectoryEntry[];
  error: string;
  saving: boolean;
  onTarget: (targetId: string) => void;
  onMerge: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('counterparties');
  return (
    <Modal
      open={dialog !== null}
      onClose={onClose}
      title={dialog ? t(`vehicleMakesTab.${dialog.kind}.mergeTitle`) : undefined}
      footer={
        <Button onClick={onMerge} loading={saving} disabled={!dialog?.targetId} className="w-full">
          {t('vehicleMakesTab.mergeAction')}
        </Button>
      }
    >
      <DialogError text={error} />
      {dialog && (
        <div className="space-y-3">
          <p className="text-[13px] text-muted-foreground">
            {t('vehicleMakesTab.mergeHint', {
              source: dialog.source.name,
              count: dialog.source.vehicleCount,
            })}
          </p>
          <Select
            id="vehicle-directory-merge-target"
            label={t(`vehicleMakesTab.${dialog.kind}.mergeTarget`)}
            required
            value={dialog.targetId}
            onChange={e => onTarget(e.target.value)}
          >
            <option value="">{t('vehicleMakesTab.mergeTargetPlaceholder')}</option>
            {targets.map(e => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </Select>
        </div>
      )}
    </Modal>
  );
}

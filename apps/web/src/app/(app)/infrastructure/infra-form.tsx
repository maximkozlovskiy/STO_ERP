'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Select } from '@/components/ui/select';
import type { BranchRow } from '@/lib/panel-schemas/branch';
import { errorText, useInvalidateInfra, type InfraKind } from './infra-data';
import { InfraDeletedBanner, InfraFormError } from './InfraListTab';

interface InfraSubmitOptions {
  /** Перевірка перед запитом: текст помилки — запиту немає, текст стає помилкою картки. */
  validate?: () => string;
  /** Запит упав — перед показом помилки (пост міг уже створитись: оновити список). */
  onFail?: () => void;
}

/**
 * Збереження картки довідника «Інфраструктура»: один запит за раз (подвійний клік / Ctrl+Enter до
 * перемальовки — стан `saving` ще старий, тому прапорець у ref), після успіху — оновити довідники
 * й закрити картку, після помилки — текст помилки в картці. Помилка скидається при кожному
 * відкритті картки й переході на інший рядок.
 *
 *   const { saving, error, submit } = useInfraSubmit({ open, item, onDone: onClose });
 *   const save = () => { if (canSave) void submit(() => apiFetch(…)); };
 */
export function useInfraSubmit({
  open,
  item,
  onDone,
}: {
  open: boolean;
  item: { id: string } | null;
  onDone: () => void;
}) {
  const { t } = useTranslation('infrastructure');
  const invalidate = useInvalidateInfra();
  const [saving, setSaving] = useState(false);
  const inFlightRef = useRef(false);
  const [error, setError] = useState('');

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (open) setError('');
  }, [open, itemId]);

  const submit = useCallback(
    async (request: () => Promise<unknown>, options?: InfraSubmitOptions) => {
      if (inFlightRef.current) return;
      const invalid = options?.validate?.();
      if (invalid) {
        setError(invalid);
        return;
      }
      inFlightRef.current = true;
      setSaving(true);
      setError('');
      try {
        await request();
        invalidate();
        onDone();
      } catch (e: unknown) {
        options?.onFail?.();
        setError(errorText(e, t('common.saveError')));
      } finally {
        inFlightRef.current = false;
        setSaving(false);
      }
    },
    [invalidate, onDone, t],
  );

  return { saving, error, submit };
}

interface InfraFormModalProps {
  /** Довідник — префікс ключів заголовка (`<kind>.modalTitleView / Edit / New`). */
  kind: InfraKind;
  open: boolean;
  onClose: () => void;
  /** Рядок позначено на видалення — картка лише на перегляд, без кнопки «Зберегти». */
  readOnly: boolean;
  /** Відкрито наявний рядок (не створення нового). */
  isEdit: boolean;
  saving: boolean;
  canSave: boolean;
  onSave: () => void;
  /** Помилка збереження — смуга над полями. */
  error: string;
  /** Поля форми — у `fieldset`, вимкненому в режимі перегляду. */
  children: ReactNode;
}

/**
 * Картка (вікно) рядка довідника «Інфраструктура»: заголовок перегляду / правки / створення,
 * «Зберегти» внизу (Ctrl+Enter — те саме), смуга «позначено на видалення» в режимі перегляду
 * (TECH-DEBT №28), смуга помилки збереження і поля у `fieldset`, вимкненому для перегляду.
 */
export function InfraFormModal({
  kind,
  open,
  onClose,
  readOnly,
  isEdit,
  saving,
  canSave,
  onSave,
  error,
  children,
}: InfraFormModalProps) {
  const { t } = useTranslation('infrastructure');
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={
        readOnly
          ? t(`${kind}.modalTitleView`)
          : isEdit
            ? t(`${kind}.modalTitleEdit`)
            : t(`${kind}.modalTitleNew`)
      }
      onSubmit={onSave}
      footer={
        readOnly ? undefined : (
          <Button onClick={onSave} loading={saving} disabled={!canSave} className="w-full">
            {t('common.save')}
          </Button>
        )
      }
    >
      {readOnly && <InfraDeletedBanner className="mb-4" />}
      <InfraFormError message={error} />
      <fieldset disabled={readOnly} className="space-y-4">
        {children}
      </fieldset>
    </Modal>
  );
}

/**
 * Поле «Філія» картки зони чи складу: новий рядок — лише в активній філії (типово перша активна),
 * відкритий — його філія, навіть позначена на видалення. Значення скидається з рядка при кожному
 * відкритті й переході на інший рядок; філії довантажились уже після відкриття нового рядка —
 * підставляється перша активна.
 */
export function useInfraBranchField(
  open: boolean,
  item: { id: string; branchId: string } | null,
  branches: readonly BranchRow[],
) {
  const [branchId, setBranchId] = useState('');
  const branchOptions = useMemo(
    () => branches.filter(b => !b.deletedAt || b.id === item?.branchId),
    [branches, item?.branchId],
  );
  const firstActiveBranchId = branches.find(b => !b.deletedAt)?.id ?? '';

  const itemId = item?.id ?? null;
  useEffect(() => {
    if (!open) return;
    setBranchId(item?.branchId ?? firstActiveBranchId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- лише відкриття / інший рядок
  }, [open, itemId]);
  useEffect(() => {
    if (open && !item && !branchId && firstActiveBranchId) setBranchId(firstActiveBranchId);
  }, [open, item, branchId, firstActiveBranchId]);

  return { branchId, setBranchId, branchOptions };
}

interface InfraParentSelectProps {
  label: string;
  value: string;
  onChange: (id: string) => void;
  /** Філії / зони, з яких вибирають (`useInfraBranchField().branchOptions`). */
  options: readonly { id: string; name: string }[];
  /** Батька не змінюють після створення (Update*Dto без нього) або картка на перегляді. */
  disabled: boolean;
}

/** Обов'язковий вибір «батька» рядка довідника (філія зони чи складу, зона поста). */
export function InfraParentSelect({
  label,
  value,
  onChange,
  options,
  disabled,
}: InfraParentSelectProps) {
  return (
    <Select
      label={label}
      required
      disabled={disabled}
      value={value}
      onChange={e => onChange(e.target.value)}
      className="h-8 text-[13px] py-0.5 px-2 pr-7"
    >
      {options.map(o => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </Select>
  );
}

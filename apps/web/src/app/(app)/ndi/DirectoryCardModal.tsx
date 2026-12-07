'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';

/**
 * Збереження картки довідника: один запит за раз (подвійний клік чи Enter до перемальовки не шле
 * другий — ref, а не стан `saving`), помилка сервера — у смугу картки, спінер на «Зберегти».
 * `run(task)` — перевірки форми робить сама картка ДО виклику.
 */
export function useCardSave() {
  const { t } = useTranslation('ndi');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const busyRef = useRef(false);

  const run = useCallback(
    async (task: () => Promise<void>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setSaving(true);
      setError('');
      try {
        await task();
      } catch (e: unknown) {
        setError(e instanceof Error && e.message ? e.message : t('common.error'));
      } finally {
        busyRef.current = false;
        setSaving(false);
      }
    },
    [t],
  );

  return { saving, error, setError, run };
}

/**
 * Вікно картки довідника НДІ: заголовок, смуга помилки збереження, «Скасувати» і «Зберегти»
 * (клавіатурне «Зберегти» вікна — `onSubmit` — теж).
 */
export function DirectoryCardModal({
  open,
  onClose,
  title,
  onSave,
  saving,
  error,
  saveDisabled = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  onSave: () => void;
  saving: boolean;
  error: string;
  saveDisabled?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation('ndi');
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      onSubmit={onSave}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={onSave} loading={saving} disabled={saveDisabled}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      {error && (
        <div
          role="alert"
          className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2"
        >
          {error}
        </div>
      )}
      <div className="space-y-4">{children}</div>
    </Modal>
  );
}

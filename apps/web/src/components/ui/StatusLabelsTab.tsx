'use client';

import { useState } from 'react';
import { Plus, Pencil, Trash2, Tag, RotateCcw } from 'lucide-react';
import { apiFetch } from '@/lib/api-client';
import type { RefCacheKey } from '@/lib/ref-cache';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { EmptyState } from '@/components/ui/empty-state';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { ShowDeletedToggle } from '@/components/ui/list-toolbar';
import { useConfirm } from '@/hooks/useConfirm';
import { useDeletableRefList } from '@/hooks/useDeletableRefList';
import { useRemoveRestore } from '@/hooks/useRemoveRestore';
import { cn } from '@/lib/utils';
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from '@/components/ui/table';

/** Кастомна кольорова мітка довідника (статус товару, статус контрагента). */
export interface StatusLabel {
  id: string;
  name: string;
  color: string;
  deletedAt?: string | null;
}

/** Підписи вкладки — уже перекладені місцем виклику (ключі в просторах імен різні). */
export interface StatusLabelsTabLabels {
  description: string;
  addButton: string;
  colName: string;
  colCount: string;
  active: (count: number) => string;
  archived: (count: number) => string;
  emptyTitle: string;
  emptyDescription: string;
  deleted: string;
  restore: string;
  restored: string;
  markForDeletion: string;
  removeConfirmTitle: string;
  removeConfirmMessage: (assignedCount: number) => string;
  createTitle: string;
  editTitle: string;
  save: string;
  fieldName: string;
  fieldNamePlaceholder: string;
  nameRequired: string;
  color: string;
  colorAria: (color: string) => string;
  customColor: string;
  previewLabel: string;
  previewFallback: string;
  loadError: string;
  saveError: string;
  deleteError: string;
  restoreError: string;
}

export const STATUS_LABEL_DEFAULT_COLOR = '#6b7280';

/** Пресет-палітра для швидкого вибору кольору мітки. */
const PRESET_COLORS = [
  '#ef4444', // червоний
  '#f59e0b', // бурштиновий
  '#10b981', // зелений
  '#3b82f6', // синій
  '#8b5cf6', // фіолетовий
  '#ec4899', // рожевий
  STATUS_LABEL_DEFAULT_COLOR, // сірий
  '#0ea5e9', // блакитний
] as const;

/**
 * Вкладка кольорових міток довідника: список із «Показати видалені», створення, правка, видалення
 * й відновлення. Кеш довідника (`cacheKey`) тримає лише активні мітки й оновлюється і з режиму
 * з видаленими (`useDeletableRefList`) — інакше вибір статусу в картці бачив видалений і не бачив
 * відновленого.
 */
export function StatusLabelsTab<T extends StatusLabel>({
  basePath,
  cacheKey,
  countOf,
  labels,
}: {
  /** Шлях ресурсу: `/good-statuses`. */
  basePath: string;
  cacheKey: RefCacheKey;
  /** Скільки записів позначено міткою (колонка й текст підтвердження видалення). */
  countOf: (status: T) => number;
  labels: StatusLabelsTabLabels;
}) {
  const { confirm, dialogProps } = useConfirm();
  const [showDeleted, setShowDeleted] = useState(false);
  const [modal, setModal] = useState(false);
  const [editStatus, setEditStatus] = useState<T | null>(null);
  const [form, setForm] = useState({ name: '', color: STATUS_LABEL_DEFAULT_COLOR });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const {
    items: statuses,
    loading,
    reload,
  } = useDeletableRefList<T>({
    url: basePath,
    urlWithDeleted: `${basePath}?showDeleted=true`,
    cacheKey,
    showDeleted,
    setError,
    loadErrorText: labels.loadError,
  });

  const { deletingId, restoringIds, remove, restore } = useRemoveRestore({
    basePath,
    confirm,
    afterChange: reload,
    setError,
    fallbackError: { remove: labels.deleteError, restore: labels.restoreError },
  });

  const openCreate = () => {
    setEditStatus(null);
    setForm({ name: '', color: STATUS_LABEL_DEFAULT_COLOR });
    setError('');
    setModal(true);
  };
  const openEdit = (s: T) => {
    setEditStatus(s);
    setForm({ name: s.name, color: s.color ?? STATUS_LABEL_DEFAULT_COLOR });
    setError('');
    setModal(true);
  };

  // `void` в onClick: обробник сам ловить помилку й показує її банером — проміс нікому не потрібен.
  const save = async () => {
    if (!form.name.trim()) {
      setError(labels.nameRequired);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = { name: form.name.trim(), color: form.color };
      await apiFetch<T>(editStatus ? `${basePath}/${editStatus.id}` : basePath, {
        method: editStatus ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      });
      setModal(false);
      reload();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : labels.saveError);
    } finally {
      setSaving(false);
    }
  };

  const saveButton = (
    <Button
      onClick={() => void save()}
      loading={saving}
      disabled={!form.name.trim()}
      className="w-full"
    >
      {labels.save}
    </Button>
  );

  const activeCount = statuses.filter(s => !s.deletedAt).length;
  const deletedCount = statuses.filter(s => !!s.deletedAt).length;

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-2">
      {!modal && error && (
        <div className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2.5">
          {error}
        </div>
      )}
      <div className="flex items-center justify-between gap-3 shrink-0">
        <p className="text-[13px] text-muted-foreground">{labels.description}</p>
        <div className="flex items-center gap-2">
          <ShowDeletedToggle shown={showDeleted} onToggle={() => setShowDeleted(d => !d)} />
          <Button leftIcon={<Plus className="h-4 w-4" />} onClick={openCreate}>
            {labels.addButton}
          </Button>
        </div>
      </div>

      <div className="flex-1 min-h-0 border border-border rounded-xl bg-surface overflow-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{labels.colName}</TableHead>
              <TableHead>{labels.colCount}</TableHead>
              <TableHead className="text-right">
                {activeCount > 0 && (
                  <span className="text-[12px] text-muted-foreground font-normal">
                    {labels.active(activeCount)}
                    {deletedCount > 0 && !showDeleted && labels.archived(deletedCount)}
                  </span>
                )}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(loading || statuses.length === 0) && (
              <TableRow>
                <TableCell colSpan={3} className={loading ? 'py-10' : 'p-0'}>
                  {loading ? (
                    <Spinner size="md" className="block mx-auto" />
                  ) : (
                    <EmptyState
                      icon={Tag}
                      title={labels.emptyTitle}
                      description={labels.emptyDescription}
                    />
                  )}
                </TableCell>
              </TableRow>
            )}
            {!loading &&
              statuses.map(s => {
                const isDeleted = !!s.deletedAt;
                return (
                  <TableRow
                    key={s.id}
                    className={cn('group', isDeleted && 'opacity-60 bg-secondary/30')}
                  >
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[12px] font-medium text-white"
                          style={{ backgroundColor: s.color ?? STATUS_LABEL_DEFAULT_COLOR }}
                        >
                          {s.name}
                        </span>
                        {isDeleted && <Badge variant="secondary">{labels.deleted}</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="text-[13px] text-muted-foreground tabular-nums">
                        {countOf(s)}
                      </span>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        {isDeleted ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={restoringIds.has(s.id)}
                            disabled={restoringIds.has(s.id)}
                            onClick={() => void restore(s.id, { successToast: labels.restored })}
                            className="text-success/70 hover:text-success hover:bg-success/10"
                            title={labels.restore}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                        ) : (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openEdit(s)}
                              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                              title={labels.editTitle}
                              aria-label={labels.editTitle}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              loading={deletingId === s.id}
                              onClick={() =>
                                void remove(s.id, {
                                  title: labels.removeConfirmTitle,
                                  message: labels.removeConfirmMessage(countOf(s)),
                                  variant: 'destructive',
                                })
                              }
                              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-destructive/70 hover:text-destructive hover:bg-destructive/10"
                              title={labels.markForDeletion}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
          </TableBody>
        </Table>
      </div>

      <Modal
        title={editStatus ? labels.editTitle : labels.createTitle}
        open={modal}
        onClose={() => setModal(false)}
        footer={saveButton}
      >
        {error && (
          <div className="mb-4 text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-3 py-2">
            {error}
          </div>
        )}
        <div className="space-y-4">
          <Input
            label={labels.fieldName}
            required
            value={form.name}
            onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            placeholder={labels.fieldNamePlaceholder}
            autoFocus
            className="h-8 text-[13px]"
          />

          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1.5">
              {labels.color}
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              {PRESET_COLORS.map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setForm(f => ({ ...f, color: c }))}
                  className={cn(
                    'h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                    form.color === c ? 'border-foreground' : 'border-transparent',
                  )}
                  style={{ backgroundColor: c }}
                  aria-label={labels.colorAria(c)}
                />
              ))}
              <input
                type="color"
                value={form.color}
                onChange={e => setForm(f => ({ ...f, color: e.target.value }))}
                className="h-7 w-9 rounded border border-border bg-transparent cursor-pointer"
                aria-label={labels.customColor}
              />
            </div>

            <div className="mt-3 flex items-center gap-2">
              <span className="text-[12px] text-muted-foreground">{labels.previewLabel}</span>
              <span
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[12px] font-medium text-white"
                style={{ backgroundColor: form.color }}
              >
                {form.name.trim() || labels.previewFallback}
              </span>
            </div>
          </div>
        </div>
      </Modal>
      <ConfirmDialog {...dialogProps} />
    </div>
  );
}

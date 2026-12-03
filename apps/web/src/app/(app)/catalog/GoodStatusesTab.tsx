'use client';

import { useTranslation } from 'react-i18next';
import { StatusLabelsTab } from '@/components/ui/StatusLabelsTab';

interface GoodStatus {
  id: string;
  name: string;
  color: string;
  goodCount: number;
  deletedAt?: string | null;
}

/** Кастомні мітки товарів (колір badge у картці товару). */
export default function GoodStatusesTab() {
  const { t } = useTranslation('catalog');
  return (
    <StatusLabelsTab<GoodStatus>
      basePath="/good-statuses"
      cacheKey="cache:good-statuses"
      countOf={s => s.goodCount}
      labels={{
        description: t('goodStatuses.description'),
        addButton: t('goodStatuses.addButton'),
        colName: t('goodStatuses.colName'),
        colCount: t('goodStatuses.colGoods'),
        active: count => t('goodStatuses.active', { count }),
        archived: count => t('goodStatuses.archived', { count }),
        emptyTitle: t('goodStatuses.emptyTitle'),
        emptyDescription: t('goodStatuses.emptyDescription'),
        deleted: t('common.deleted'),
        restore: t('common.restore'),
        restored: t('goodStatuses.restored'),
        markForDeletion: t('common.markForDeletion'),
        removeConfirmTitle: t('goodStatuses.removeConfirmTitle'),
        removeConfirmMessage: count =>
          count
            ? t('goodStatuses.removeConfirmMessageAssigned', { count })
            : t('goodStatuses.removeConfirmMessagePlain'),
        createTitle: t('goodStatuses.createTitle'),
        editTitle: t('goodStatuses.editTitle'),
        save: t('goodStatuses.save'),
        fieldName: t('goodStatuses.fieldName'),
        fieldNamePlaceholder: t('goodStatuses.fieldNamePlaceholder'),
        nameRequired: t('goodStatuses.nameRequired'),
        color: t('goodStatuses.color'),
        colorAria: color => t('goodStatuses.colorAria', { color }),
        customColor: t('goodStatuses.customColor'),
        previewLabel: t('goodStatuses.previewLabel'),
        previewFallback: t('goodStatuses.previewFallback'),
        loadError: t('common.loadError'),
        saveError: t('common.saveError'),
        deleteError: t('common.deleteError'),
        restoreError: t('common.restoreError'),
      }}
    />
  );
}

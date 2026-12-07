'use client';

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiFetch, apiMultipartFetch } from '@/lib/api-client';
import { downloadBlob } from '@/lib/download';
import { fmtMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';

/** Відповідь `POST /xlsx/apply-pricing-from-list`. */
interface PricingImportResult {
  found: number;
  updated: number;
  /** Товари без жодного правила: ціну не змінено (№17). */
  noRule: number;
  notFound: string[];
  details: {
    goodId: string;
    goodName: string;
    sku: string | null;
    costPrice: number;
    oldSalePrice: number;
    newSalePrice: number;
    noRule: boolean;
  }[];
}

const priceChanged = (d: PricingImportResult['details'][number]) =>
  Math.abs(d.oldSalePrice - d.newSalePrice) >= 0.001;

/**
 * «Розцінити список» — вікно з кнопки рядка фільтрів (стандарт списку: розрахунок, що не
 * вміщується в рядок, — вікно, а не картка над таблицею). Шаблон CSV — лише керівникам правил
 * (`canManage`): серверний шаблон закритий для комірника.
 */
export default function PriceListImportModal({
  open,
  onClose,
  canManage,
}: {
  open: boolean;
  onClose: () => void;
  canManage: boolean;
}) {
  const { t } = useTranslation('pricingRules');
  const [file, setFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<PricingImportResult | null>(null);
  const [error, setError] = useState('');

  // Нове відкриття — чисте вікно: звіт минулої розцінки не видається за свіжий.
  useEffect(() => {
    if (!open) return;
    setFile(null);
    setResult(null);
    setError('');
  }, [open]);

  const downloadTemplate = async () => {
    try {
      const data = await apiFetch<{ file: string; filename: string }>(
        '/xlsx/templates/pricing-list',
      );
      const bytes = Uint8Array.from(atob(data.file), c => c.charCodeAt(0));
      downloadBlob(new Blob([bytes], { type: 'text/csv; charset=utf-8' }), data.filename);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('errors.template'));
    }
  };

  const run = async () => {
    if (!file) return;
    setImporting(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      // FormData потребує multipart/form-data з boundary, а `apiFetch` ставить application/json.
      setResult(await apiMultipartFetch<PricingImportResult>('/xlsx/apply-pricing-from-list', fd));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('errors.import'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('import.heading')}
      size="lg"
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('import.close')}
          </Button>
          <Button type="button" loading={importing} disabled={!file} onClick={() => void run()}>
            {t('import.run')}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-[12px] text-muted-foreground">
          {t('import.hint')} <code>code</code>, <code>sku</code>, <code>brand</code>,{' '}
          <code>barcode</code>, <code>name</code>
        </p>
        <p className="text-[12px] text-muted-foreground">{t('import.hintLookup')}</p>
        {canManage && (
          <button
            type="button"
            className="text-[12px] text-primary hover:underline"
            onClick={() => void downloadTemplate()}
          >
            {t('import.downloadTemplate')}
          </button>
        )}
        <input
          type="file"
          aria-label={t('import.file')}
          accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
          onChange={e => {
            setFile(e.target.files?.[0] ?? null);
            setResult(null);
            setError('');
          }}
          className="block text-[13px] text-foreground"
        />

        {error && (
          <div
            role="alert"
            className="text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2.5"
          >
            {error}
          </div>
        )}

        {result && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-4 text-[12px]">
              <span className="text-muted-foreground">
                {t('import.found')}{' '}
                <strong className="text-foreground tabular-nums">{result.found}</strong>
              </span>
              <span className="text-muted-foreground">
                {t('import.updated')}{' '}
                <strong className="text-success tabular-nums">{result.updated}</strong>
              </span>
              {result.noRule > 0 && (
                <span className="text-muted-foreground">
                  {t('import.noRuleLabel')}{' '}
                  <strong className="text-warning-text tabular-nums">{result.noRule}</strong>
                </span>
              )}
              {result.notFound.length > 0 && (
                <span className="text-muted-foreground">
                  {t('import.notFoundLabel')}{' '}
                  <strong className="text-destructive tabular-nums">
                    {result.notFound.length}
                  </strong>
                </span>
              )}
            </div>
            {result.notFound.length > 0 && (
              <p className="text-[11px] text-destructive">
                {t('import.notFoundList', { items: result.notFound.join(', ') })}
              </p>
            )}
            {result.details.length > 0 && (
              <div className="rounded-lg border border-border overflow-auto max-h-80">
                <table className="w-full text-[12px]">
                  <thead className="bg-secondary border-b border-border">
                    <tr>
                      <th className="text-left px-3 py-1.5 text-muted-foreground font-medium">
                        {t('import.columns.good')}
                      </th>
                      <th className="text-left px-3 py-1.5 text-muted-foreground font-medium">
                        {t('import.columns.sku')}
                      </th>
                      <th className="text-right px-3 py-1.5 text-muted-foreground font-medium">
                        {t('import.columns.cost')}
                      </th>
                      <th className="text-right px-3 py-1.5 text-muted-foreground font-medium">
                        {t('import.columns.old')}
                      </th>
                      <th className="text-right px-3 py-1.5 text-muted-foreground font-medium">
                        {t('import.columns.new')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {result.details.map(d => (
                      <tr
                        key={d.goodId}
                        className={priceChanged(d) ? 'bg-surface' : 'bg-surface opacity-60'}
                      >
                        <td className="px-3 py-1.5 text-foreground">{d.goodName}</td>
                        <td className="px-3 py-1.5 text-muted-foreground">{d.sku ?? '—'}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
                          {fmtMoney(d.costPrice)}
                        </td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
                          {fmtMoney(d.oldSalePrice)}
                        </td>
                        <td
                          className={cn(
                            'px-3 py-1.5 text-right tabular-nums font-medium',
                            priceChanged(d) ? 'text-foreground' : 'text-muted-foreground',
                          )}
                        >
                          {/* №17: правила немає — ціна та сама, рядок підписаний «без правила». */}
                          {d.noRule ? (
                            <span className="text-warning-text">{t('import.noRule')}</span>
                          ) : (
                            <>{fmtMoney(d.newSalePrice)} ₴</>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

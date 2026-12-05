'use client';

import type { ApiSchema } from '@sto/shared';
import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { invalidateWorkOrderSideEffects } from '@/lib/cache-invalidation';
import { useRequireAuth, useAuth } from '@/lib/auth';
import { apiFetch, apiBlobFetch } from '@/lib/api-client';
import { getCached, setCache } from '@/lib/ref-cache';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Modal, AnimatedBody } from '@/components/ui/modal';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useConfirm } from '@/hooks/useConfirm';
import { DeletedDocumentBanner } from '@/components/ui/DeletedDocumentBanner';
import { Spinner } from '@/components/ui/spinner';
import { CreditCard, Pencil } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fmtMoney, fmtInt, fmtDate, fmtDateTime } from '@/lib/format';
import { useBaseCurrency } from '@/hooks/api/useCash';
import { useUiFeatures } from '@/hooks/useUiFeatures';
import { toast } from '@/lib/toast';
import {
  WO_STATUS_TRANSITIONS,
  WO_PRIORITY_BADGE,
  WO_PRIORITY_DESCRIPTIONS,
  WO_EDITABLE_STATUSES,
  WO_COMPLETION_ACT_STATUSES,
  WO_PAYABLE_STATUSES,
  WO_PREPAYMENT_STATUSES,
  PAYMENT_CREATE_ROLES,
  COMPLETION_ACT_READ_ROLES,
  COMPLETION_ACT_WRITE_ROLES,
  INVOICE_READ_ROLES,
  WORK_ORDER_CLEARABLE_FIELDS,
  patchBodyWithClears,
} from '@sto/shared';
import { ClientPaymentModal } from '@/components/ui/ClientPaymentModal';
import { customerPaySums, invoiceRemaining } from '@/lib/invoice-payment';
import { WorkOrderPrintButtons } from './WorkOrderPrintButtons';
import { woStatusLabel, woPriorityLabel, woCategoryLabel } from '@/i18n/enumLabel';
import { cancelConfirmOptions } from '@/components/ui/work-order/cancel-confirm';
import { INVOICE_PRINT_ROLES, WO_TRANSITION_ROLES } from '@/hooks/useWorkOrderActions';
import { DatePickerInput } from '@/components/ui/date-picker-input';
import { Badge } from '@/components/ui/badge';
import { WorkOrderLinesSection } from './WorkOrderLinesSection';
import { WorkOrderPartsSection } from './WorkOrderPartsSection';
import { useWorkOrderProcurementState } from '@/components/ui/purchase-list/WorkOrderProcurement';
import { WorkOrderMediaSection } from './WorkOrderMediaSection';
import { WarrantySection } from './WarrantySection';
import { WorkOrderTotals } from './WorkOrderTotals';
import { SectionErrorBoundary } from '@/components/ui/SectionErrorBoundary';
import { CommentsSection } from '@/components/ui/CommentsSection';
import { WorkOrderAuditSection, useWorkOrderAudit } from './WorkOrderAuditSection';
import { InvoiceSection, type InvoiceRef, type WorkOrderInvoices } from './InvoiceSection';
import { SaveAsServiceButton } from './SaveAsServiceButton';
import { SERVICE_WRITE_ROLES } from '@/lib/work-order-to-service';
import {
  ACTIVE_MECHANICS_URL,
  activeMechanics,
  executorCacheRows,
} from '@/lib/work-order-mechanics';

// ─── Types ───────────────────────────────────────────────────────────────────

interface WorkOrderMedia {
  id: string;
  workOrderId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: string;
  signedUrl: string;
  createdAt: string;
}

interface WorkOrderLine {
  id: string;
  workOrderId?: string;
  workId: string;
  workName?: string;
  employeeId: string;
  employeeName?: string;
  liftId?: string | null;
  normoHours: number;
  actualHours?: number | null;
  price: number;
  amount: number;
  notes?: string | null;
  createdAt?: string;
}
interface WorkOrderPart {
  id: string;
  workOrderId?: string;
  goodId: string;
  goodName?: string;
  goodInternalCode?: string | null;
  goodSku?: string | null;
  goodBrandName?: string | null;
  unitOfMeasureId?: string | null;
  unitShortName?: string;
  coefficient?: number;
  warehouseId: string;
  quantity: number;
  costPrice?: number | null;
  price: number;
  amount: number;
  createdAt?: string;
}
interface WorkOrderDetail {
  /** Заповнене — наряд позначено на видалення (приходить лише з `?withDeleted=true`). */
  deletedAt?: ApiSchema<'WorkOrderDetailDto'>['deletedAt'];
  id: string;
  orgId?: string;
  number: string;
  status: string;
  branchId: string;
  branchName?: string;
  vehicleId: string;
  vehicleSummary?: string;
  counterpartyId: string;
  counterpartyName?: string;
  contractId?: string | null;
  contractNumber?: string | null;
  liftId?: string | null;
  liftName?: string | null;
  description?: string | null;
  inMileage?: number | null;
  outMileage?: number | null;
  plannedAt?: string | null;
  completedAt?: string | null;
  dueDate?: string | null;
  plannedHours?: number | null;
  actualHours?: number | null;
  priority?: string;
  repairCategory?: string | null;
  clientApproval?: boolean;
  documentDate?: string | null;
  currencyId?: string | null;
  currencyCode?: string | null;
  totalAmountBase?: number | null;
  rateUsed?: number | null;
  totalLabor: number;
  totalActualLabor: number;
  totalParts: number;
  totalAmount: number;
  totalNet?: number;
  totalVat?: number;
  paidAmount: number;
  hasActiveWarranty?: boolean;
  slotStartAt?: string | null;
  slotEndAt?: string | null;
  slotLiftName?: string | null;
  updatedAt?: string;
  lines: WorkOrderLine[];
  parts: WorkOrderPart[];
}

interface CompletionActSummary {
  id: string;
  number: string;
  status: 'DRAFT' | 'SIGNED' | 'CANCELLED';
  signedAt?: string | null;
  signedBy?: string | null;
  clientPhone?: string | null;
  notes?: string | null;
}
interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  role?: string;
  status?: string;
  deletedAt?: string | null;
  /** Категорії робіт механіка (BR-WO-030); у кеші довідника їх немає. */
  workCategoryIds?: readonly string[] | null;
}
interface Good {
  id: string;
  name: string;
  sku?: string;
  salePrice: number;
}
interface Warehouse {
  id: string;
  name: string;
  isMain: boolean;
}

// ─── Inspection ───────────────────────────────────────────────────────────────
interface InspectionPoint {
  name: string;
  value: string;
  unit: string;
  status: 'OK' | 'WARN' | 'CRITICAL';
  notes?: string;
}
interface InspectionReport {
  id: string;
  mileage?: number | null;
  points: InspectionPoint[];
  createdAt: string;
  autoCreatedLines?: number;
}

// ─── Constants ───────────────────────────────────────────────────────────────

// Status labels via woStatusLabel (@/i18n/enumLabel)
const STATUS_COLORS: Record<string, string> = {
  DRAFT: 'bg-secondary text-muted-foreground',
  ESTIMATE: 'bg-warning-subtle text-warning',
  APPROVED: 'bg-primary-subtle text-primary',
  IN_PROGRESS: 'bg-info-subtle text-info-text',
  ON_HOLD: 'bg-warning-subtle text-warning',
  COMPLETED: 'bg-success-subtle text-success',
  INVOICED: 'bg-primary-subtle text-primary',
  PAID: 'bg-success-subtle text-success',
  ARCHIVED: 'bg-secondary text-muted-foreground',
  CANCELLED: 'bg-destructive-subtle text-destructive',
};
// Single source of truth: WO_STATUS_TRANSITIONS in @sto/shared mirrors the
// backend WORK_ORDER_TRANSITIONS map. Local fallback for terminal statuses
// (ARCHIVED/CANCELLED → []) so `?? []` is unnecessary at call sites.
const TRANSITIONS = WO_STATUS_TRANSITIONS;
// FSM transition display labels — keys are status values (logic unchanged), labels resolved
// via t('detail.transitions.<KEY>'). Order preserved for the translated map built in-component.
const TRANSITION_LABEL_KEYS: readonly string[] = [
  'ESTIMATE',
  'APPROVED',
  'IN_PROGRESS',
  'ON_HOLD',
  'COMPLETED',
  'INVOICED',
  'PAID',
  'ARCHIVED',
  'CANCELLED',
  'DRAFT',
];
const TRANSITION_VARIANTS: Record<string, 'default' | 'destructive' | 'outline'> = {
  CANCELLED: 'destructive',
  COMPLETED: 'default',
  PAID: 'default',
  APPROVED: 'default',
  IN_PROGRESS: 'default',
};

// Ролі `GET /work-orders/:id/inspection` і `…/inspection/default-points` (inspection.controller):
// бухгалтер картку наряду відкриває, а огляду не бачить — без перевірки він отримував 403 у консолі.
const INSPECTION_READ_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC'];
// Ролі `GET /warranties/by-work-order/:id` і `POST /warranties`, `POST /warranties/:id/claim`
// (warranties.controller): бухгалтер гарантій наряду не читає, механік — лише читає.
const WARRANTY_BY_WO_READ_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC'];
const WARRANTY_MANAGE_ROLES: readonly string[] = ['OWNER', 'ADMIN', 'RECEPTIONIST'];

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function WorkOrderCardPage() {
  useRequireAuth(['OWNER', 'ADMIN', 'RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT']);
  const { t } = useTranslation('workOrders');
  // Translated FSM transition labels — Object.keys(order) preserved; values via t() (display only).
  const TRANSITION_LABELS = useMemo<Record<string, string>>(
    () => Object.fromEntries(TRANSITION_LABEL_KEYS.map(k => [k, t(`detail.transitions.${k}`)])),
    [t],
  );
  const { confirm, dialogProps } = useConfirm();
  const { employee } = useAuth();
  const { id } = useParams<{ id: string }>();
  // Стан закупівлі рядків — паралельно із самим нарядом, а не після нього (секція товарів
  // монтується лише після завантаження наряду; sto-optimize, водоспад 2.20).
  const procurement = useWorkOrderProcurementState(id);
  const router = useRouter();
  // «Журнал змін» — у першій хвилі запитів сторінки, а не після відповіді наряду.
  const auditEvents = useWorkOrderAudit(id);

  const [wo, setWo] = useState<WorkOrderDetail | null>(null);
  const { data: baseCurrency } = useBaseCurrency();
  const [woLoading, setWoLoading] = useState(true);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);

  const [completionAct, setCompletionAct] = useState<CompletionActSummary | null>(null);
  const [generatingAct, setGeneratingAct] = useState(false);
  const [signingAct, setSigningAct] = useState(false);
  const [cancellingAct, setCancellingAct] = useState(false);
  const [downloadingActPdf, setDownloadingActPdf] = useState(false);

  // undefined = not yet loaded; null = loaded but no invoice; InvoiceRef = present.
  const [invoiceRef, setInvoiceRef] = useState<InvoiceRef | null | undefined>(undefined);
  // Рахунки наряду з платниками й частка замовника (BR-INV-029); null — немає / роль не читає.
  const [payers, setPayers] = useState<WorkOrderInvoices | null | undefined>(undefined);

  const queryClient = useQueryClient();
  const [transitioning, setTransitioning] = useState(false);
  // Вікно «Оплатити» наряду (аванс / оплата, BR-PAY-020).
  const [payOpen, setPayOpen] = useState(false);
  const closePay = useCallback(() => setPayOpen(false), []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [refsError, setRefsError] = useState('');

  // initialWarehouseId зберігається між послідовними додаваннями запчастин — щоб
  // MECHANIC не перевибирав один і той самий склад на кожному додаванні.
  const [initialPartWarehouseId, setInitialPartWarehouseId] = useState('');

  // Inspection state
  const [inspection, setInspection] = useState<InspectionReport | null>(null);
  const [inspectionPoints, setInspectionPoints] = useState<InspectionPoint[]>([]);
  const [showInspection, setShowInspection] = useState(false);
  const [savingInspection, setSavingInspection] = useState(false);
  const [inspMileage, setInspMileage] = useState('');

  const [media, setMedia] = useState<WorkOrderMedia[]>([]);

  const features = useUiFeatures();

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const role = employee?.role ?? '';
  const load = useCallback(() => {
    // Акти й рахунок — лише для ролей, яким сервер їх віддає (механік отримував 403 у консолі на
    // кожне відкриття картки); решті — те саме, що дала б відмова: порожньо / «рахунку немає».
    const canReadActs = COMPLETION_ACT_READ_ROLES.includes(role);
    const canReadInvoice = INVOICE_READ_ROLES.includes(role);
    const canReadInspection = INSPECTION_READ_ROLES.includes(role);
    // Parallel fetch — work-order detail, completion-acts list and inspection report
    // are independent endpoints; previous fire-and-forget pattern coalesced their
    // browser-level scheduling but failed to surface the inspection-load error
    // separately from the WO load error. Promise.all preserves both behaviours.
    // void: кожна вітка має власний обробник відмови (setError / fallback-значення),
    // тому Promise.all тут не може реджектитись і чекати його нема кому.
    void Promise.all([
      apiFetch<WorkOrderDetail>(`/work-orders/${id}?withDeleted=true`).then(
        data => ({ kind: 'wo' as const, data }),
        (e: unknown) => ({ kind: 'wo-error' as const, error: e }),
      ),
      canReadActs
        ? apiFetch<{ items: CompletionActSummary[] }>(`/completion-acts?workOrderId=${id}`).catch(
            (e: unknown) => {
              console.warn('[CompletionAct] load failed:', e);
              return { items: [] as CompletionActSummary[] };
            },
          )
        : Promise.resolve({ items: [] as CompletionActSummary[] }),
      canReadInspection
        ? apiFetch<InspectionReport | null>(`/work-orders/${id}/inspection`).catch(() => null)
        : Promise.resolve(null),
      canReadInvoice
        ? apiFetch<InvoiceRef | null>(`/invoices/from-work-order/${id}/find`).catch(() => null)
        : Promise.resolve(null),
      canReadInvoice
        ? apiFetch<WorkOrderInvoices>(`/invoices/from-work-order/${id}/all`).catch(() => null)
        : Promise.resolve(null),
    ]).then(([woResult, acts, inspectionData, invoiceData, payersData]) => {
      if (!mountedRef.current) return;
      setWoLoading(false);
      if (woResult.kind === 'wo') {
        setWo(woResult.data);
      } else {
        setError(woResult.error instanceof Error ? woResult.error.message : t('detail.loadError'));
      }
      if (acts.items.length > 0) setCompletionAct(acts.items[0]);
      setInspection(inspectionData);
      setInvoiceRef(invoiceData);
      setPayers(payersData);
    });
  }, [id, t, role]);

  // Вторинні дані — медіа (коментарі читає сам `CommentsSection`).
  // «Журнал змін» — useWorkOrderAudit нижче, лише для ролей із доступом (AUDIT_VIEW_ROLES).
  const loadSecondary = useCallback(() => {
    // void: запит має .catch з порожнім fallback — блок медіа просто лишається порожнім.
    void apiFetch<{ items: WorkOrderMedia[] }>(`/work-orders/${id}/media`)
      .catch(() => ({ items: [] as WorkOrderMedia[] }))
      .then(media => {
        if (!mountedRef.current) return;
        setMedia(media.items ?? []);
      });
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);
  // Медіа — після наряду і лише для невидаленого: сервер віддає медіа видаленого наряду 404.
  const woId = wo?.id;
  const woDeleted = !!wo?.deletedAt;
  useEffect(() => {
    if (!woId || woDeleted) return;
    loadSecondary();
  }, [loadSecondary, woId, woDeleted]);

  const loadMedia = useCallback(() => {
    apiFetch<{ items: WorkOrderMedia[] }>(`/work-orders/${id}/media`)
      .then(d => {
        if (mountedRef.current) setMedia(d.items ?? []);
      })
      .catch((e: unknown) => {
        // silent .catch ховало помилки завантаження медіа — debug-ability fix.
        console.warn('Помилка завантаження медіа наряду:', e);
      });
  }, [id]);

  useEffect(() => {
    // Reference data — paint instantly from sessionStorage, refresh in background.
    // Без кешу кожне відкриття картки наряду тягне ~600 рядків (works+employees+warehouses)
    // навіть якщо користувач відкриває третю поспіль картку за хвилину.
    const cachedEmployees = getCached<Employee[]>('cache:employees');
    const cachedWarehouses = getCached<Warehouse[]>('cache:warehouses');
    if (cachedEmployees) setEmployees(activeMechanics(cachedEmployees));
    if (cachedWarehouses) {
      setWarehouses(cachedWarehouses);
      const mainW =
        cachedWarehouses.find(x => x.isMain) ??
        (cachedWarehouses.length === 1 ? cachedWarehouses[0] : null);
      if (mainW) setInitialPartWarehouseId(curr => curr || mainW.id);
    }

    // BR-WO-018: «Виконавець» нового рядка роботи — лише активні механіки (як у картці наряду);
    // збережений виконавець рядка показується ім'ям з відповіді наряду (`employeeName`).
    apiFetch<{ items: Employee[] }>(ACTIVE_MECHANICS_URL)
      .then((r: { items?: Employee[] } | Employee[]) => {
        const arr = activeMechanics(Array.isArray(r) ? r : (r.items ?? []));
        setCache('cache:employees', executorCacheRows(arr));
        if (mountedRef.current) setEmployees(arr);
      })
      .catch((e: unknown) => {
        if (mountedRef.current && !cachedEmployees)
          setRefsError(e instanceof Error ? e.message : t('detail.refsLoadError'));
      });
    apiFetch<Warehouse[]>('/warehouses')
      .then(data => {
        setCache('cache:warehouses', data);
        if (!mountedRef.current) return;
        setWarehouses(data);
        const mainW = data.find(x => x.isMain) ?? (data.length === 1 ? data[0] : null);
        // Preserve a warehouse the user has already chosen manually — only
        // pre-fill when the field is still empty.
        if (mainW) setInitialPartWarehouseId(curr => curr || mainW.id);
      })
      .catch((e: unknown) => {
        if (mountedRef.current && !cachedWarehouses)
          setRefsError(e instanceof Error ? e.message : t('detail.refsLoadError'));
      });
    if (INSPECTION_READ_ROLES.includes(role))
      apiFetch<InspectionPoint[]>(`/work-orders/${id}/inspection/default-points`)
        .then(d => {
          if (mountedRef.current) setInspectionPoints(d);
        })
        .catch((e: unknown) => {
          // silent .catch ховало помилки завантаження inspection-points —
          // debug-ability fix (тісно з review patten 88d2c8d).
          console.warn('Помилка завантаження точок огляду:', e);
        });
  }, [id, t, role]);

  // Усі дії користувача на цій сторінці (transition, saveEdit, handleClone, друк наряду в
  // WorkOrderPrintButtons, generateAct, signAct, downloadActPdf, cancelAct) мають власний catch, який кладе текст
  // помилки у setError — він показується у банері над карткою наряду. Тому в JSX вони
  // викликаються через `void`: проміс нікому не потрібен і реджекту бути не може.
  const transition = async (newStatus: string) => {
    const label = woStatusLabel(newStatus);
    if (!wo) return;
    // BR-WO-025: скасування — те саме підтвердження, що в картці наряду (з «Виконано» —
    // попередження про повернення товарів і сторно боргу).
    const ok = await confirm(
      newStatus === 'CANCELLED'
        ? cancelConfirmOptions(t, wo.status)
        : { title: t('detail.confirmTransition', { label }) },
    );
    if (!ok) return;

    const previousStatus = wo.status;

    // Optimistic update — одразу показуємо новий статус у UI
    setWo(prev => (prev ? { ...prev, status: newStatus } : prev));
    setTransitioning(true);
    setError('');
    try {
      const updated = await apiFetch<Omit<WorkOrderDetail, 'lines' | 'parts'>>(
        `/work-orders/${id}/transition`,
        { method: 'POST', body: JSON.stringify({ status: newStatus }) },
      );
      // transition returns WorkOrderResponseDto (no lines/parts) — merge with existing
      setWo(prev => (prev ? { ...prev, ...updated } : prev));
      // WEB-H1: перехід рухає склад (writeoff) + баланс (CHARGE) → інвалідувати сусідні кеші
      // (інвентар/взаєморозрахунки/звіти/дашборд), інакше інші вкладки застарілі.
      invalidateWorkOrderSideEffects(queryClient);
      if (features.toastEnabled) toast.success(t('detail.statusChanged', { label }));
    } catch (e: unknown) {
      // Rollback
      setWo(prev => (prev ? { ...prev, status: previousStatus } : prev));
      const msg = e instanceof Error ? e.message : t('detail.transitionError');
      setError(msg);
      if (features.toastEnabled) toast.error(msg);
    } finally {
      setTransitioning(false);
    }
  };

  // BR-WO-037: рахунок створено з «Виконано» — наряд переводиться у «Виставлено», як у картці наряду.
  // Бухгалтер статусу не переводить: йому лише рахунок. Збій переходу — рахунок лишається, наряд
  // «Виконано», перевести можна кнопкою статусу в шапці.
  // BR-INV-031: рахунок іншому платнику створено / виставлено / оплачено — борг перейшов між
  // платниками: списки рахунків і баланси в кеші застаріли, наряд і його рахунки — перечитати.
  const reloadAfterPayerAction = useCallback(() => {
    invalidateWorkOrderSideEffects(queryClient);
    load();
  }, [queryClient, load]);

  const handleInvoiceCreated = async (invoiceNumber: string) => {
    if (!wo || wo.status !== 'COMPLETED' || !WO_TRANSITION_ROLES.includes(role)) return;
    // Рахунок уже в стані — шапка показує перехід у «Виставлено»; поки цей перехід у дорозі, кнопки
    // шапки неактивні, інакше другий клік слав би той самий перехід і отримував 400.
    setTransitioning(true);
    try {
      const updated = await apiFetch<Omit<WorkOrderDetail, 'lines' | 'parts'>>(
        `/work-orders/${id}/transition`,
        { method: 'POST', body: JSON.stringify({ status: 'INVOICED' }) },
      );
      setWo(prev => (prev ? { ...prev, ...updated } : prev));
      invalidateWorkOrderSideEffects(queryClient);
    } catch (e: unknown) {
      const reason = e instanceof Error ? e.message : '';
      setError(t('invoice.statusNotChanged', { number: invoiceNumber, reason }));
    } finally {
      setTransitioning(false);
    }
  };

  // Bug #1033: синхронний гейт дій з актом — два кліки в одному такті (до перерендеру з `disabled`)
  // слали два запити, і другий («акт уже існує») лишав червону смугу поруч зі щойно створеним актом.
  const actBusyRef = useRef(false);

  const generateAct = async () => {
    if (actBusyRef.current) return;
    actBusyRef.current = true;
    setGeneratingAct(true);
    setError('');
    try {
      const act = await apiFetch<CompletionActSummary>(`/completion-acts/from-work-order/${id}`, {
        method: 'POST',
      });
      setCompletionAct(act);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.act.generateError'));
    } finally {
      actBusyRef.current = false;
      setGeneratingAct(false);
    }
  };

  const [cloning, setCloning] = useState(false);

  // ── Редагування реквізитів ────────────────────────────────────────────────
  const [editModal, setEditModal] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editForm, setEditForm] = useState({
    documentDate: '',
    priority: '',
    repairCategory: '',
    description: '',
    inMileage: '',
    clientApproval: false,
  });

  const openEditModal = () => {
    if (!wo) return;
    setEditForm({
      documentDate: wo.documentDate ?? '',
      priority: wo.priority ?? 'NORMAL',
      repairCategory: wo.repairCategory ?? '',
      description: wo.description ?? '',
      inMileage: wo.inMileage != null ? String(wo.inMileage) : '',
      clientApproval: wo.clientApproval ?? false,
    });
    setEditModal(true);
  };

  const saveEdit = async () => {
    if (!wo) return;
    setEditSaving(true);
    setError('');
    try {
      const updated = await apiFetch<Partial<WorkOrderDetail>>(`/work-orders/${wo.id}`, {
        method: 'PATCH',
        // Очищений опис (мав значення в `wo`) іде null-ом — інакше ключ зникає з JSON, і PATCH
        // опис не очищає (TECH-DEBT (а)).
        body: JSON.stringify(
          patchBodyWithClears(
            {
              documentDate: editForm.documentDate || undefined,
              priority: editForm.priority || undefined,
              repairCategory: editForm.repairCategory || undefined,
              description: editForm.description || undefined,
              inMileage: editForm.inMileage ? Number(editForm.inMileage) : undefined,
              clientApproval: editForm.clientApproval,
            },
            wo,
            WORK_ORDER_CLEARABLE_FIELDS,
          ),
        ),
      });
      // PATCH returns WorkOrderResponseDto without lines/parts — merge to preserve them
      setWo(prev => (prev ? { ...prev, ...updated } : prev));
      setEditModal(false);
      toast.success(t('detail.requisitesSaved'));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.saveError'));
    } finally {
      setEditSaving(false);
    }
  };

  const handleClone = async () => {
    setCloning(true);
    setError('');
    try {
      const cloned = await apiFetch<{ id: string }>(`/work-orders/${id}/clone`, { method: 'POST' });
      router.push(`/work-orders/${cloned.id}`);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.cloneError'));
    } finally {
      setCloning(false);
    }
  };

  const downloadActPdf = async (actId: string) => {
    setDownloadingActPdf(true);
    setError('');
    try {
      // apiBlobFetch робить silent refresh на 401 (як і друк наряду у WorkOrderPrintButtons).
      const blob = await apiBlobFetch(`/completion-acts/${actId}/pdf`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `act-${completionAct?.number ?? actId}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 100);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.act.pdfError'));
    } finally {
      setDownloadingActPdf(false);
    }
  };

  const signAct = async (actId: string) => {
    if (actBusyRef.current) return;
    actBusyRef.current = true;
    setSigningAct(true);
    setError('');
    try {
      const act = await apiFetch<CompletionActSummary>(`/completion-acts/${actId}/sign`, {
        method: 'PATCH',
      });
      setCompletionAct(act);
      // Підписання переводить наряд «Виконано» → «Виставлено» (сплачений повністю — далі до
      // «Оплачено», BR-WO-016) і створює рахунок — статус, суми й рахунок перечитуємо з сервера.
      load();
      invalidateWorkOrderSideEffects(queryClient);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.act.signError'));
    } finally {
      actBusyRef.current = false;
      setSigningAct(false);
    }
  };

  const cancelAct = async (actId: string) => {
    if (!(await confirm({ title: t('detail.act.confirmCancel'), variant: 'destructive' }))) return;
    setCancellingAct(true);
    setError('');
    try {
      await apiFetch(`/completion-acts/${actId}`, { method: 'DELETE' });
      setCompletionAct(null);
      if (features.toastEnabled) toast.success(t('detail.act.cancelledToast'));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.act.cancelError'));
    } finally {
      setCancellingAct(false);
    }
  };

  const saveInspection = async () => {
    setSavingInspection(true);
    try {
      const result = await apiFetch<InspectionReport & { autoCreatedLines: number }>(
        `/work-orders/${id}/inspection`,
        {
          method: 'POST',
          body: JSON.stringify({
            mileage: inspMileage ? Number(inspMileage) : undefined,
            points: inspectionPoints,
          }),
        },
      );
      setInspection(result);
      setShowInspection(false);
      if (result.autoCreatedLines > 0) {
        load();
      }
      if (features.toastEnabled) toast.success(t('detail.inspection.saved'));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('detail.inspection.saveError'));
    } finally {
      setSavingInspection(false);
    }
  };

  if (!wo)
    return (
      <div className="flex items-center justify-center min-h-screen flex-col gap-4">
        {error ? (
          <p className="text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2">
            {error}
          </p>
        ) : woLoading ? (
          <Spinner size="lg" />
        ) : (
          <p className="text-[13px] text-muted-foreground">{t('detail.notFound')}</p>
        )}
      </div>
    );

  // Наряд, позначений на видалення, відкрито лише на перегляд: сервер відповість 404 на будь-яку
  // зміну, тож редагування, переходи статусу і дії, що створюють документи, сховані.
  const isDeleted = !!wo.deletedAt;
  const canEdit = !isDeleted && WO_EDITABLE_STATUSES.includes(wo.status);
  // Ручного переходу в «Оплачено» немає — замість нього «Оплатити» (BR-WO-016).
  // «Виконано» без рахунку: «Виставити рахунок» — одна дія секції «Рахунок» (рахунок, потім перехід,
  // BR-WO-037), а не голий перехід статусу з такою самою назвою в шапці. Рахунок уже є (перехід після
  // створення не вдався) — у шапці лишається перехід, а секція кнопки створення не показує.
  // Лише для ролей, яким секція дає створити рахунок (INVOICE_PRINT_ROLES = @Roles
  // `POST /invoices/from-work-order`): механік рахунку не створює, тож перехід у шапці лишається йому
  // єдиним шляхом у «Виставлено».
  const invoiceMissing =
    wo.status === 'COMPLETED' && !invoiceRef && INVOICE_PRINT_ROLES.includes(role);
  const allowedTransitions = isDeleted
    ? []
    : (TRANSITIONS[wo.status] ?? []).filter(
        s => s !== 'PAID' && !(s === 'INVOICED' && invoiceMissing),
      );
  // «Оплатити» (BR-PAY-001): статуси, що приймають оплату, і ролі, яким дозволено POST /payments.
  const canPay =
    !isDeleted &&
    WO_PAYABLE_STATUSES.includes(wo.status) &&
    PAYMENT_CREATE_ROLES.includes(employee?.role ?? '');
  // BR-PAY-034: частину наряду виставлено іншим платникам — замовник платить лише свою частку
  // (сума наряду − виставлене іншим), а сплачене ним — без оплат інших платників.
  const customerSharePay = customerPaySums(wo, payers);
  const payRemaining = invoiceRemaining(customerSharePay.amount, customerSharePay.paidAmount);
  // Акт: сформувати, підписати, скасувати — ролям, яким це дозволяє сервер (бухгалтер лише читає).
  const canWriteActs = !isDeleted && COMPLETION_ACT_WRITE_ROLES.includes(employee?.role ?? '');

  // Мультивалюта (Фаза 3): валюта документа + сума у базовій валюті.
  const baseCode = baseCurrency?.code ?? 'UAH';
  const baseSymbol = baseCurrency?.symbol ?? '₴';
  const isBase = !wo.currencyCode || wo.currencyCode === baseCode;
  const sym = isBase ? baseSymbol : wo.currencyCode;

  return (
    <div className="page-container max-w-4xl space-y-6">
      {error && (
        <p className="text-[13px] text-destructive-text bg-destructive-subtle border border-destructive-border rounded-lg px-4 py-2">
          {error}
        </p>
      )}
      {refsError && (
        <p className="text-[13px] text-warning bg-warning-subtle border border-warning/20 rounded-lg px-4 py-2">
          {t('detail.refsPrefix', { error: refsError })}
        </p>
      )}

      {isDeleted && <DeletedDocumentBanner />}

      {/* Header — 390 px: сума переноситься під номер, довгі назви не розтягують сторінку. */}
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <button
          onClick={() => router.back()}
          className="mt-1 text-muted-foreground hover:text-foreground text-sm"
        >
          {t('detail.back')}
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold text-foreground wrap-anywhere">{wo.number}</h1>
            <span
              className={cn(
                'text-sm font-medium px-2.5 py-1 rounded-full',
                STATUS_COLORS[wo.status] ?? 'bg-secondary text-muted-foreground',
              )}
            >
              {woStatusLabel(wo.status)}
            </span>
          </div>
          <p className="text-sm text-muted-foreground mt-1 wrap-anywhere">
            {wo.counterpartyName} · {wo.vehicleSummary}
          </p>
        </div>
        <div className="text-right ml-auto">
          <p className="text-lg font-bold text-foreground tabular-nums">
            {fmtMoney(wo.totalAmount)} {sym}
          </p>
          {!isBase && wo.totalAmountBase != null && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {fmtMoney(wo.totalAmountBase)} {baseSymbol}
              {wo.rateUsed != null && t('detail.rateSuffix', { rate: wo.rateUsed })}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{t('detail.totalAmountLabel')}</p>
        </div>
      </div>

      {/* Info */}
      <div className="bg-surface rounded-xl border border-border p-5 text-sm">
        <div className="flex items-center justify-between mb-3">
          <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide">
            {t('detail.requisites')}
          </p>
          {!isDeleted && (
            <Button
              variant="outline"
              size="sm"
              onClick={openEditModal}
              className="h-7 text-[12px] gap-1.5"
            >
              <Pencil className="h-3.5 w-3.5" />
              {t('detail.edit')}
            </Button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3 [&>*]:min-w-0 wrap-anywhere">
          {wo.documentDate && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.documentDate')}</p>
              <p className="text-foreground font-medium">{fmtDate(wo.documentDate)}</p>
            </div>
          )}
          {wo.branchName && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.branch')}</p>
              <p className="text-foreground">{wo.branchName}</p>
            </div>
          )}
          {wo.contractNumber && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.contract')}</p>
              <p className="text-foreground">{wo.contractNumber}</p>
            </div>
          )}
          {wo.priority && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.priority')}</p>
              <Badge
                variant={WO_PRIORITY_BADGE[wo.priority] ?? 'secondary'}
                className="mt-0.5"
                tooltip={WO_PRIORITY_DESCRIPTIONS[wo.priority]}
              >
                {woPriorityLabel(wo.priority)}
              </Badge>
            </div>
          )}
          {wo.repairCategory && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.repairCategory')}</p>
              <p className="text-foreground">{woCategoryLabel(wo.repairCategory)}</p>
            </div>
          )}
          {wo.dueDate && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.dueDate')}</p>
              <p className="text-foreground">{fmtDate(wo.dueDate)}</p>
            </div>
          )}
          {wo.clientApproval != null && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.clientApproval')}</p>
              <p className="text-foreground">
                {wo.clientApproval === true ? t('detail.yes') : t('detail.no')}
              </p>
            </div>
          )}
          {wo.inMileage != null && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.inMileage')}</p>
              <p className="text-foreground">
                {fmtInt(wo.inMileage)} {t('detail.mileageUnit')}
              </p>
            </div>
          )}
          {wo.outMileage != null && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.outMileage')}</p>
              <p className="text-foreground">
                {fmtInt(wo.outMileage)} {t('detail.mileageUnit')}
              </p>
            </div>
          )}
          {wo.plannedAt && (
            <div>
              <p className="text-xs text-muted-foreground">{t('detail.plannedAt')}</p>
              <p className="text-foreground">{fmtDateTime(wo.plannedAt)}</p>
            </div>
          )}
          {wo.description && (
            <div className="col-span-2">
              <p className="text-xs text-muted-foreground">{t('detail.description')}</p>
              <p className="text-foreground">{wo.description}</p>
            </div>
          )}
        </div>
      </div>

      {/* FSM Buttons */}
      <div className="flex gap-2 flex-wrap items-center">
        {canPay && (
          <Button
            onClick={() => setPayOpen(true)}
            disabled={payRemaining <= 0 || transitioning}
            title={
              payRemaining <= 0
                ? t(
                    customerSharePay.customerShare
                      ? 'payment.customerShareSettled'
                      : 'payment.nothingToPay',
                  )
                : undefined
            }
          >
            <CreditCard className="h-4 w-4 mr-1" />
            {t('payment.pay')}
          </Button>
        )}
        {allowedTransitions.map(s => (
          <Button
            key={s}
            variant={TRANSITION_VARIANTS[s] ?? 'outline'}
            onClick={() => void transition(s)}
            disabled={transitioning}
            loading={transitioning}
          >
            {TRANSITION_LABELS[s] ?? s}
          </Button>
        ))}
        {/* BR-WO-013: наряд-замовлення (серверний PDF) — лише від «Виконано».
            BR-WO-012: сервер видаленого наряду не знаходить (404) — кнопки сховано.
            «Друк» нижче — window.print(), запиту немає, тому лишається. */}
        <WorkOrderPrintButtons
          workOrderId={id}
          number={wo.number}
          status={wo.status}
          isDeleted={isDeleted}
          onError={setError}
        />
        <Button variant="outline" size="sm" onClick={() => window.print()}>
          {t('detail.print')}
        </Button>
        {!isDeleted && (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleClone()}
              loading={cloning}
              disabled={cloning}
            >
              {t('detail.clone')}
            </Button>
            {SERVICE_WRITE_ROLES.includes(role) && (
              <SaveAsServiceButton number={wo.number} lines={wo.lines} parts={wo.parts} />
            )}
          </>
        )}
      </div>

      {payOpen && (
        <ClientPaymentModal
          open={payOpen}
          target={{
            kind: 'workOrder',
            id: wo.id,
            counterpartyId: wo.counterpartyId,
            amount: customerSharePay.amount,
            paidAmount: customerSharePay.paidAmount,
            currencyCode: wo.currencyCode,
            customerShare: customerSharePay.customerShare,
          }}
          title={
            WO_PREPAYMENT_STATUSES.includes(wo.status)
              ? t('payment.advanceTitle', { number: wo.number })
              : t('payment.payTitle', { number: wo.number })
          }
          onClose={closePay}
          onPaid={(_amount, formatted) => {
            setPayOpen(false);
            if (features.toastEnabled) toast.success(t('payment.paidToast', { amount: formatted }));
            // Наряд міг стати «Оплачено» (BR-PAY-005), рахунок наряду — дзеркало (BR-INV-018):
            // перечитуємо наряд і його рахунок.
            load();
          }}
        />
      )}

      {/* Totals */}
      <WorkOrderTotals
        totalLabor={wo.totalLabor}
        totalActualLabor={wo.totalActualLabor}
        totalParts={wo.totalParts}
        totalAmount={wo.totalAmount}
        totalNet={wo.totalNet}
        paidAmount={wo.paidAmount}
        sym={sym}
      />

      {/* Completion Act */}
      {(WO_COMPLETION_ACT_STATUSES.includes(wo.status) || completionAct) && (
        <div className="bg-surface rounded-xl border border-border p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-semibold text-foreground">{t('detail.act.title')}</h2>
            {canWriteActs && WO_COMPLETION_ACT_STATUSES.includes(wo.status) && !completionAct && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void generateAct()}
                loading={generatingAct}
              >
                {t('detail.act.generate')}
              </Button>
            )}
          </div>
          {completionAct ? (
            <div className="flex items-center gap-4 flex-wrap">
              <p className="text-sm font-medium text-foreground">
                {t('detail.act.number', { number: completionAct.number })}
              </p>
              <span
                className={cn(
                  'text-xs font-medium px-2 py-0.5 rounded-full',
                  completionAct.status === 'SIGNED' && 'bg-success-subtle text-success',
                  completionAct.status === 'DRAFT' && 'bg-secondary text-muted-foreground',
                  completionAct.status === 'CANCELLED' && 'bg-destructive-subtle text-destructive',
                )}
              >
                {completionAct.status === 'DRAFT'
                  ? t('detail.act.statusDraft')
                  : completionAct.status === 'SIGNED'
                    ? t('detail.act.statusSigned')
                    : t('detail.act.statusCancelled')}
              </span>
              {completionAct.signedAt && (
                <p className="text-xs text-muted-foreground">
                  {fmtDateTime(completionAct.signedAt)}
                </p>
              )}
              {canWriteActs && completionAct.status === 'DRAFT' && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void signAct(completionAct.id)}
                  loading={signingAct}
                >
                  {t('detail.act.markSigned')}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => void downloadActPdf(completionAct.id)}
                loading={downloadingActPdf}
              >
                {t('detail.act.pdf')}
              </Button>
              {canWriteActs && completionAct.status === 'DRAFT' && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => void cancelAct(completionAct.id)}
                  loading={cancellingAct}
                  disabled={cancellingAct}
                >
                  {t('detail.act.cancel')}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">{t('detail.act.notGenerated')}</p>
          )}
        </div>
      )}

      {/* Invoice slot. Bug #510: винесено у InvoiceSection для component-test. */}
      {/* E3: money-секція під error-boundary — краш рахунку не валить усю картку наряду. */}
      <SectionErrorBoundary label={t('detail.sectionInvoice')}>
        <InvoiceSection
          workOrderId={id}
          workOrderStatus={wo.status}
          invoiceRef={invoiceRef}
          onChange={setInvoiceRef}
          onCreated={handleInvoiceCreated}
          readOnly={isDeleted}
          payers={payers}
          customerId={wo.counterpartyId}
          foreignCurrency={!isBase}
          onPayersChanged={reloadAfterPayerAction}
        />
      </SectionErrorBoundary>

      {/* Гарантії наряду (by-work-order + claim + ручний create). Гейт за статусом усередині секції.
          Ролі — як у warranties.controller: бухгалтер гарантій наряду не читає (403 у консолі),
          механік читає, але «Додати» й «Пред'явити» йому сервер не дозволяє. */}
      {WARRANTY_BY_WO_READ_ROLES.includes(role) && (
        <SectionErrorBoundary label={t('detail.sectionWarranty')}>
          <WarrantySection
            workOrderId={id}
            counterpartyId={wo.counterpartyId}
            workOrderStatus={wo.status}
            readOnly={isDeleted || !WARRANTY_MANAGE_ROLES.includes(role)}
          />
        </SectionErrorBoundary>
      )}

      <WorkOrderLinesSection
        woId={id}
        orgId={wo.orgId}
        lines={wo.lines}
        liftId={wo.liftId ?? null}
        employees={employees}
        onChanged={load}
        disabled={!canEdit}
        onError={setError}
      />

      <WorkOrderPartsSection
        woId={id}
        parts={wo.parts}
        warehouses={warehouses}
        initialWarehouseId={initialPartWarehouseId}
        onChanged={load}
        disabled={!canEdit}
        onError={setError}
        status={isDeleted ? undefined : wo.status}
        procurement={procurement}
      />

      {/* Inspection section */}
      <div className="bg-surface rounded-xl border border-border overflow-hidden">
        <div className="px-5 py-3 border-b border-border bg-secondary flex items-center justify-between">
          <h3 className="font-semibold text-foreground text-sm">{t('detail.inspection.title')}</h3>
          {!inspection && !isDeleted && (
            <Button variant="outline" size="sm" onClick={() => setShowInspection(v => !v)}>
              {showInspection ? t('detail.inspection.collapse') : t('detail.inspection.start')}
            </Button>
          )}
        </div>

        {inspection ? (
          <div className="p-4 space-y-2">
            <div className="text-[12px] text-muted-foreground mb-3">
              {fmtDateTime(inspection.createdAt)}
              {inspection.mileage != null &&
                t('detail.inspection.mileageSuffix', { mileage: fmtInt(inspection.mileage) })}
            </div>
            {inspection.points.map((p, i) => (
              <div key={i} className="flex items-center gap-3 text-sm">
                <span
                  className={cn(
                    'w-2 h-2 rounded-full shrink-0',
                    p.status === 'OK'
                      ? 'bg-success'
                      : p.status === 'WARN'
                        ? 'bg-warning'
                        : 'bg-destructive',
                  )}
                />
                <span className="flex-1 text-foreground">{p.name}</span>
                <span className="text-muted-foreground">
                  {p.value}
                  {p.unit ? ' ' + p.unit : ''}
                </span>
                {p.status === 'CRITICAL' && (
                  <span className="text-[11px] text-destructive-text bg-destructive-subtle px-1.5 py-0.5 rounded">
                    {t('detail.inspection.critical')}
                  </span>
                )}
              </div>
            ))}
          </div>
        ) : showInspection ? (
          <AnimatedBody className="p-4 space-y-3">
            <Input
              label={t('detail.inspection.mileageLabel')}
              type="number"
              value={inspMileage}
              onChange={e => setInspMileage(e.target.value)}
              placeholder={t('detail.inspection.mileagePlaceholder')}
              className="h-8 text-[13px]"
            />
            <div className="space-y-2">
              {inspectionPoints.map((point, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-4 text-[13px] text-foreground">{point.name}</div>
                  <div className="col-span-3">
                    <Input
                      value={point.value}
                      onChange={e => {
                        const pts = [...inspectionPoints];
                        pts[i] = { ...pts[i], value: e.target.value };
                        setInspectionPoints(pts);
                      }}
                      placeholder={point.unit || t('detail.inspection.valuePlaceholder')}
                      className="h-8 text-[13px]"
                    />
                  </div>
                  <div className="col-span-5">
                    <select
                      value={point.status}
                      onChange={e => {
                        const pts = [...inspectionPoints];
                        pts[i] = {
                          ...pts[i],
                          status: e.target.value as 'OK' | 'WARN' | 'CRITICAL',
                        };
                        setInspectionPoints(pts);
                      }}
                      className="w-full h-8 rounded-lg border border-input bg-surface px-2 text-[13px] text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    >
                      <option value="OK">{t('detail.inspection.statusOk')}</option>
                      <option value="WARN">{t('detail.inspection.statusWarn')}</option>
                      <option value="CRITICAL">{t('detail.inspection.statusCritical')}</option>
                    </select>
                  </div>
                </div>
              ))}
            </div>
            <Button
              onClick={() => void saveInspection()}
              loading={savingInspection}
              className="w-full"
            >
              {t('detail.inspection.save')}
            </Button>
          </AnimatedBody>
        ) : (
          <div className="p-4 text-center text-muted-foreground text-[13px]">
            {t('detail.inspection.notConducted')}
          </div>
        )}
      </div>

      {/* Коментарі видаленого наряду сервер не віддає (404 — «не вдалося завантажити»). */}
      {!isDeleted && <CommentsSection entityType="WorkOrder" entityId={id} readOnly={!employee} />}

      {/* E3: медіа-секція під error-boundary — краш рендеру медіа не валить картку наряду. */}
      <SectionErrorBoundary label={t('detail.sectionMedia')}>
        <WorkOrderMediaSection
          woId={id}
          media={media}
          onChanged={loadMedia}
          onError={setError}
          readOnly={isDeleted}
        />
      </SectionErrorBoundary>

      <WorkOrderAuditSection auditEvents={auditEvents} />

      <ConfirmDialog {...dialogProps} />

      {/* ── Редагування реквізитів ─────────────────────────────────────────── */}
      <Modal
        open={editModal}
        onClose={() => setEditModal(false)}
        title={t('detail.editModal.title')}
        size="md"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button variant="outline" onClick={() => setEditModal(false)}>
              {t('detail.editModal.cancel')}
            </Button>
            <Button onClick={() => void saveEdit()} loading={editSaving}>
              {t('detail.editModal.save')}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1">
              {t('detail.editModal.documentDate')}
            </label>
            <DatePickerInput
              value={editForm.documentDate}
              onChange={v => setEditForm(f => ({ ...f, documentDate: v }))}
              placeholder={t('detail.editModal.datePlaceholder')}
            />
          </div>
          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1">
              {t('detail.editModal.priority')}
            </label>
            <Select
              value={editForm.priority}
              onChange={e => setEditForm(f => ({ ...f, priority: e.target.value }))}
              className="h-8 text-[13px] py-0.5 px-2 pr-7"
            >
              <option value="LOW">{t('detail.editModal.priorityLow')}</option>
              <option value="NORMAL">{t('detail.editModal.priorityNormal')}</option>
              <option value="HIGH">{t('detail.editModal.priorityHigh')}</option>
              <option value="URGENT">{t('detail.editModal.priorityUrgent')}</option>
            </Select>
          </div>
          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1">
              {t('detail.editModal.repairCategory')}
            </label>
            <Select
              value={editForm.repairCategory}
              onChange={e => setEditForm(f => ({ ...f, repairCategory: e.target.value }))}
              className="h-8 text-[13px] py-0.5 px-2 pr-7"
            >
              <option value="">{t('detail.editModal.categoryNone')}</option>
              <option value="MAINTENANCE">{t('detail.editModal.categoryMaintenance')}</option>
              <option value="CURRENT_REPAIR">{t('detail.editModal.categoryCurrentRepair')}</option>
              <option value="MAJOR_REPAIR">{t('detail.editModal.categoryMajorRepair')}</option>
              <option value="BODY_REPAIR">{t('detail.editModal.categoryBodyRepair')}</option>
              <option value="DIAGNOSTICS">{t('detail.editModal.categoryDiagnostics')}</option>
              <option value="WARRANTY">{t('detail.editModal.categoryWarranty')}</option>
              <option value="SEASONAL">{t('detail.editModal.categorySeasonal')}</option>
            </Select>
          </div>
          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1">
              {t('detail.editModal.inMileageLabel')}
            </label>
            <Input
              type="number"
              min={0}
              value={editForm.inMileage}
              onChange={e => setEditForm(f => ({ ...f, inMileage: e.target.value }))}
              placeholder="0"
              className="h-8 text-[13px]"
            />
          </div>
          <div>
            <label className="flex items-center gap-2 cursor-pointer text-[13px] font-medium text-foreground">
              <input
                type="checkbox"
                checked={editForm.clientApproval}
                onChange={e => setEditForm(f => ({ ...f, clientApproval: e.target.checked }))}
                className="h-4 w-4 rounded border-border accent-primary"
              />
              {t('detail.editModal.clientApproval')}
            </label>
          </div>
          <div>
            <label className="block text-[13px] font-medium text-foreground mb-1">
              {t('detail.editModal.description')}
            </label>
            <textarea
              value={editForm.description}
              onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))}
              rows={3}
              placeholder={t('detail.editModal.descriptionPlaceholder')}
              className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-[13px] text-foreground placeholder:text-muted-foreground resize-none focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}

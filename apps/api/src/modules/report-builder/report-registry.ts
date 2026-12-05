import { BadRequestException } from '@nestjs/common';
import { translateError } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';

/**
 * Метадата-реєстр конструктора звітів — ЄДИНЕ ДЖЕРЕЛО ПРАВДИ.
 *
 * Описує, які сутності/поля/зв'язки/агрегації дозволені у звітах. Живить і backend-білдер
 * (report-query.builder), і frontend-каталог (GET /reports/builder/metadata).
 *
 * БЕЗПЕКА: користувач передає лише `field.key` (публічний id). Він резолвиться у реєстровий
 * `prismaPath` — ЛІТЕРАЛ у цьому файлі, ніколи не з вводу. Усі helper-и використовують
 * `Object.prototype.hasOwnProperty.call` (як buildSortOrderBy у pagination.ts) — захист від
 * prototype-injection (`__proto__`/`constructor`/`toString`). Значення фільтрів параметризує
 * Prisma-клієнт. Отже generated-SQL-injection неможливий за побудовою.
 */

export type Agg = 'SUM' | 'COUNT' | 'AVG' | 'MIN' | 'MAX';
export const ALLOWED_AGGS: readonly Agg[] = ['SUM', 'COUNT', 'AVG', 'MIN', 'MAX'];

export type FilterOp = 'eq' | 'ne' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'isNull';
export const ALLOWED_OPS: readonly FilterOp[] = [
  'eq',
  'ne',
  'in',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'isNull',
];

/** scalar — рядок/id; number — Float/Int; decimal — грошове; enum — з whitelist; date; relation — леґасі-мітка. */
export type FieldType = 'scalar' | 'number' | 'decimal' | 'enum' | 'date' | 'boolean';

export interface ReportFieldDef {
  /** Публічний id, стабільний. Для relation-поля — dot-path, напр. 'counterparty.type'. */
  key: string;
  label: string;
  type: FieldType;
  /** Dot-path у Prisma-моделі: 'quantity' | 'counterparty.type' | 'good.brand.name'. */
  prismaPath: string;
  /** Для type:'enum' — ключ у REGISTRY.enums (валідація значень фільтра + рендер). */
  enumName?: string;
  /** Дозволені агрегації (порожньо = поле не агрегабельне, лише для колонок/групування). */
  aggregations: Agg[];
  filterable: boolean;
  groupable: boolean;
  /** balance тощо — стан, не потік: SUM заборонено (лише AVG/MIN/MAX). */
  stateNotFlow?: boolean;
  /** Знакове поле (StockMovement.quantity): знак береться з сусіднього enum-поля (напр. 'type'). */
  signedByType?: string;
  /** Колонка `@db.Date` (дата без часу): межі дня — сама дата, а не київська доба. Prisma зводить
   *  параметр до типу колонки, тож київська межа «з 20.10» (19.10 21:00 UTC) ставала 19.10. */
  dateOnly?: boolean;
  /** Колонка допускає NULL — лише тоді доречні «порожнє / заповнене» (інакше 400 з назвою поля).
   *  Звіряється зі схемою Prisma у `report-registry.spec.ts`. */
  nullable?: boolean;
  /** Сума / ціна у валюті документа (BR-RPT-029): складається лише в межах однієї валюти — у групі й
   *  «Разом» із кількома валютами показується розбивкою за кодом (`byCurrency`). */
  inDocumentCurrency?: boolean;
}

export interface ReportRelationDef {
  /** dot-path гілки: 'counterparty' | 'good.brand' | 'purchaseOrder.supplier'. */
  key: string;
  label: string;
  /** prismaModel цільової сутності (довідково). */
  target: string;
  prismaPath: string;
  /** Фактична глибина ланцюга (кількість хопів). */
  depth: number;
  /** 3+ хопи або дубль — сховати за замовчуванням у UI. */
  advanced: boolean;
  /** FK-колонка в таблиці батька (SQL-агрегати); типово `<зв'язок>Id`. */
  fk: string;
  /** FK необов'язковий (`brandId String?`): зв'язку може не бути — «порожнє» поля за ним (BR-RPT-028).
   *  Умови «живий» (`deletedAt`) на хоп зв'язку немає: видалений пов'язаний запис — звичайне значення
   *  (до 2026-10-25 її ставив прапорець `targetHasSoftDelete`, Bug #607). */
  optional: boolean;
}

export type EntityProfile = 'FULL' | 'APPEND_ONLY';

export interface ReportEntityDef {
  key: string;
  /** Ім'я Prisma-делегата: this.prisma[prismaModel].findMany(...). */
  prismaModel: string;
  tableName: string;
  label: string;
  profile: EntityProfile;
  /** FULL → true (інжектимо deletedAt:null); APPEND_ONLY → false (поля немає). */
  hasSoftDelete: boolean;
  /** Поле для dateRange-фільтра. */
  dateField: string;
  /** Зв'язки, без живого кінця яких рядок не існує для звіту: документ-власник (наряд, закупівля)
   *  або товар і склад залишку. Видалення позначає лише сам документ / товар / склад, рядки
   *  лишаються з `deletedAt: null` — тому умова `deletedAt: null` ставиться і на кожен із них. */
  parentRelations?: readonly string[];
  /** Позначка сторно append-only рядка (`payment.reversedAt`): заповнена — рядок уже не діє, тож
   *  за замовчуванням не входить у звіт, як і в решті підсумків застосунку. Фільтр користувача по
   *  цьому полю (порожнє / заповнене / дата) замінює умову за замовчуванням. */
  voidedField?: string;
  /** Шлях до коду валюти документа (`currency.code`, `workOrder.currency.code`). Порожня валюта
   *  документа = базова валюта організації (BR-RPT-029, рішення власника 2026-10-25). */
  currencyPath?: string;
  defaultSort: { path: string; dir: 'asc' | 'desc' };
  fields: ReportFieldDef[];
  relations: ReportRelationDef[];
}

// ─── ENUM whitelists ────────────────────────────────────────────────────────────
export const REGISTRY_ENUMS: Record<string, readonly string[]> = {
  CounterpartyType: ['CLIENT', 'SUPPLIER', 'BOTH'],
  WorkOrderStatus: [
    'DRAFT',
    'ESTIMATE',
    'APPROVED',
    'IN_PROGRESS',
    'ON_HOLD',
    'COMPLETED',
    'INVOICED',
    'PAID',
    'ARCHIVED',
    'CANCELLED',
  ],
  WorkOrderPriority: ['LOW', 'NORMAL', 'HIGH', 'URGENT'],
  PurchaseOrderStatus: ['DRAFT', 'ORDERED', 'PARTIAL', 'RECEIVED', 'CANCELLED'],
  InvoiceStatus: ['DRAFT', 'SENT', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'CANCELLED'],
  SettlementTransactionType: [
    'CHARGE',
    'PAYMENT',
    'REFUND',
    'PREPAYMENT',
    'CREDIT_NOTE',
    'SUPPLIER_CHARGE',
    'SUPPLIER_PAYMENT',
    'SUPPLIER_REFUND',
    'FX_GAIN',
    'FX_LOSS',
    'REFUND_OUT',
    'REFUND_OUT_CANCEL',
    'SUPPLIER_PAYMENT_RETURN',
    'PAYMENT_CANCEL',
    'PREPAYMENT_CANCEL',
    'SUPPLIER_PAYMENT_CANCEL',
    'SUPPLIER_PAYMENT_RETURN_CANCEL',
    'CREDIT_NOTE_CANCEL',
  ],
  StockMovementType: [
    'RECEIPT',
    'WRITEOFF',
    'TRANSFER',
    'RESERVATION',
    'RESERVATION_RELEASE',
    'OPENING_BALANCE',
    'RETURN',
  ],
  GoodType: ['SPARE_PART', 'CONSUMABLE', 'MATERIAL', 'TOOL'],
};

// ─── Фабрики полів: типові види полів описані один раз ──────────────────────────
// key збігається з prismaPath у всіх полях реєстру; фільтрувати можна кожне поле фабрики.

/** Текст / ідентифікатор (зокрема поле зв'язку `good.name`): групується, не агрегується. */
const textField = (key: string, label: string): ReportFieldDef => ({
  key,
  label,
  type: 'scalar',
  prismaPath: key,
  aggregations: [],
  filterable: true,
  groupable: true,
});

/** Перелік: значення фільтра звіряється з REGISTRY_ENUMS[enumName]. */
const enumField = (key: string, label: string, enumName: string): ReportFieldDef => ({
  key,
  label,
  type: 'enum',
  prismaPath: key,
  enumName,
  aggregations: [],
  filterable: true,
  groupable: true,
});

/** Дата: MIN/MAX, групування за київським днем; `dateOnly` — колонка `@db.Date`. */
const dateField = (
  key: string,
  label: string,
  opts: { groupable?: boolean; dateOnly?: boolean } = {},
): ReportFieldDef => ({
  key,
  label,
  type: 'date',
  prismaPath: key,
  aggregations: ['MIN', 'MAX'],
  filterable: true,
  groupable: opts.groupable ?? true,
  ...(opts.dateOnly ? { dateOnly: true } : {}),
});

/** Сума чи кількість, що складається: SUM/AVG/MIN/MAX (авто-SUM у колонці, BR-RPT-012). */
const sumField = (
  key: string,
  label: string,
  type: 'decimal' | 'number' = 'decimal',
): ReportFieldDef => ({
  key,
  label,
  type,
  prismaPath: key,
  aggregations: ['SUM', 'AVG', 'MIN', 'MAX'],
  filterable: true,
  groupable: false,
});

/** Ціна / ставка / поріг: без SUM — сума цін не є ціною, і склеювання її не складає (BR-RPT-015). */
const rateField = (
  key: string,
  label: string,
  type: 'decimal' | 'number' = 'decimal',
): ReportFieldDef => ({
  key,
  label,
  type,
  prismaPath: key,
  aggregations: ['AVG', 'MIN', 'MAX'],
  filterable: true,
  groupable: false,
});

/** Зв'язок: prismaPath = key, глибина = кількість хопів; FK типово `<останній сегмент>Id`. */
const relation = (
  key: string,
  label: string,
  target: string,
  opts: { fk?: string; optional?: boolean } = {},
): ReportRelationDef => ({
  key,
  label,
  target,
  prismaPath: key,
  depth: key.split('.').length,
  advanced: false,
  fk: opts.fk ?? `${key.split('.').pop()}Id`,
  optional: opts.optional ?? false,
});

/** Сума / ціна у валюті документа (див. `ReportFieldDef.inDocumentCurrency`). */
const inDocumentCurrency = (f: ReportFieldDef): ReportFieldDef => ({
  ...f,
  inDocumentCurrency: true,
});

/** Поле, колонка якого допускає NULL (див. `ReportFieldDef.nullable`). */
const nullable = (f: ReportFieldDef): ReportFieldDef => ({ ...f, nullable: true });

// ─── Entity definitions (v1: 3 сутності; реєстр розширюваний) ────────────────────

const workOrder: ReportEntityDef = {
  key: 'workOrder',
  prismaModel: 'workOrder',
  tableName: 'work_orders',
  label: 'Наряди',
  profile: 'FULL',
  hasSoftDelete: true,
  currencyPath: 'currency.code',
  dateField: 'documentDate',
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    textField('number', 'Номер'),
    enumField('status', 'Статус', 'WorkOrderStatus'),
    enumField('priority', 'Пріоритет', 'WorkOrderPriority'),
    // BR-RPT-023 / BR-WO-007: три однозначні суми наряду — без ПДВ, ПДВ, до сплати (з ПДВ).
    inDocumentCurrency(sumField('totalNet', 'Сума без ПДВ (у валюті наряду)')),
    inDocumentCurrency(sumField('totalAmount', 'Сума з ПДВ (у валюті наряду)')),
    inDocumentCurrency(sumField('totalLabor', 'Роботи (у валюті наряду)')),
    inDocumentCurrency(sumField('totalParts', 'Запчастини (у валюті наряду)')),
    inDocumentCurrency(sumField('totalVat', 'ПДВ (у валюті наряду)')),
    inDocumentCurrency(sumField('paidAmount', 'Оплачено (у валюті наряду)')),
    nullable(dateField('completedAt', 'Завершено')),
    dateField('documentDate', 'Дата', { dateOnly: true }),
    // Суми наряду — у його валюті; базової суми в чернетці ще немає (курс фіксується пізніше),
    // тож різні валюти розводить групування за «Валюта».
    textField('currency.code', 'Валюта'),
    // relation-колонки (рівень 1 — прямий шлях WO→CP, рекомендований):
    enumField('counterparty.type', 'Тип контрагента', 'CounterpartyType'),
    nullable(textField('counterparty.companyName', 'Контрагент')),
    textField('branch.name', 'Філія'),
    textField('vehicle.make', 'Авто (марка)'),
    nullable(textField('vehicle.licensePlate', 'Авто (номер)')),
  ],
  relations: [
    relation('counterparty', 'Контрагент', 'counterparty'),
    relation('branch', 'Філія', 'garageBranch'),
    relation('vehicle', 'Авто', 'vehicle'),
    relation('currency', 'Валюта', 'currency'),
  ],
};

const workOrderPart: ReportEntityDef = {
  key: 'workOrderPart',
  prismaModel: 'workOrderPart',
  tableName: 'work_order_parts',
  label: 'Запчастини у нарядах',
  profile: 'FULL',
  hasSoftDelete: true,
  currencyPath: 'workOrder.currency.code',
  dateField: 'createdAt',
  parentRelations: ['workOrder'],
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    sumField('quantity', 'Кількість', 'number'),
    inDocumentCurrency(rateField('price', 'Ціна (у валюті наряду)')),
    inDocumentCurrency(sumField('amount', 'Сума (у валюті наряду)')),
    nullable(sumField('batchCostPrice', 'Собівартість')),
    // relation-колонки (good рівень 1, good→brand рівень 2 — зрозумілий ланцюг):
    textField('good.name', 'Товар'),
    nullable(textField('good.sku', 'SKU')),
    textField('good.brand.name', 'Бренд'),
    textField('warehouse.name', 'Склад'),
    textField('workOrder.number', 'Наряд'),
    textField('workOrder.currency.code', 'Валюта'),
    nullable(textField('workOrder.counterparty.companyName', 'Контрагент')),
    enumField('workOrder.counterparty.type', 'Тип контрагента', 'CounterpartyType'),
  ],
  relations: [
    relation('good', 'Товар', 'good'),
    relation('good.brand', 'Бренд', 'brand', { optional: true }),
    relation('warehouse', 'Склад', 'warehouse'),
    relation('workOrder', 'Наряд', 'workOrder'),
    relation('workOrder.currency', 'Валюта наряду', 'currency'),
    relation('workOrder.counterparty', 'Контрагент (наряду)', 'counterparty'),
  ],
};

const purchaseOrderLine: ReportEntityDef = {
  key: 'purchaseOrderLine',
  prismaModel: 'purchaseOrderLine',
  tableName: 'purchase_order_lines',
  label: 'Рядки закупівель',
  profile: 'FULL',
  hasSoftDelete: true,
  currencyPath: 'purchaseOrder.currency.code',
  dateField: 'createdAt',
  parentRelations: ['purchaseOrder'],
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    sumField('quantity', 'Кількість', 'number'),
    inDocumentCurrency(rateField('price', 'Ціна (у валюті закупівлі)')),
    inDocumentCurrency(sumField('vatAmount', 'ПДВ (у валюті закупівлі)')),
    sumField('receivedQty', 'Отримано', 'number'),
    textField('good.name', 'Товар'),
    nullable(textField('good.sku', 'SKU')),
    textField('good.brand.name', 'Бренд'),
    textField('purchaseOrder.number', 'Закупівля'),
    textField('purchaseOrder.currency.code', 'Валюта'),
    enumField('purchaseOrder.status', 'Статус', 'PurchaseOrderStatus'),
    nullable(textField('purchaseOrder.supplier.companyName', 'Постачальник')),
    enumField('purchaseOrder.supplier.type', 'Тип постачальника', 'CounterpartyType'),
  ],
  relations: [
    relation('good', 'Товар', 'good'),
    relation('good.brand', 'Бренд', 'brand', { optional: true }),
    relation('purchaseOrder', 'Закупівля', 'purchaseOrder'),
    relation('purchaseOrder.currency', 'Валюта закупівлі', 'currency'),
    relation('purchaseOrder.supplier', 'Постачальник', 'counterparty'),
  ],
};

// ── Invoice (рахунки) ──────────────────────────────────────────────────────────
const invoice: ReportEntityDef = {
  key: 'invoice',
  prismaModel: 'invoice',
  tableName: 'invoices',
  label: 'Рахунки',
  profile: 'FULL',
  hasSoftDelete: true,
  currencyPath: 'currency.code',
  dateField: 'documentDate',
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    textField('number', 'Номер'),
    enumField('status', 'Статус', 'InvoiceStatus'),
    inDocumentCurrency(sumField('amount', 'Сума (у валюті рахунку)')),
    nullable(sumField('totalAmountBase', 'Сума в базовій валюті')),
    textField('currency.code', 'Валюта'),
    inDocumentCurrency(sumField('totalWithoutVat', 'Без ПДВ (у валюті рахунку)')),
    inDocumentCurrency(sumField('totalVat', 'ПДВ (у валюті рахунку)')),
    inDocumentCurrency(sumField('totalWithVat', 'З ПДВ (у валюті рахунку)')),
    dateField('documentDate', 'Дата', { dateOnly: true }),
    nullable(dateField('dueDate', 'Термін оплати')),
    nullable(textField('counterparty.companyName', 'Контрагент')),
    enumField('counterparty.type', 'Тип контрагента', 'CounterpartyType'),
    textField('workOrder.number', 'Наряд'),
  ],
  relations: [
    relation('counterparty', 'Контрагент', 'counterparty'),
    relation('workOrder', 'Наряд', 'workOrder', { optional: true }),
    relation('currency', 'Валюта', 'currency'),
  ],
};

// ── Payment (платежі клієнтів) — APPEND-ONLY (без deletedAt) ─────────────────────
const payment: ReportEntityDef = {
  key: 'payment',
  prismaModel: 'payment',
  tableName: 'payments',
  label: 'Платежі клієнтів',
  profile: 'APPEND_ONLY',
  hasSoftDelete: false,
  currencyPath: 'currency.code',
  dateField: 'createdAt',
  // BR-CASH-024: сторнована оплата лишається в таблиці (append-only), але вже не «гроші в касі» —
  // рахунки, звірка й лояльність її не рахують, тож і звіт за замовчуванням (BR-RPT-026).
  voidedField: 'reversedAt',
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    // Мультивалюта: «Сума» — у валюті оплати; складати різні валюти можна лише в межах однієї
    // (групування за «Валюта»), загальний підсумок — по сумі в базовій валюті.
    inDocumentCurrency(sumField('amount', 'Сума (у валюті оплати)')),
    nullable(sumField('amountBase', 'Сума в базовій валюті')),
    textField('currency.code', 'Валюта'),
    textField('method', 'Спосіб'),
    dateField('createdAt', 'Дата'),
    nullable(dateField('reversedAt', 'Сторновано', { groupable: false })),
    nullable(textField('counterparty.companyName', 'Контрагент')),
    enumField('counterparty.type', 'Тип контрагента', 'CounterpartyType'),
    textField('workOrder.number', 'Наряд'),
  ],
  relations: [
    relation('counterparty', 'Контрагент', 'counterparty'),
    relation('workOrder', 'Наряд', 'workOrder', { optional: true }),
    relation('currency', 'Валюта', 'currency', { optional: true }),
  ],
};

// ── SettlementTransaction (взаєморозрахунки) — APPEND-ONLY ───────────────────────
// counterparty через account.counterparty (2 хопи, семантично «рівень 1»).
const settlementTransaction: ReportEntityDef = {
  key: 'settlementTransaction',
  prismaModel: 'settlementTransaction',
  tableName: 'settlement_transactions',
  label: 'Розрахунки (транзакції)',
  profile: 'APPEND_ONLY',
  hasSoftDelete: false,
  currencyPath: 'currency.code',
  dateField: 'createdAt',
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    enumField('type', 'Тип', 'SettlementTransactionType'),
    inDocumentCurrency(sumField('amount', 'Сума (у валюті проводки)')),
    nullable(sumField('amountBase', 'Сума в базовій валюті')),
    textField('currency.code', 'Валюта'),
    nullable(textField('documentType', 'Тип документа')),
    dateField('createdAt', 'Дата'),
    nullable(textField('account.counterparty.companyName', 'Контрагент')),
    enumField('account.counterparty.type', 'Тип контрагента', 'CounterpartyType'),
  ],
  relations: [
    relation('account', 'Рахунок', 'settlementAccount', { fk: 'settlementAccountId' }),
    relation('account.counterparty', 'Контрагент', 'counterparty'),
    relation('currency', 'Валюта', 'currency', { optional: true }),
  ],
};

// ── StockMovement (рухи товару) — APPEND-ONLY, знакова quantity ──────────────────
const stockMovement: ReportEntityDef = {
  key: 'stockMovement',
  prismaModel: 'stockMovement',
  tableName: 'stock_movements',
  label: 'Рухи товару',
  profile: 'APPEND_ONLY',
  hasSoftDelete: false,
  dateField: 'createdAt',
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    enumField('type', 'Тип руху', 'StockMovementType'),
    // quantity знакова: SUM дає нетто ФІЗИЧНИЙ рух (RECEIPT/OPENING_BALANCE +, WRITEOFF −).
    // RESERVATION/RESERVATION_RELEASE виключені з нетто (Bug #619) — вони не фізичні рухи,
    // а лічильник резерву (див. inventory.service.ts:187-190). При групуванні по type їхні
    // бакети покажуть SUM_quantity=0.
    // filterable:false — фільтр по знаковому quantity вводить в оману (фільтр бере СИРЕ
    // значення з БД, а SUM показує НЕТТО з правилами above → quantity>0 пропускає WRITEOFF,
    // quantity<0 дає порожньо). Для «лише прихід/списання» — фільтр/групування по `type`.
    {
      key: 'quantity',
      label: 'Кількість (нетто)',
      type: 'number',
      prismaPath: 'quantity',
      aggregations: ['SUM', 'AVG', 'MIN', 'MAX'],
      filterable: false,
      groupable: false,
      signedByType: 'type',
    },
    nullable(rateField('price', 'Ціна')),
    nullable(textField('documentType', 'Тип документа')),
    dateField('createdAt', 'Дата'),
    textField('good.name', 'Товар'),
    textField('good.brand.name', 'Бренд'),
    textField('warehouse.name', 'Склад'),
  ],
  relations: [
    relation('good', 'Товар', 'good'),
    relation('good.brand', 'Бренд', 'brand', { optional: true }),
    relation('warehouse', 'Склад', 'warehouse'),
  ],
};

// ── StockBatch (партії — собівартість/залишки партій) ────────────────────────────
const stockBatch: ReportEntityDef = {
  key: 'stockBatch',
  prismaModel: 'stockBatch',
  tableName: 'stock_batches',
  label: 'Партії товару',
  // StockBatch НЕ має deletedAt (деактивація через isActive, не soft-delete).
  profile: 'APPEND_ONLY',
  hasSoftDelete: false,
  dateField: 'createdAt',
  parentRelations: ['good', 'warehouse'],
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    sumField('receivedQty', 'Отримано', 'number'),
    sumField('remainingQty', 'Залишок', 'number'),
    rateField('costPrice', 'Собівартість'),
    rateField('salePrice', 'Ціна продажу'),
    {
      key: 'isActive',
      label: 'Активна',
      type: 'boolean',
      prismaPath: 'isActive',
      aggregations: [],
      filterable: true,
      groupable: true,
    },
    nullable(dateField('expiryDate', 'Термін придатності')),
    textField('good.name', 'Товар'),
    textField('good.brand.name', 'Бренд'),
    textField('warehouse.name', 'Склад'),
  ],
  relations: [
    relation('good', 'Товар', 'good'),
    relation('good.brand', 'Бренд', 'brand', { optional: true }),
    relation('warehouse', 'Склад', 'warehouse'),
  ],
};

// ── StockItem (поточні залишки) ──────────────────────────────────────────────────
const stockItem: ReportEntityDef = {
  key: 'stockItem',
  prismaModel: 'stockItem',
  tableName: 'stock_items',
  label: 'Залишки на складі',
  profile: 'FULL',
  hasSoftDelete: true,
  dateField: 'createdAt',
  parentRelations: ['good', 'warehouse'],
  defaultSort: { path: 'createdAt', dir: 'desc' },
  fields: [
    sumField('quantity', 'Кількість', 'number'),
    sumField('reserved', 'Зарезервовано', 'number'),
    nullable(rateField('minStock', 'Мін. запас', 'number')),
    textField('good.name', 'Товар'),
    nullable(textField('good.sku', 'SKU')),
    textField('good.brand.name', 'Бренд'),
    textField('warehouse.name', 'Склад'),
  ],
  relations: [
    relation('good', 'Товар', 'good'),
    relation('good.brand', 'Бренд', 'brand', { optional: true }),
    relation('warehouse', 'Склад', 'warehouse'),
  ],
};

export const REGISTRY: Record<string, ReportEntityDef> = {
  workOrder,
  workOrderPart,
  purchaseOrderLine,
  invoice,
  payment,
  settlementTransaction,
  stockMovement,
  stockBatch,
  stockItem,
};

// ─── Helper-и (усі з hasOwnProperty-guard) ──────────────────────────────────────

export function getEntity(key: string): ReportEntityDef {
  if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(REGISTRY, key)) {
    throw new BadRequestException(
      translateError('err.reportBuilder.unknownEntity', getLocale(), { key: String(key) }),
    );
  }
  return REGISTRY[key];
}

export function getField(entity: ReportEntityDef, key: string): ReportFieldDef {
  const field = entity.fields.find(f => f.key === key);
  if (!field) {
    throw new BadRequestException(
      translateError('err.reportBuilder.unknownField', getLocale(), {
        key: String(key),
        entity: entity.label,
      }),
    );
  }
  return field;
}

/**
 * Для relation-поля (prismaPath з крапкою) перевіряє, що ланцюг зв'язків дозволений реєстром:
 * кожен prefix шляху має бути присутній у relations[]. Повертає relation-def для найглибшого хопа.
 */
export function assertRelationPath(entity: ReportEntityDef, prismaPath: string): void {
  if (!prismaPath.includes('.')) return; // scalar кореня — нема relation
  const segments = prismaPath.split('.');
  // усі prefix-и крім останнього сегмента (leaf) мають бути валідними relation-гілками
  for (let i = 1; i < segments.length; i++) {
    const prefix = segments.slice(0, i).join('.');
    const rel = entity.relations.find(r => r.prismaPath === prefix);
    if (!rel) {
      throw new BadRequestException(
        translateError('err.reportBuilder.disallowedRelation', getLocale(), { prefix }),
      );
    }
  }
}

/** Чи поле за цим шляхом — колонка `@db.Date` (див. `ReportFieldDef.dateOnly`). */
export function isDateOnlyPath(entity: ReportEntityDef, prismaPath: string): boolean {
  return entity.fields.some(f => f.prismaPath === prismaPath && f.dateOnly === true);
}

/**
 * Що означає «порожнє» для поля (BR-RPT-028): немає зв'язку на необов'язковому хопі, колонка NULL,
 * або (текст) порожній рядок — рівно ті рядки, що потрапляють у групу «(порожньо)».
 */
export function emptinessOf(
  entity: ReportEntityDef,
  prismaPath: string,
): { optionalHops: string[]; leafNullable: boolean; text: boolean } {
  const segments = prismaPath.split('.');
  const optionalHops: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    const prefix = segments.slice(0, i).join('.');
    if (relationForPrefix(entity, prefix)?.optional) optionalHops.push(prefix);
  }
  const fld = entity.fields.find(f => f.prismaPath === prismaPath);
  return {
    optionalHops,
    leafNullable: fld?.nullable === true,
    text: fld?.type === 'scalar',
  };
}

/** Чи потрібен детальному рядку код валюти документа: є колонка у валюті документа. */
export function needsCurrency(entity: ReportEntityDef, columns: string[]): boolean {
  return (
    entity.currencyPath !== undefined &&
    columns.some(k => getField(entity, k).inDocumentCurrency === true)
  );
}

/** Чи може поле бути порожнім — лише тоді доречні «порожнє / заповнене». */
export function canBeEmpty(entity: ReportEntityDef, prismaPath: string): boolean {
  // Код валюти документа порожнім не буває: порожня валюта = базова (BR-RPT-029).
  if (prismaPath === entity.currencyPath) return false;
  const e = emptinessOf(entity, prismaPath);
  return e.optionalHops.length > 0 || e.leafNullable || e.text;
}

export function relationForPrefix(
  entity: ReportEntityDef,
  prefix: string,
): ReportRelationDef | undefined {
  return entity.relations.find(r => r.prismaPath === prefix);
}

export function assertEnumValue(enumName: string, value: unknown): void {
  if (!Object.prototype.hasOwnProperty.call(REGISTRY_ENUMS, enumName)) {
    throw new BadRequestException(
      translateError('err.reportBuilder.unknownEnum', getLocale(), { enumName }),
    );
  }
  const allowed = REGISTRY_ENUMS[enumName];
  const values = Array.isArray(value) ? value : [value];
  for (const v of values) {
    if (!allowed.includes(String(v))) {
      throw new BadRequestException(
        translateError('err.reportBuilder.disallowedEnumValue', getLocale(), {
          value: String(v),
          enumName,
        }),
      );
    }
  }
}

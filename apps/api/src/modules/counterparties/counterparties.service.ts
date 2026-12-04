import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ContractType,
  CounterpartyType,
  LegalForm,
  type NotificationChannel,
  Prisma,
} from '@prisma/client';
import { TRANSACTION_TIMEOUT_MS, translateError, type CounterpartyUpdateValues } from '@sto/shared';
import { getLocale } from '../../common/tenant/tenant-context';
import { calculatePagination } from '../../common/utils/pagination';
import { initCountsMap } from '../../common/utils/linked-counts';
import { containsInsensitive, escapeLike, searchContains } from '../../common/utils/like-pattern';
import { PrismaService } from '../../prisma/prisma.service';
import { telegramSubscriptionStatus } from '../notifications/telegram-recipients.service';
import { DocumentNumberService } from '../document-number/document-number.service';
import { AuditService } from '../audit/audit.service';
import { ibanFromBankAccount } from './counterparty-iban';
import { supplierProviderName } from '../supplier-api/adapters/supplier-provider-names';
import { CounterpartyStatusesService } from '../counterparty-statuses/counterparty-statuses.service';
import {
  ContractResponseDto,
  ContractSupplierLookupDto,
  CounterpartyQueryDto,
  CounterpartyResponseDto,
  CreateContractDto,
  CreateCounterpartyDto,
  CreateGarageDto,
  GarageResponseDto,
  PaginatedCounterpartiesDto,
  PaginatedSupplierLookupsDto,
  UpdateContractDto,
  UpdateCounterpartyDto,
} from './counterparties.dto';

/** Контрагенти з роллю постачальника (BR-CP-001); їх і лише їх читає комірник (BR-CP-014). */
const SUPPLIER_TYPES: readonly CounterpartyType[] = [
  CounterpartyType.SUPPLIER,
  CounterpartyType.BOTH,
];

// «Назва» контрагента обов'язкова, але гнучко: має бути companyName АБО firstName/lastName.
// Cross-field guard — DTO не може це виразити через @IsOptional на кожному полі окремо.
// TYPE-AWARE (Bug #739): для SUPPLIER назвою може бути ЛИШЕ companyName (у формі поля
// Ім'я/Прізвище приховані для постачальника). Раніше сирий API-виклик міг створити SUPPLIER
// лише з firstName → «безіменний» постачальник, ім'я недоступне у UI. Дзеркалить фронтовий
// hasCounterpartyName у CounterpartyForm.
function hasCounterpartyName(v: {
  type?: CounterpartyType | string | null;
  companyName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): boolean {
  if (v.type === CounterpartyType.SUPPLIER) return !!v.companyName?.trim();
  return !!(v.companyName?.trim() || v.firstName?.trim() || v.lastName?.trim());
}

/** Контрагенти з роллю клієнта (BR-CP-001): у нарядах, рахунках, оплатах клієнта. */
const CLIENT_TYPES: readonly CounterpartyType[] = [CounterpartyType.CLIENT, CounterpartyType.BOTH];

@Injectable()
export class CounterpartiesService {
  private readonly logger = new Logger(CounterpartiesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly documentNumberService: DocumentNumberService,
    private readonly audit: AuditService,
    private readonly counterpartyStatuses: CounterpartyStatusesService,
  ) {}

  async findAll(orgId: string, query: CounterpartyQueryDto): Promise<PaginatedCounterpartiesDto> {
    // types[] wins over type (single), supports ?types=SUPPLIER,BOTH
    const typeFilter = query.types?.length
      ? { type: { in: query.types } }
      : query.type
        ? { type: query.type }
        : {};

    const where = {
      orgId,
      ...(query.showDeleted ? {} : { deletedAt: null }),
      ...typeFilter,
      ...(query.q
        ? {
            OR: [
              { firstName: containsInsensitive(query.q) },
              { lastName: containsInsensitive(query.q) },
              { companyName: containsInsensitive(query.q) },
              { phone: { contains: escapeLike(query.q) } },
              { edrpou: { contains: escapeLike(query.q) } },
              // Search by vehicle license plate — user looks up client by car number
              {
                customerGarages: {
                  some: {
                    deletedAt: null,
                    vehicles: {
                      some: {
                        deletedAt: null,
                        licensePlate: containsInsensitive(query.q),
                      },
                    },
                  },
                },
              },
            ],
          }
        : {}),
    };

    const { skip, take } = calculatePagination({ page: query.page, limit: query.limit });
    const [items, total] = await Promise.all([
      this.prisma.counterparty.findMany({
        where,
        include: {
          settlementAccount: { select: { balance: true } },
          // Статуси-мітки у списку (badge-и у таблиці). edrpou лишається прихованим —
          // toDto без includeEdrpou-прапора мапить лише statuses, не edrpou.
          statusLinks: {
            select: { status: { select: { id: true, name: true, color: true, deletedAt: true } } },
          },
        },
        orderBy:
          query.sortBy === 'createdAt'
            ? [{ createdAt: query.sortDir === 'asc' ? 'asc' : 'desc' }]
            : query.sortBy === 'balance'
              ? [{ settlementAccount: { balance: query.sortDir === 'asc' ? 'asc' : 'desc' } }]
              : [{ lastName: query.sortDir === 'desc' ? 'desc' : 'asc' }, { companyName: 'asc' }],
        skip,
        take,
      }),
      this.prisma.counterparty.count({ where }),
    ]);

    return {
      items: items.map(item => this.toDto(item)),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /**
   * BR-CP-014: постачальники для ролі STOREKEEPER (рішення власника 2026-10-18). Фільтр ролі
   * постачальника — на сервері: запитані `types`/`type` лише звужують SUPPLIER/BOTH, а не
   * розширюють (комірник із `types=CLIENT` отримує порожній список). `select` — лише поля
   * вибору; пошук — за назвою, ім'ям і ЄДРПОУ (не телефоном і не номером авто клієнта);
   * сортування за балансом не діє (порядок за балансом розкрив би його). Видалених — немає.
   */
  async findSupplierLookups(
    orgId: string,
    query: CounterpartyQueryDto,
  ): Promise<PaginatedSupplierLookupsDto> {
    const requested = query.types?.length ? query.types : query.type ? [query.type] : undefined;
    const types = requested
      ? requested.filter(t => SUPPLIER_TYPES.includes(t))
      : [...SUPPLIER_TYPES];
    const where: Prisma.CounterpartyWhereInput = {
      orgId,
      deletedAt: null,
      type: { in: types },
    };
    const contains = searchContains(query.q);
    if (contains) {
      where.OR = [
        { companyName: contains },
        { lastName: contains },
        { firstName: contains },
        { edrpou: contains },
      ];
    }
    const dir = query.sortDir === 'desc' ? 'desc' : 'asc';
    const orderBy: Prisma.CounterpartyOrderByWithRelationInput[] =
      query.sortBy === 'createdAt'
        ? [{ createdAt: query.sortDir === 'asc' ? 'asc' : 'desc' }]
        : [{ lastName: dir }, { companyName: 'asc' }];
    const { skip, take } = calculatePagination({ page: query.page, limit: query.limit });
    const [items, total] = await Promise.all([
      this.prisma.counterparty.findMany({
        where,
        select: {
          id: true,
          type: true,
          firstName: true,
          lastName: true,
          companyName: true,
          edrpou: true,
        },
        orderBy,
        skip,
        take,
      }),
      this.prisma.counterparty.count({ where }),
    ]);
    return { items, total, page: query.page, limit: query.limit };
  }

  /**
   * BR-CP-014: договори закупівлі постачальника для ролі STOREKEEPER — номер і умови оплати.
   * Контрагент без ролі постачальника — 404, як неіснуючий (комірник клієнтів не бачить).
   */
  async findSupplierContracts(
    orgId: string,
    counterpartyId: string,
  ): Promise<ContractSupplierLookupDto[]> {
    const [cp, items] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null, type: { in: [...SUPPLIER_TYPES] } },
        select: { id: true },
      }),
      this.prisma.counterpartyContract.findMany({
        where: {
          counterpartyId,
          orgId,
          deletedAt: null,
          contractType: ContractType.PURCHASE,
        },
        select: {
          id: true,
          number: true,
          contractType: true,
          isPrimary: true,
          paymentDeferDays: true,
        },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        take: 200,
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    return items;
  }

  async findOne(orgId: string, id: string): Promise<CounterpartyResponseDto> {
    const [item, telegramSubscription] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id, orgId, deletedAt: null },
        include: {
          settlementAccount: { select: { balance: true } },
          statusLinks: {
            select: { status: { select: { id: true, name: true, color: true, deletedAt: true } } },
          },
        },
      }),
      // BR-AUT-041: статус підписки на бот — у картці контрагента.
      telegramSubscriptionStatus(this.prisma, orgId, 'counterparty', id),
    ]);
    if (!item)
      throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    return { ...this.toDto(item, true), telegramSubscription };
  }

  /** Призначити статус-мітку контрагенту (M:N). Валідує, що обидва належать org. Ідемпотентно (P2002→no-op). */
  async assignStatus(
    orgId: string,
    counterpartyId: string,
    statusId: string,
    userId?: string,
  ): Promise<CounterpartyResponseDto> {
    const [cp, status] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true },
      }),
      this.prisma.counterpartyStatus.findFirst({
        where: { id: statusId, orgId, deletedAt: null },
        select: { id: true },
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (!status)
      throw new NotFoundException(translateError('err.counterparty.statusNotFound', getLocale()));

    // Ідемпотентно: @@unique[counterpartyId,statusId] → повторний assign не дублює (P2002 ловимо як no-op).
    await this.prisma.counterpartyStatusLink
      .create({ data: { orgId, counterpartyId, statusId } })
      .catch((e: unknown) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return;
        throw e;
      });
    // counterpartyCount у кешованому довіднику статусів застаріває → скидаємо.
    await this.counterpartyStatuses.invalidateCache(orgId);
    if (userId) {
      this.audit
        .record(orgId, 'Counterparty', counterpartyId, 'UPDATE', userId, undefined, {
          assignedStatusId: statusId,
        })
        .catch(() => undefined);
    }
    return this.findOne(orgId, counterpartyId);
  }

  /** Зняти статус-мітку з контрагента. */
  async unassignStatus(
    orgId: string,
    counterpartyId: string,
    statusId: string,
    userId?: string,
  ): Promise<CounterpartyResponseDto> {
    const result = await this.prisma.counterpartyStatusLink.deleteMany({
      where: { orgId, counterpartyId, statusId },
    });
    if (result.count === 0)
      throw new NotFoundException(
        translateError('err.counterparty.statusNotAssigned', getLocale()),
      );
    // counterpartyCount у кешованому довіднику статусів застаріває → скидаємо.
    await this.counterpartyStatuses.invalidateCache(orgId);
    if (userId) {
      this.audit
        .record(orgId, 'Counterparty', counterpartyId, 'UPDATE', userId, undefined, {
          unassignedStatusId: statusId,
        })
        .catch(() => undefined);
    }
    return this.findOne(orgId, counterpartyId);
  }

  async create(
    orgId: string,
    dto: CreateCounterpartyDto,
    userId?: string,
  ): Promise<CounterpartyResponseDto> {
    if (!hasCounterpartyName(dto)) {
      throw new BadRequestException(translateError('err.counterparty.nameRequired', getLocale()));
    }
    // Pre-allocate contract number via DocumentNumberService BEFORE entering the main $transaction.
    // next() uses its own $transaction with SELECT FOR UPDATE — nesting transactions would deadlock or hide the lock.
    const needsContract = dto.type === 'SUPPLIER' || dto.type === 'BOTH';
    // Auto-create PURCHASE contract must use org-level currency (Settings → Org → «Валюта обліку»),
    // not hardcoded 'UAH' — breaks the documented invariant for orgs with non-UAH default currency.
    // Fallback to 'UAH' if settings row missing (fresh org). Both lookups are independent → Promise.all (-1 RTT).
    const [contractNumber, orgSettingsRow] = await Promise.all([
      needsContract
        ? this.documentNumberService.next(orgId, 'COUNTERPARTY_AGREEMENT')
        : Promise.resolve(null),
      needsContract
        ? this.prisma.organisationSettings.findUnique({
            where: { orgId },
            select: { currency: true },
          })
        : Promise.resolve(null),
    ]);
    const orgCurrency = orgSettingsRow?.currency ?? 'UAH';

    const item = await this.prisma.$transaction(
      async tx => {
        const cp = await tx.counterparty.create({
          data: {
            ...dto,
            iban: ibanFromBankAccount(dto.bankAccount),
            orgId,
            ...this.consentStamp(dto.marketingConsent, false, userId),
          },
        });
        // Auto-create settlement account
        await tx.settlementAccount.create({
          data: { orgId, counterpartyId: cp.id, balance: 0 },
        });
        // Auto-create default garage for clients
        if (dto.type === 'CLIENT' || dto.type === 'BOTH') {
          await tx.customerGarage.create({
            data: {
              orgId,
              counterpartyId: cp.id,
              name: 'Основний',
              isDefault: true,
            },
          });
        }
        // Auto-create primary PURCHASE contract for suppliers — currencyCode inherited from org settings.
        if (needsContract && contractNumber) {
          await tx.counterpartyContract.create({
            data: {
              orgId,
              counterpartyId: cp.id,
              number: contractNumber,
              contractType: ContractType.PURCHASE,
              startDate: new Date(),
              isPrimary: true,
              currencyCode: orgCurrency,
            },
          });
        }
        return tx.counterparty.findFirstOrThrow({
          where: { id: cp.id, orgId, deletedAt: null },
          include: { settlementAccount: { select: { balance: true } } },
        });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    // C1b: аудит створення контрагента («хто завів клієнта/постачальника»). Best-effort post-commit.
    if (userId) {
      this.audit
        .record(orgId, 'Counterparty', item.id, 'CREATE', userId, undefined, {
          type: dto.type,
          companyName: dto.companyName ?? null,
          firstName: dto.firstName ?? null,
          lastName: dto.lastName ?? null,
        })
        .catch((e: unknown) =>
          this.logger.warn(`Audit record failed: ${e instanceof Error ? e.message : e}`),
        );
    }
    return this.toDto(item);
  }

  async update(
    orgId: string,
    id: string,
    // Тіло вже пройшло counterpartyUpdateSchema: рядкове поле null = очистити, відсутнє = не чіпати.
    dto: UpdateCounterpartyDto | CounterpartyUpdateValues,
    userId?: string,
  ): Promise<CounterpartyResponseDto> {
    // Tenant guard + before-snapshot для аудиту. Bug #719: раніше select тягнув лише
    // {id,companyName,firstName,lastName} → аудит-diff порівнював цей звужений знімок з dto,
    // де решта полів = undefined → фейкові «companyName→undefined»/«id→undefined» записи.
    // Тягнемо повний набір auditable-полів (усі редаговані UpdateCounterpartyDto), щоб diff
    // рахувався коректно (справжнє from→to) і був знімком САМЕ ДО зміни.
    const existing = await this.prisma.counterparty.findFirst({
      where: { id, orgId, deletedAt: null },
      select: {
        type: true,
        companyName: true,
        firstName: true,
        lastName: true,
        edrpou: true,
        vatPayer: true,
        phone: true,
        email: true,
        notes: true,
        legalForm: true,
        legalAddress: true,
        actualAddress: true,
        bankAccount: true,
        bankName: true,
        contactPerson: true,
        taxNumber: true,
        noServiceMessages: true,
        marketingConsent: true,
        preferredChannel: true,
      },
    });
    if (!existing)
      throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    // Merged-стан: PATCH частковий → перевіряємо результат після застосування dto
    // (undefined = не чіпаємо, лишається наявне; null / '' = очищення).
    const merged = {
      // Bug #739: ефективний (пост-PATCH) type — інакше зміна CLIENT→SUPPLIER без companyName
      // (лишок firstName) пройшла б guard за старим типом і створила безіменного постачальника.
      type: dto.type !== undefined ? dto.type : existing.type,
      companyName: dto.companyName !== undefined ? dto.companyName : existing.companyName,
      firstName: dto.firstName !== undefined ? dto.firstName : existing.firstName,
      lastName: dto.lastName !== undefined ? dto.lastName : existing.lastName,
    };
    if (!hasCounterpartyName(merged)) {
      throw new BadRequestException(translateError('err.counterparty.nameRequired', getLocale()));
    }
    if (merged.type !== existing.type) {
      await this.assertRoleRemovable(orgId, id, existing.type, merged.type);
    }
    const item = await this.prisma.counterparty.update({
      where: { id, orgId },
      data: {
        ...dto,
        // BR-CP-018: IBAN для автозіставлення виписок — з реквізиту, лише коли його змінюють.
        ...(dto.bankAccount !== undefined ? { iban: ibanFromBankAccount(dto.bankAccount) } : {}),
        ...this.consentStamp(dto.marketingConsent, existing.marketingConsent, userId),
      },
      include: { settlementAccount: { select: { balance: true } } },
    });
    // C1b: аудит редагування — diff обчислює AuditService (old=знімок ДО зміни, new=dto).
    // Bug #719: old-snapshot обмежуємо РІВНО ключами, що присутні у dto — інакше buildDiff
    // зарахував би поля, яких PATCH не чіпав (existing має значення, dto — undefined), як
    // «очищені до undefined». Тепер old містить справжні попередні значення саме змінених полів.
    if (userId) {
      const oldSnapshot: Record<string, unknown> = {};
      for (const k of Object.keys(dto)) {
        if (k in existing) oldSnapshot[k] = (existing as Record<string, unknown>)[k];
      }
      this.audit
        .record(
          orgId,
          'Counterparty',
          id,
          'UPDATE',
          userId,
          oldSnapshot,
          dto as Record<string, unknown>,
        )
        .catch((e: unknown) =>
          this.logger.warn(`Audit record failed: ${e instanceof Error ? e.message : e}`),
        );
    }
    return this.toDto(item, true);
  }

  /**
   * BR-CP-020: зміна типу може забрати роль, лише коли в цієї ролі немає невидалених документів.
   * Додати роль (`CLIENT`/`SUPPLIER` → `BOTH`) можна завжди. Документ будь-якого статусу рахується:
   * скасований наряд чи оплата так само посилаються на контрагента в цій ролі. `Payment` не має
   * `deletedAt` (append-only, сторно лише позначається) — рахуються всі оплати клієнта.
   */
  private async assertRoleRemovable(
    orgId: string,
    id: string,
    from: CounterpartyType,
    to: CounterpartyType,
  ): Promise<void> {
    if (CLIENT_TYPES.includes(from) && !CLIENT_TYPES.includes(to)) {
      const [workOrders, invoices, payments] = await Promise.all([
        this.prisma.workOrder.count({ where: { orgId, counterpartyId: id, deletedAt: null } }),
        this.prisma.invoice.count({ where: { orgId, counterpartyId: id, deletedAt: null } }),
        this.prisma.payment.count({ where: { orgId, counterpartyId: id } }),
      ]);
      if (workOrders + invoices + payments > 0) {
        throw new BadRequestException(
          translateError('err.counterparty.clientRoleHasDocuments', getLocale(), {
            workOrders,
            invoices,
            payments,
          }),
        );
      }
    }
    if (SUPPLIER_TYPES.includes(from) && !SUPPLIER_TYPES.includes(to)) {
      const [purchaseOrders, supplierReturns, supplierPayments] = await Promise.all([
        this.prisma.purchaseOrder.count({ where: { orgId, supplierId: id, deletedAt: null } }),
        this.prisma.supplierReturn.count({ where: { orgId, supplierId: id, deletedAt: null } }),
        this.prisma.supplierPayment.count({ where: { orgId, supplierId: id, deletedAt: null } }),
      ]);
      if (purchaseOrders + supplierReturns + supplierPayments > 0) {
        throw new BadRequestException(
          translateError('err.counterparty.supplierRoleHasDocuments', getLocale(), {
            purchaseOrders,
            supplierReturns,
            supplierPayments,
          }),
        );
      }
    }
  }

  /**
   * BR-AUT-042: зміна згоди на маркетинг — сервер ставить дату й автора; той самий стан — без змін.
   */
  private consentStamp(
    next: boolean | undefined,
    current: boolean,
    userId: string | undefined,
  ): { marketingConsentAt: Date; marketingConsentById: string | null } | Record<string, never> {
    if (next === undefined || next === current) return {};
    return { marketingConsentAt: new Date(), marketingConsentById: userId ?? null };
  }

  async remove(orgId: string, id: string, userId?: string): Promise<void> {
    // MD-H1: не видаляти контрагента з непогашеним боргом або активними документами —
    // інакше борг «зникає» зі списку, а наряди/PO осиротіють на soft-deleted контрагента.
    const cp = await this.prisma.counterparty.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { settlementAccount: { select: { balance: true } } },
    });
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (cp.settlementAccount && Number(cp.settlementAccount.balance) !== 0) {
      throw new BadRequestException(
        translateError('err.counterparty.hasNonZeroBalance', getLocale()),
      );
    }
    // Активні (не-фінальні) наряди / незакриті замовлення / відкриті рахунки блокують видалення.
    // Bug #631: рахунки — той самий клас документів що наряди/PO. SENT/OVERDUE ловить balance-guard
    // (вони створили CHARGE), АЛЕ DRAFT-рахунок ще не має транзакції → balance=0 → осиротів би на
    // soft-deleted контрагента (лишається активним у списку рахунків з мертвим контрагентом).
    const [activeWo, openPo, openInvoice, activeConnections] = await Promise.all([
      this.prisma.workOrder.count({
        where: {
          orgId,
          counterpartyId: id,
          deletedAt: null,
          status: { notIn: ['ARCHIVED', 'CANCELLED'] },
        },
      }),
      this.prisma.purchaseOrder.count({
        where: {
          orgId,
          supplierId: id,
          deletedAt: null,
          status: { notIn: ['RECEIVED', 'CANCELLED'] },
        },
      }),
      this.prisma.invoice.count({
        where: {
          orgId,
          counterpartyId: id,
          deletedAt: null,
          status: { notIn: ['PAID', 'CANCELLED'] },
        },
      }),
      // BR-CP-019: увімкнене підключення до API постачальника — каталог синхронізується, замовлення
      // відправляються; без контрагента в довіднику воно працювало б «у нікуди». Вимкнене не заважає.
      this.prisma.supplierConnection.findMany({
        where: { orgId, counterpartyId: id, enabled: true, deletedAt: null },
        select: { name: true, provider: true },
        orderBy: { createdAt: 'asc' },
        // Підключень у контрагента одиниці; межа — лише проти OOM (§1, findMany без take).
        take: 50,
      }),
    ]);
    if (activeWo > 0) {
      throw new BadRequestException(
        translateError('err.counterparty.hasActiveWorkOrders', getLocale()),
      );
    }
    if (openPo > 0) {
      throw new BadRequestException(translateError('err.counterparty.hasOpenOrders', getLocale()));
    }
    if (openInvoice > 0) {
      throw new BadRequestException(
        translateError('err.counterparty.hasOpenInvoices', getLocale()),
      );
    }
    if (activeConnections.length > 0) {
      // Назва — як у списку підключень: власна або назва провайдера з реєстру адаптерів.
      const names = [
        ...new Set(activeConnections.map(c => c.name?.trim() || supplierProviderName(c.provider))),
      ].join(', ');
      throw new ConflictException(
        translateError('err.counterparty.hasActiveSupplierConnections', getLocale(), { names }),
      );
    }

    // sto-optimize: atomic updateMany with compound where — no race window between guard and write.
    const result = await this.prisma.counterparty.updateMany({
      where: { id, orgId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (result.count === 0)
      throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    // goodCount-паритет (Bug #725-клас): soft-delete контрагента з міткою міняє
    // counterpartyCount (_count.links filtered by counterparty.deletedAt:null) → скидаємо кеш довідника.
    await this.invalidateStatusesCacheIfLabeled(orgId, id);
    // C1b: аудит видалення (soft-delete) контрагента.
    if (userId) {
      this.audit
        .record(orgId, 'Counterparty', id, 'DELETE', userId, { deletedAt: null }, undefined)
        .catch((e: unknown) =>
          this.logger.warn(`Audit record failed: ${e instanceof Error ? e.message : e}`),
        );
    }
  }

  /** Скидає кеш довідника статусів лише коли контрагент має мітку (уникнення зайвої cache-churn). */
  private async invalidateStatusesCacheIfLabeled(
    orgId: string,
    counterpartyId: string,
  ): Promise<void> {
    const hasLabel = await this.prisma.counterpartyStatusLink.findFirst({
      where: { orgId, counterpartyId },
      select: { id: true },
    });
    if (hasLabel) await this.counterpartyStatuses.invalidateCache(orgId);
  }

  // ─── Garages ─────────────────────────────────────────────

  async findGarages(orgId: string, counterpartyId: string): Promise<GarageResponseDto[]> {
    // Parallel parent guard + child list — independent tenant-safe reads (-1 RTT).
    const [cp, items] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true },
      }),
      this.prisma.customerGarage.findMany({
        where: { counterpartyId, orgId, deletedAt: null },
        orderBy: { name: 'asc' },
        take: 50,
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    return items.map(item => this.toGarageDto(item));
  }

  async createGarage(
    orgId: string,
    counterpartyId: string,
    dto: CreateGarageDto,
  ): Promise<GarageResponseDto> {
    // sto-optimize: narrow tenant guard (id-only select) замість findOne що тягне
    // повний Counterparty + settlementAccount include. Existence лише потрібна.
    const cp = await this.prisma.counterparty.findFirst({
      where: { id: counterpartyId, orgId, deletedAt: null },
      select: { id: true },
    });
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    // Інваріант: лише один гараж може бути default per counterparty.
    // updateMany(isDefault→false) є no-op коли нема default-гаражу або isDefault=false передано.
    const item = await this.prisma.$transaction(
      async tx => {
        if (dto.isDefault === true) {
          await tx.customerGarage.updateMany({
            where: { orgId, counterpartyId, isDefault: true, deletedAt: null },
            data: { isDefault: false },
          });
        }
        return tx.customerGarage.create({
          data: { orgId, counterpartyId, ...dto },
        });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    return this.toGarageDto(item);
  }

  async removeGarage(orgId: string, counterpartyId: string, garageId: string): Promise<void> {
    // Parallel parent (counterparty) guard + child (garage) tenant-scoped fetch (-1 RTT).
    // select.isDefault — needed to auto-promote next sibling when deleting the default garage.
    const [cp, garage] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true },
      }),
      this.prisma.customerGarage.findFirst({
        where: { id: garageId, counterpartyId, orgId, deletedAt: null },
        select: { id: true, isDefault: true },
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (!garage)
      throw new NotFoundException(translateError('err.counterparty.garageNotFound', getLocale()));
    // Auto-promote the oldest active sibling as new default — otherwise the invariant
    // «counterparty always has a default garage» is silently broken.
    await this.prisma.$transaction(
      async tx => {
        // BR-CP-015: гараж із живим авто не видаляється — авто лишилось би без гаража
        // (рішення власника 2026-10-22). Перевірка в транзакції, до запису. Рядок гаража спершу
        // блокується (FOR UPDATE): створення авто тримає його FOR SHARE до вставки, тож лічильник
        // нижче бачить і авто, що створюється одночасно (TECH-DEBT §17.2).
        await tx.$queryRaw`
          SELECT id FROM customer_garages WHERE id = ${garageId}::uuid AND "orgId" = ${orgId}::uuid
          FOR UPDATE
        `;
        const liveVehicles = await tx.vehicle.count({
          where: { orgId, customerGarageId: garageId, deletedAt: null },
        });
        if (liveVehicles > 0)
          throw new BadRequestException(
            translateError('err.counterparty.garageHasVehicles', getLocale()),
          );
        await tx.customerGarage.update({
          where: { id: garageId, orgId },
          data: { deletedAt: new Date() },
        });
        if (garage.isDefault) {
          const nextSibling = await tx.customerGarage.findFirst({
            where: {
              orgId,
              counterpartyId,
              deletedAt: null,
              id: { not: garageId },
            },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          if (nextSibling) {
            await tx.customerGarage.update({
              where: { id: nextSibling.id, orgId },
              data: { isDefault: true },
            });
          }
        }
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  }

  // ─── Contracts ───────────────────────────────────────────

  private validateContractType(cpType: CounterpartyType, contractType: ContractType): void {
    if (cpType === CounterpartyType.SUPPLIER && contractType === ContractType.SALE)
      throw new BadRequestException(
        translateError('err.counterparty.supplierOnlyPurchaseContract', getLocale()),
      );
    if (cpType === CounterpartyType.CLIENT && contractType === ContractType.PURCHASE)
      throw new BadRequestException(
        translateError('err.counterparty.clientOnlySaleContract', getLocale()),
      );
  }

  async findContracts(
    orgId: string,
    counterpartyId: string,
    showDeleted = false,
  ): Promise<ContractResponseDto[]> {
    const [cp, items] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true },
      }),
      // findMany without take is OOM risk. 200 is generous —
      // realistic contract count per counterparty is <10.
      // showDeleted: показує soft-deleted договори (форма контрагента, галка).
      this.prisma.counterpartyContract.findMany({
        where: { counterpartyId, orgId, ...(showDeleted ? {} : { deletedAt: null }) },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
        take: 200,
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    return items.map(c => this.toContractDto(c));
  }

  async restoreContract(
    orgId: string,
    counterpartyId: string,
    contractId: string,
  ): Promise<ContractResponseDto> {
    // Bug #603: parent-CP guard — дзеркалить прекчеки findContracts/create/update/removeContract.
    // Без цього silent orphan: contract.deletedAt=null, counterparty.deletedAt=not-null →
    // договір видно через прямий GET, але список для CP повертає 404 (Контрагента не знайдено).
    const cp = await this.prisma.counterparty.findFirst({
      where: { id: counterpartyId, orgId, deletedAt: null },
      select: { id: true },
    });
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    // Atomic updateMany з `NOT: { deletedAt: null }` (еталон brands.service.restore).
    // isPrimary → false при відновленні: інакше можливий ДРУГИЙ головний того ж
    // contractType (якщо за час видалення інший став головним). Користувач за потреби
    // робить відновлений головним вручну — уникаємо дубля-primary без зайвого запиту.
    const result = await this.prisma.counterpartyContract.updateMany({
      where: { id: contractId, counterpartyId, orgId, NOT: { deletedAt: null } },
      data: { deletedAt: null, isPrimary: false },
    });
    if (result.count === 0)
      throw new NotFoundException(
        translateError('err.counterparty.deletedContractNotFound', getLocale()),
      );
    const contract = await this.prisma.counterpartyContract.findFirstOrThrow({
      where: { id: contractId, orgId },
    });
    return this.toContractDto(contract);
  }

  async createContract(
    orgId: string,
    counterpartyId: string,
    dto: CreateContractDto,
  ): Promise<ContractResponseDto> {
    // isPrimary is scoped PER contractType — a BOTH-type counterparty can have one primary PURCHASE
    // and one primary SALE simultaneously. Swapping across both types broke the auto-PURCHASE invariant.
    // currencyCode is a raw string without a DB FK — must validate it exists in Currency table
    // (same as Settings.updateOrganisationSettings). Without guard, `currencyCode: 'XYZ'` is saved
    // silently → UX broken in invoices (`'1 000.00 XYZ'`) + downstream FX calculations fail.
    const [cp, sameTypeCount, currencyExists] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true, type: true },
      }),
      this.prisma.counterpartyContract.count({
        where: { counterpartyId, orgId, deletedAt: null, contractType: dto.contractType },
      }),
      dto.currencyCode !== undefined
        ? this.prisma.currency.findFirst({
            where: { orgId, code: dto.currencyCode, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (dto.currencyCode !== undefined && !currencyExists) {
      throw new BadRequestException(
        translateError('err.counterparty.currencyNotFound', getLocale(), {
          code: dto.currencyCode,
        }),
      );
    }
    this.validateContractType(cp.type, dto.contractType);

    const number =
      dto.number ?? (await this.documentNumberService.next(orgId, 'COUNTERPARTY_AGREEMENT'));
    const makePrimary = sameTypeCount === 0 || dto.isPrimary === true;

    const contract = await this.prisma.$transaction(
      async tx => {
        if (makePrimary) {
          await tx.counterpartyContract.updateMany({
            where: {
              counterpartyId,
              orgId,
              deletedAt: null,
              contractType: dto.contractType,
            },
            data: { isPrimary: false },
          });
        }
        return tx.counterpartyContract.create({
          data: {
            orgId,
            counterpartyId,
            number,
            contractType: dto.contractType,
            startDate: new Date(dto.startDate),
            endDate: dto.endDate ? new Date(dto.endDate) : null,
            isPrimary: makePrimary,
            creditLimit: dto.creditLimit ?? null,
            currencyCode: dto.currencyCode ?? 'UAH',
            paymentDeferDays: dto.paymentDeferDays ?? null,
          },
        });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    return this.toContractDto(contract);
  }

  async updateContract(
    orgId: string,
    counterpartyId: string,
    contractId: string,
    dto: UpdateContractDto,
  ): Promise<ContractResponseDto> {
    // Paired currencyCode guard for PATCH — without it a PATCH can substitute an invalid code
    // even if createContract blocks it. Runs in parallel with cp + contract lookups.
    const [cp, contract, currencyExists] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true, type: true },
      }),
      this.prisma.counterpartyContract.findFirst({
        where: { id: contractId, counterpartyId, orgId, deletedAt: null },
        select: { contractType: true },
      }),
      dto.currencyCode !== undefined
        ? this.prisma.currency.findFirst({
            where: { orgId, code: dto.currencyCode, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(null),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (!contract)
      throw new NotFoundException(translateError('err.counterparty.contractNotFound', getLocale()));
    if (dto.currencyCode !== undefined && !currencyExists) {
      throw new BadRequestException(
        translateError('err.counterparty.currencyNotFound', getLocale(), {
          code: dto.currencyCode,
        }),
      );
    }

    if (dto.contractType) {
      this.validateContractType(cp.type, dto.contractType);
    }

    // Scope isPrimary swap to SAME contractType only — otherwise setting a SALE contract as primary
    // would unset primary on PURCHASE contracts.
    const swapType = dto.contractType ?? contract.contractType;

    const updated = await this.prisma.$transaction(
      async tx => {
        if (dto.isPrimary === true) {
          await tx.counterpartyContract.updateMany({
            where: {
              counterpartyId,
              orgId,
              deletedAt: null,
              contractType: swapType,
              id: { not: contractId },
            },
            data: { isPrimary: false },
          });
        }
        return tx.counterpartyContract.update({
          where: { id: contractId, orgId },
          data: {
            ...(dto.number !== undefined && { number: dto.number }),
            ...(dto.contractType !== undefined && { contractType: dto.contractType }),
            ...(dto.startDate !== undefined && { startDate: new Date(dto.startDate) }),
            ...(dto.endDate !== undefined && {
              endDate: dto.endDate ? new Date(dto.endDate) : null,
            }),
            ...(dto.isPrimary !== undefined && { isPrimary: dto.isPrimary }),
            ...(dto.creditLimit !== undefined && { creditLimit: dto.creditLimit }),
            ...(dto.currencyCode !== undefined && { currencyCode: dto.currencyCode }),
            ...(dto.paymentDeferDays !== undefined && { paymentDeferDays: dto.paymentDeferDays }),
          },
        });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    return this.toContractDto(updated);
  }

  async removeContract(orgId: string, counterpartyId: string, contractId: string): Promise<void> {
    // Read contractType + isPrimary to count only same-type contracts for SUPPLIER guard
    // and auto-promote next primary after deleting the current primary.
    const [cp, contract] = await Promise.all([
      this.prisma.counterparty.findFirst({
        where: { id: counterpartyId, orgId, deletedAt: null },
        select: { id: true, type: true },
      }),
      this.prisma.counterpartyContract.findFirst({
        where: { id: contractId, counterpartyId, orgId, deletedAt: null },
        select: { id: true, contractType: true, isPrimary: true },
      }),
    ]);
    if (!cp) throw new NotFoundException(translateError('err.counterparty.notFound', getLocale()));
    if (!contract)
      throw new NotFoundException(translateError('err.counterparty.contractNotFound', getLocale()));

    // Guard + soft-delete + auto-promote must be atomic. Counting OUTSIDE the transaction
    // creates a race: two concurrent deletes both see count=2 and both proceed → SUPPLIER
    // ends up with 0 contracts. Inside the tx the second writer either sees the first delete
    // (count drops to 1 → guard fires) or rolls back on conflict.
    // Gate the soft-delete on `deletedAt: null` so a re-delete after concurrent winner
    // is a no-op (updateMany.count === 0) instead of resurrecting deletedAt + re-running auto-promote.
    await this.prisma.$transaction(
      async tx => {
        if (cp.type === CounterpartyType.SUPPLIER) {
          const purchaseCount = await tx.counterpartyContract.count({
            where: {
              counterpartyId,
              orgId,
              deletedAt: null,
              contractType: ContractType.PURCHASE,
            },
          });
          if (purchaseCount <= 1) {
            throw new BadRequestException(
              translateError('err.counterparty.supplierNeedsAtLeastOneContract', getLocale()),
            );
          }
        }

        const deleted = await tx.counterpartyContract.updateMany({
          where: { id: contractId, counterpartyId, orgId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        // Concurrent delete winner — nothing to promote, exit cleanly.
        if (deleted.count === 0) return;

        // If deleting a primary contract, auto-promote the next remaining contract of the same type.
        // Otherwise the counterparty would be left without a primary contract for that type —
        // breaking the invariant used by WorkOrder/PurchaseOrder auto-selection.
        if (contract.isPrimary) {
          const next = await tx.counterpartyContract.findFirst({
            where: {
              counterpartyId,
              orgId,
              deletedAt: null,
              contractType: contract.contractType,
              id: { not: contractId },
            },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });
          if (next) {
            await tx.counterpartyContract.update({
              where: { id: next.id, orgId },
              data: { isPrimary: true },
            });
          }
        }
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  }

  private toContractDto(c: {
    id: string;
    orgId: string;
    counterpartyId: string;
    number: string;
    contractType: ContractType;
    startDate: Date;
    endDate: Date | null;
    isPrimary: boolean;
    creditLimit: Prisma.Decimal | null;
    currencyCode: string;
    paymentDeferDays: number | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
  }): ContractResponseDto {
    return {
      id: c.id,
      orgId: c.orgId,
      counterpartyId: c.counterpartyId,
      number: c.number,
      contractType: c.contractType,
      startDate: c.startDate.toISOString().slice(0, 10),
      endDate: c.endDate ? c.endDate.toISOString().slice(0, 10) : null,
      isPrimary: c.isPrimary,
      creditLimit: c.creditLimit ? Number(c.creditLimit) : null,
      currencyCode: c.currencyCode,
      paymentDeferDays: c.paymentDeferDays,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : c.createdAt,
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : c.updatedAt,
      deletedAt: c.deletedAt instanceof Date ? c.deletedAt.toISOString() : c.deletedAt,
    };
  }

  private toDto(
    item: {
      id: string;
      orgId: string;
      type: string;
      firstName: string | null;
      lastName: string | null;
      companyName: string | null;
      edrpou: string | null;
      vatPayer: boolean;
      phone: string | null;
      email: string | null;
      notes: string | null;
      legalForm: LegalForm | null;
      legalAddress: string | null;
      actualAddress: string | null;
      bankAccount: string | null;
      bankName: string | null;
      contactPerson: string | null;
      taxNumber: string | null;
      noServiceMessages?: boolean;
      marketingConsent?: boolean;
      marketingConsentAt?: Date | null;
      marketingConsentById?: string | null;
      preferredChannel?: NotificationChannel | null;
      createdAt: Date;
      updatedAt: Date;
      deletedAt?: Date | null;
      settlementAccount: { balance: Prisma.Decimal } | null;
      statusLinks?: {
        status: { id: string; name: string; color: string; deletedAt: Date | null };
      }[];
    },
    includeEdrpou = false,
  ): CounterpartyResponseDto {
    return {
      id: item.id,
      orgId: item.orgId,
      type: item.type as CounterpartyType,
      firstName: item.firstName,
      lastName: item.lastName,
      companyName: item.companyName,
      // edrpou exposed only on detail view — sensitive identifier
      edrpou: includeEdrpou ? item.edrpou : undefined,
      vatPayer: item.vatPayer,
      phone: item.phone,
      email: item.email,
      notes: item.notes,
      legalForm: item.legalForm,
      legalAddress: item.legalAddress,
      actualAddress: item.actualAddress,
      bankAccount: item.bankAccount,
      bankName: item.bankName,
      contactPerson: item.contactPerson,
      taxNumber: item.taxNumber,
      balance: item.settlementAccount ? Number(item.settlementAccount.balance) : 0,
      // Згода на повідомлення (BR-AUT-042).
      noServiceMessages: item.noServiceMessages,
      marketingConsent: item.marketingConsent,
      marketingConsentAt: item.marketingConsentAt?.toISOString() ?? null,
      marketingConsentById: item.marketingConsentById ?? null,
      preferredChannel: item.preferredChannel ?? null,
      createdAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : item.createdAt,
      updatedAt: item.updatedAt instanceof Date ? item.updatedAt.toISOString() : item.updatedAt,
      deletedAt: item.deletedAt instanceof Date ? item.deletedAt.toISOString() : item.deletedAt,
      // Статуси-мітки лише коли include-нуто (detail view). Фільтр deletedAt:null — soft-deleted
      // статус приховується, але link лишається (restore відновлює призначення).
      statuses: item.statusLinks
        ? item.statusLinks
            .filter(l => l.status.deletedAt === null)
            .map(l => ({ id: l.status.id, name: l.status.name, color: l.status.color }))
        : undefined,
    };
  }

  private toGarageDto(g: {
    id: string;
    counterpartyId: string;
    name: string;
    address: string | null;
    notes: string | null;
    isDefault: boolean;
    createdAt: Date;
  }): GarageResponseDto {
    return {
      id: g.id,
      counterpartyId: g.counterpartyId,
      name: g.name,
      address: g.address,
      notes: g.notes,
      isDefault: g.isDefault,
      createdAt: g.createdAt instanceof Date ? g.createdAt.toISOString() : g.createdAt,
    };
  }

  // ─── Пов'язані документи ─────────────────────────────────────────────────
  // Документи, у яких фігурує контрагент: рахунки, замовлення постачальнику,
  // оплати постачальнику, повернення постачальнику. Дзеркалить WorkOrder-патерн
  // (orgId + deletedAt:null, take:500, Decimal→Number).

  async getLinkedDocuments(orgId: string, counterpartyId: string) {
    const TAKE = 500;
    // Guard існування (tenant-safe). Не знайдено → порожні секції (без throw).
    const cp = await this.prisma.counterparty.findFirst({
      where: { id: counterpartyId, orgId, deletedAt: null },
      select: { id: true },
    });
    if (!cp) {
      return { invoices: [], purchaseOrders: [], supplierPayments: [], supplierReturns: [] };
    }

    const [invoices, purchaseOrders, supplierPayments, supplierReturns] = await Promise.all([
      this.prisma.invoice.findMany({
        where: { counterpartyId, orgId, deletedAt: null },
        select: {
          id: true,
          number: true,
          status: true,
          amount: true,
          documentDate: true,
          currency: { select: { code: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: TAKE,
      }),
      this.prisma.purchaseOrder.findMany({
        where: { supplierId: counterpartyId, orgId, deletedAt: null },
        select: { id: true, number: true, status: true, totalAmount: true, documentDate: true },
        orderBy: { createdAt: 'desc' },
        take: TAKE,
      }),
      this.prisma.supplierPayment.findMany({
        where: { supplierId: counterpartyId, orgId, deletedAt: null },
        select: {
          id: true,
          number: true,
          status: true,
          amount: true,
          method: true,
          documentDate: true,
          currency: { select: { code: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: TAKE,
      }),
      this.prisma.supplierReturn.findMany({
        where: { supplierId: counterpartyId, orgId, deletedAt: null },
        select: { id: true, number: true, status: true, totalAmount: true, documentDate: true },
        orderBy: { createdAt: 'desc' },
        take: TAKE,
      }),
    ]);

    return {
      // Суми рахунків і оплат — у валюті документа (currencyCode; null — базова).
      invoices: invoices.map(({ currency, ...i }) => ({
        ...i,
        amount: Number(i.amount),
        currencyCode: currency?.code ?? null,
      })),
      purchaseOrders: purchaseOrders.map(p => ({ ...p, totalAmount: Number(p.totalAmount) })),
      supplierPayments: supplierPayments.map(({ currency, ...p }) => ({
        ...p,
        amount: Number(p.amount),
        currencyCode: currency?.code ?? null,
      })),
      supplierReturns: supplierReturns.map(r => ({ ...r, totalAmount: Number(r.totalAmount) })),
    };
  }

  async getLinkedCounts(
    orgId: string,
    ids: string[],
  ): Promise<
    Record<
      string,
      {
        invoices: number;
        purchaseOrders: number;
        supplierPayments: number;
        supplierReturns: number;
      }
    >
  > {
    if (ids.length === 0) return {};
    const result = initCountsMap(ids, [
      'invoices',
      'purchaseOrders',
      'supplierPayments',
      'supplierReturns',
    ] as const);

    const [inv, po, sp, sr] = await Promise.all([
      this.prisma.invoice.groupBy({
        by: ['counterpartyId'],
        where: { counterpartyId: { in: ids }, orgId, deletedAt: null },
        _count: { id: true },
      }),
      this.prisma.purchaseOrder.groupBy({
        by: ['supplierId'],
        where: { supplierId: { in: ids }, orgId, deletedAt: null },
        _count: { id: true },
      }),
      this.prisma.supplierPayment.groupBy({
        by: ['supplierId'],
        where: { supplierId: { in: ids }, orgId, deletedAt: null },
        _count: { id: true },
      }),
      this.prisma.supplierReturn.groupBy({
        by: ['supplierId'],
        where: { supplierId: { in: ids }, orgId, deletedAt: null },
        _count: { id: true },
      }),
    ]);

    for (const r of inv)
      if (result[r.counterpartyId]) result[r.counterpartyId].invoices = r._count.id;
    for (const r of po) if (result[r.supplierId]) result[r.supplierId].purchaseOrders = r._count.id;
    for (const r of sp)
      if (result[r.supplierId]) result[r.supplierId].supplierPayments = r._count.id;
    for (const r of sr)
      if (result[r.supplierId]) result[r.supplierId].supplierReturns = r._count.id;

    return result;
  }
}

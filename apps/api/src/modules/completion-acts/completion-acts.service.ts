import { Injectable, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CompletionActStatus } from '@prisma/client';
import {
  formatPersonName,
  formatVehicleLabel,
  TRANSACTION_TIMEOUT_MS,
  translateError,
  WO_COMPLETION_ACT_STATUSES,
} from '@sto/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { lineAmount, money, sumMoney } from '../../common/utils/money';
import { getLocale } from '../../common/tenant/tenant-context';
import { DocumentNumberService } from '../document-number/document-number.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PdfService } from '../pdf/pdf.service';
import { OrgPrintInfoService } from '../pdf/org-print-info.service';
import { lockWorkOrdersForUpdate } from '../work-orders/work-order-stock-requirements';
import {
  settleIfFullyPaidInTx,
  transitionWorkOrderStatusInTx,
  type WorkOrderStatusStep,
} from '../work-orders/work-order-status';
import {
  WORK_ORDER_EVENTS,
  WorkOrderTransitionedEvent,
} from '../work-orders/events/work-order.events';
import {
  CompletionActResponseDto,
  CompletionActLineDto,
  SignCompletionActDto,
  PaginatedCompletionActsDto,
} from './completion-acts.dto';

@Injectable()
export class CompletionActsService {
  private readonly logger = new Logger(CompletionActsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly docNumbers: DocumentNumberService,
    private readonly invoices: InvoicesService,
    private readonly pdf: PdfService,
    private readonly events: EventEmitter2,
    // Реквізити й логотип організації для шапки друкованого акта.
    private readonly orgPrintInfo: OrgPrintInfoService,
  ) {}

  async findAll(orgId: string, workOrderId?: string): Promise<PaginatedCompletionActsDto> {
    // Exclude CANCELLED acts from the active list: cancel() only changes status, does not soft-delete.
    // Without this filter the frontend sees the CANCELLED act after reload → setCompletionAct(items[0])
    // → user can't click "Create act" because a record already exists in that state.
    const where = {
      orgId,
      deletedAt: null,
      status: { not: CompletionActStatus.CANCELLED },
      ...(workOrderId ? { workOrderId } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.completionAct.findMany({
        where,
        include: {
          workOrder: {
            select: {
              number: true,
              counterparty: { select: { firstName: true, lastName: true, companyName: true } },
              vehicle: { select: { make: true, model: true, licensePlate: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      this.prisma.completionAct.count({ where }),
    ]);
    return { items: items.map(item => this.toDto(item)), total };
  }

  async findOne(orgId: string, id: string): Promise<CompletionActResponseDto> {
    const item = await this.prisma.completionAct.findFirst({
      where: { id, orgId, deletedAt: null },
      include: {
        workOrder: {
          select: {
            number: true,
            counterparty: { select: { firstName: true, lastName: true, companyName: true } },
            vehicle: { select: { make: true, model: true, licensePlate: true } },
            // narrow projection: buildLines() use лише normoHours/price/amount/workId + work.name (lines)
            // та quantity/price/amount/goodId + good.name (parts). Раніше include тягнув orgId/branchId/
            // workOrderId/sortOrder/costPrice/description/deletedAt etc. per row × 500 take = багато зайвого.
            lines: {
              where: { deletedAt: null },
              orderBy: { createdAt: 'asc' },
              take: 500,
              select: {
                normoHours: true,
                actualHours: true,
                price: true,
                amount: true,
                workId: true,
                work: { select: { name: true } },
              },
            },
            parts: {
              where: { deletedAt: null },
              orderBy: { createdAt: 'asc' },
              take: 500,
              select: {
                quantity: true,
                price: true,
                amount: true,
                goodId: true,
                good: { select: { name: true, unit: true } },
              },
            },
          },
        },
      },
    });
    if (!item)
      throw new NotFoundException(translateError('err.completionAct.notFound', getLocale()));
    const lines = this.buildLines(item.workOrder);
    return this.toDto(item, lines);
  }

  async createFromWorkOrder(orgId: string, workOrderId: string): Promise<CompletionActResponseDto> {
    // Run WO fetch + duplicate check in parallel — saves one sequential DB round-trip
    const [wo, existing] = await Promise.all([
      this.prisma.workOrder.findFirst({
        where: { id: workOrderId, orgId, deletedAt: null },
        include: {
          counterparty: { select: { firstName: true, lastName: true, companyName: true } },
          vehicle: { select: { make: true, model: true, licensePlate: true } },
          lines: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'asc' },
            include: { work: { select: { name: true } } },
            take: 500,
          },
          parts: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'asc' },
            include: { good: { select: { name: true, unit: true } } },
            take: 500,
          },
        },
      }),
      // Narrow projection — лише факт існування активного акта потрібен для guard.
      this.prisma.completionAct.findFirst({
        where: {
          orgId,
          workOrderId,
          deletedAt: null,
          status: { not: CompletionActStatus.CANCELLED },
        },
        select: { id: true },
      }),
    ]);
    if (!wo)
      throw new NotFoundException(
        translateError('err.completionAct.workOrderNotFound', getLocale()),
      );
    // BR-WO-006: ті самі статуси, що й рахунок з наряду (WO_INVOICE_CREATABLE_STATUSES) — разом
    // із «Оплачено»: наряд, сплачений повністю до «Виставлено», акта ще не має (TECH-DEBT (б) №51).
    if (!WO_COMPLETION_ACT_STATUSES.includes(wo.status)) {
      throw new BadRequestException(
        translateError('err.completionAct.workOrderNotCompleted', getLocale()),
      );
    }
    if (existing)
      throw new BadRequestException(translateError('err.completionAct.activeExists', getLocale()));

    // docNumbers.next() відкриває власну транзакцію (SELECT FOR UPDATE лічильника) — до нашої.
    const number = await this.docNumbers.next(orgId, 'COMPLETION_ACT');

    // BR-WO-006: акт створюється під блокуванням рядка наряду, а статус наряду й наявність
    // активного акта перевіряються ще раз уже під ним. Читання вище — без блокування: наряд,
    // скасований між ним і вставкою, лишав чернетку акта на скасованому наряді (скасування гасить
    // лише ті чернетки, що вже існують). Порядок блокувань «наряд → акт» той самий, що в
    // скасуванні наряду і в sign(); заодно два одночасні «Сформувати акт» не дають двох чернеток.
    const act = await this.prisma.$transaction(
      async tx => {
        await lockWorkOrdersForUpdate(tx, orgId, [workOrderId]);
        const locked = await tx.workOrder.findFirst({
          where: { id: workOrderId, orgId, deletedAt: null },
          select: { status: true },
        });
        if (!locked)
          throw new NotFoundException(
            translateError('err.completionAct.workOrderNotFound', getLocale()),
          );
        if (!WO_COMPLETION_ACT_STATUSES.includes(locked.status)) {
          throw new BadRequestException(
            translateError('err.completionAct.workOrderNotCompleted', getLocale()),
          );
        }
        const active = await tx.completionAct.findFirst({
          where: {
            orgId,
            workOrderId,
            deletedAt: null,
            status: { not: CompletionActStatus.CANCELLED },
          },
          select: { id: true },
        });
        if (active)
          throw new BadRequestException(
            translateError('err.completionAct.activeExists', getLocale()),
          );

        return tx.completionAct.create({
          data: { orgId, workOrderId, number, status: CompletionActStatus.DRAFT },
          include: {
            workOrder: {
              select: {
                number: true,
                counterparty: { select: { firstName: true, lastName: true, companyName: true } },
                vehicle: { select: { make: true, model: true, licensePlate: true } },
              },
            },
          },
        });
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );

    const lines = this.buildLines(wo);
    return this.toDto(act, lines);
  }

  async sign(
    orgId: string,
    id: string,
    dto: SignCompletionActDto,
    userId?: string,
  ): Promise<CompletionActResponseDto> {
    let workOrderId: string | null = null;
    // Переходи наряду в транзакції підписання — події TRANSITIONED для них після коміту.
    const steps: WorkOrderStatusStep[] = [];

    await this.prisma.$transaction(
      async tx => {
        // sto-optimize: narrow projection — потрібен лише act.status (guard) + workOrder.{id,status}.
        // Раніше include тягнуло orgId/syncVersion/deletedAt/signedAt/signedBy/clientPhone/notes/createdAt/updatedAt — все ігнорується далі (mutation читає id+orgId з where).
        const act = await tx.completionAct.findFirst({
          where: { id, orgId, deletedAt: null },
          select: { status: true, workOrder: { select: { id: true, status: true } } },
        });
        if (!act)
          throw new NotFoundException(translateError('err.completionAct.notFound', getLocale()));
        if (act.status !== CompletionActStatus.DRAFT) {
          throw new BadRequestException(
            translateError('err.completionAct.onlyDraftSignable', getLocale()),
          );
        }
        // BR-WO-006 (Bug #795): акт скасованого наряду не підписується. Раніше підпис проходив,
        // користувач бачив успіх, а авто-рахунок мовчки не створювався. Скасування наряду саме
        // гасить чернетки актів (WorkOrdersService.transition) — ця гілка закриває гонку, коли
        // акт створили або прочитали до скасування.
        if (act.workOrder?.status === 'CANCELLED') {
          throw new BadRequestException(
            translateError('err.completionAct.workOrderCancelled', getLocale()),
          );
        }

        // BR-WO-006: блокування наряду ДО запису в акт — порядок «наряд → акт», як у скасуванні
        // наряду (CAS наряду, потім його чернетки актів) і у створенні акта. Без нього sign()
        // (акт → наряд) і скасування (наряд → акт) зустрічно чекали б одне одного (deadlock).
        // Наряд, скасований між читанням вище і цим блокуванням, уже погасив чернетку — CAS нижче
        // її не знайде і відкотить підписання.
        if (act.workOrder) await lockWorkOrdersForUpdate(tx, orgId, [act.workOrder.id]);

        // Ідемпотентність sign (анти-race/анти-retry): findFirst вище — plain SELECT під
        // READ COMMITTED (без блокування), тож два concurrent sign() обидва бачать DRAFT →
        // подвійний WO→INVOICED перехід + подвійна спроба auto-invoice. CAS
        // `updateMany where status:DRAFT` row-locked атомарно переводить DRAFT→SIGNED: лише
        // перший запит отримує count=1, другий count=0 → throw → rollback. Дзеркалить
        // supplier-payments.confirm (FIN-C1) + stock-documents.transition CAS.
        const cas = await tx.completionAct.updateMany({
          where: { id, orgId, deletedAt: null, status: CompletionActStatus.DRAFT },
          data: {
            status: CompletionActStatus.SIGNED,
            signedAt: new Date(),
            signedBy: dto.signedBy ?? null,
            clientPhone: dto.clientPhone ?? null,
            notes: dto.notes ?? null,
          },
        });
        if (cas.count === 0) {
          throw new BadRequestException(
            translateError('err.completionAct.statusChanged', getLocale()),
          );
        }

        // BR-WO-001: статус наряду — лише через FSM. Не прямий update: той не перевіряв
        // перехід і не мав CAS, тож наряд, скасований між читанням вище і цим записом,
        // мовчки ставав INVOICED. Тепер такий конфлікт відкочує підписання.
        if (act.workOrder?.status === 'COMPLETED') {
          await transitionWorkOrderStatusInTx(
            tx,
            orgId,
            act.workOrder.id,
            'COMPLETED',
            'INVOICED',
            userId,
          );
          steps.push({ from: 'COMPLETED', to: 'INVOICED' });
          // BR-WO-016: наряд, сплачений повністю авансом, іде далі до «Оплачено» в цій же транзакції.
          steps.push(...(await settleIfFullyPaidInTx(tx, orgId, act.workOrder.id, userId)));
        }
        workOrderId = act.workOrder?.id ?? null;
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    ); // Explicit 5s timeout: SELECT + 2 UPDATEs — well below Prisma default 30s.

    // Аудит переходу — ПІСЛЯ коміту (у транзакції не можна: вона ще могла відкотитись).
    // Той самий канал, що й у WorkOrdersService.transition(); хендлер сам гейтить userId.
    if (workOrderId) {
      for (const step of steps) {
        this.events.emit(
          WORK_ORDER_EVENTS.TRANSITIONED,
          new WorkOrderTransitionedEvent(orgId, workOrderId, step.from, step.to, userId),
        );
      }
    }

    // Рахунок створюється й для вже оплаченого наряду (BR-INV-020): чернетка зі сплаченим = сума.
    // BR-INV-029: рахунок замовнику — на його частку, якщо частину суми вже виставлено іншим
    // платникам; уся сума в них — «нічого виставляти» замовнику, це не збій.
    if (workOrderId) {
      try {
        await this.invoices.createFromWorkOrder(orgId, workOrderId, userId);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        // Порівнюємо з перекладом ключа, а не з українським рядком: з локаллю en очікуване
        // «рахунок уже є» писалось у лог як збій.
        const expected = ['err.invoice.activeExists', 'err.invoice.nothingToInvoice'].map(k =>
          translateError(k, getLocale()),
        );
        if (!expected.includes(msg)) {
          this.logger.warn(`Auto-invoice failed for act ${id}: ${msg}`);
        }
      }
    }

    return this.findOne(orgId, id);
  }

  async cancel(orgId: string, id: string): Promise<void> {
    // sto-optimize: narrow `select: { status: true }` замість full row read — читання тут лише
    // для точного 404 / 400; від гонки воно НЕ захищає (див. CAS нижче).
    const act = await this.prisma.completionAct.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { status: true },
    });
    if (!act)
      throw new NotFoundException(translateError('err.completionAct.notFound', getLocale()));
    if (act.status === CompletionActStatus.SIGNED) {
      throw new BadRequestException(
        translateError('err.completionAct.signedNotCancelable', getLocale()),
      );
    }
    // CAS, а не update за id (Bug #793): читання вище — plain SELECT, тож sign(), що закомітився
    // між ним і записом, мовчки перезаписувався: акт CANCELLED при наряді INVOICED і вже
    // виставленому рахунку (відтворено на живій БД). Предикат `status ≠ SIGNED` у where
    // перевіряється під row-lock: якщо sign() встиг першим — рядків 0, скасування відхилено.
    const cas = await this.prisma.completionAct.updateMany({
      where: { id, orgId, deletedAt: null, status: { not: CompletionActStatus.SIGNED } },
      data: { status: CompletionActStatus.CANCELLED },
    });
    if (cas.count === 0) {
      throw new BadRequestException(
        translateError('err.completionAct.signedNotCancelable', getLocale()),
      );
    }
  }

  async generatePdf(orgId: string, id: string): Promise<Buffer> {
    // sto-optimize: ОДИН act read замість findOne + окремий workOrder query.
    // findOne повертав workOrder.counterparty (firstName/lastName/companyName) і
    // workOrder.vehicle — але БЕЗ phone/actualAddress (потрібних для PDF party block).
    // Раніше: act findOne + повторний workOrder findFirst для phone/address = 2 RTT
    // окремими запитами, тоді як можна було розширити include у findOne. Тепер
    // org + act-with-full-cp/vehicle йдуть паралельно у Promise.all (act read
    // одночасно завантажує phone/address — без додаткового RTT).
    const [org, act] = await Promise.all([
      this.orgPrintInfo.get(orgId),
      this.prisma.completionAct.findFirst({
        where: { id, orgId, deletedAt: null },
        include: {
          workOrder: {
            select: {
              number: true,
              totalNet: true,
              totalAmount: true,
              // Валюта наряду — біля сум друкованого акта (Bug #865).
              currency: { select: { code: true } },
              counterparty: {
                select: {
                  firstName: true,
                  lastName: true,
                  companyName: true,
                  phone: true,
                  actualAddress: true,
                },
              },
              vehicle: { select: { make: true, model: true, licensePlate: true } },
              lines: {
                where: { deletedAt: null },
                orderBy: { createdAt: 'asc' },
                take: 500,
                select: {
                  normoHours: true,
                  actualHours: true,
                  price: true,
                  amount: true,
                  workId: true,
                  work: { select: { name: true } },
                },
              },
              parts: {
                where: { deletedAt: null },
                orderBy: { createdAt: 'asc' },
                take: 500,
                select: {
                  quantity: true,
                  price: true,
                  amount: true,
                  goodId: true,
                  good: { select: { name: true, unit: true } },
                },
              },
            },
          },
        },
      }),
    ]);
    if (!act)
      throw new NotFoundException(translateError('err.completionAct.notFound', getLocale()));

    const cp = act.workOrder?.counterparty;
    const cpName = formatPersonName(cp?.lastName, cp?.firstName, cp?.companyName) || 'Клієнт';
    const vehicleLabel = formatVehicleLabel(act.workOrder?.vehicle);

    const builtLines = this.buildLines(act.workOrder);
    // BR-WO-007: сума акта = сума наряду до сплати (вона ж борг клієнта), а не сума рядків:
    // у режимі «ПДВ зверху» рядки без ПДВ, і акт на суму рядків розходився б із боргом і рахунком.
    // Без ПДВ — так само сума наряду (Bug #807): наряд округлює суму рядків РАЗ, а рядки акта —
    // кожен окремо, тож сума рядків може відстати на копійку (3 × 33,33 + 0,07 = 100,06 проти
    // 100,07 у боргу). Сума рядків лишається тільки для акта без наряду.
    const linesTotal = sumMoney(builtLines.map(l => l.amount));
    const woNet = act.workOrder ? money(Number(act.workOrder.totalNet)) : linesTotal;
    const woTotal = act.workOrder ? money(Number(act.workOrder.totalAmount)) : linesTotal;
    const vatTotal = money(woTotal - woNet);
    const total = woTotal;

    return this.pdf.generateCompletionActPdf({
      org: org.name ? org : { ...org, name: 'СТО' },
      counterparty: { name: cpName, phone: cp?.phone, address: cp?.actualAddress },
      vehicleLabel,
      number: act.number,
      date: act.createdAt,
      signedAt: act.signedAt,
      signedBy: act.signedBy,
      lines: builtLines.map(l => ({
        description: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        amount: l.amount,
      })),
      total,
      ...(vatTotal > 0 ? { totalNet: woNet, vatTotal } : {}),
      notes: act.notes,
      currencyCode: act.workOrder?.currency?.code,
    });
  }

  private buildLines(
    wo:
      | {
          lines: Array<{
            normoHours: number;
            actualHours: number | null;
            price: import('@prisma/client').Prisma.Decimal;
            amount: import('@prisma/client').Prisma.Decimal;
            workId: string;
            work: { name: string } | null;
          }>;
          parts: Array<{
            quantity: number;
            price: import('@prisma/client').Prisma.Decimal;
            amount: import('@prisma/client').Prisma.Decimal;
            goodId: string;
            good: { name: string; unit: string } | null;
          }>;
        }
      | null
      | undefined,
  ): CompletionActLineDto[] {
    if (!wo) return [];
    const lines: CompletionActLineDto[] = [];
    for (const l of wo.lines) {
      // Акт виконаних робіт — це юридичний документ що ФАКТИЧНО зроблено.
      // quantity і amount мають відображати actualHours (якщо записано), не normoHours.
      // Симетрично з WorkOrder.totalActualLabor у recalcTotals та з WO PDF.
      // l.amount у БД = normoHours × price — не використовуємо, рахуємо з displayed quantity.
      const quantity = l.actualHours ?? l.normoHours;
      const unitPrice = Number(l.price);
      lines.push({
        description: l.work?.name ?? 'Робота',
        quantity,
        unitPrice,
        // money(): юридичний PDF-документ — рядок і сумарний total НЕ мають нести
        // float-дрейф (quantity×price = 60.0599…). Дзеркалить invoices/WO recalc-стандарт.
        amount: lineAmount(quantity, unitPrice),
        workId: l.workId,
      });
    }
    for (const p of wo.parts) {
      lines.push({
        description: p.good?.name ?? 'Запчастина',
        quantity: p.quantity,
        unitPrice: Number(p.price),
        amount: Number(p.amount),
        goodId: p.goodId,
      });
    }
    return lines;
  }

  private toDto(
    act: {
      id: string;
      orgId: string;
      workOrderId: string;
      number: string;
      status: CompletionActStatus;
      signedAt: Date | null;
      signedBy: string | null;
      clientPhone: string | null;
      notes: string | null;
      createdAt: Date;
      updatedAt: Date;
      workOrder: {
        number: string;
        counterparty: {
          firstName: string | null;
          lastName: string | null;
          companyName: string | null;
        } | null;
        vehicle: { make: string; model: string; licensePlate: string | null } | null;
      } | null;
    },
    lines?: CompletionActLineDto[],
  ): CompletionActResponseDto {
    const cp = act.workOrder?.counterparty;
    const counterpartyName =
      formatPersonName(cp?.lastName, cp?.firstName, cp?.companyName) || undefined;
    const vehicleLabel = formatVehicleLabel(act.workOrder?.vehicle) || undefined;
    return {
      id: act.id,
      orgId: act.orgId,
      workOrderId: act.workOrderId,
      number: act.number,
      status: act.status,
      signedAt: act.signedAt instanceof Date ? act.signedAt.toISOString() : act.signedAt,
      signedBy: act.signedBy,
      clientPhone: act.clientPhone,
      notes: act.notes,
      workOrderNumber: act.workOrder?.number,
      counterpartyName,
      vehicleLabel,
      ...(lines !== undefined ? { lines } : {}),
      createdAt: act.createdAt instanceof Date ? act.createdAt.toISOString() : act.createdAt,
      updatedAt: act.updatedAt instanceof Date ? act.updatedAt.toISOString() : act.updatedAt,
    };
  }
}

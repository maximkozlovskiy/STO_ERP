import { Injectable, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { moneyFromDecimal } from '../../common/utils/money';
import { err } from '../../common/utils/err';
import { PrismaService } from '../../prisma/prisma.service';
import { InventoryService } from '../inventory/inventory.service';
import { SettlementsService } from '../settlements/settlements.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { postWorkOrderFxInTx } from './work-order-fx';
import { ISSUED_INVOICE_STATUSES } from './work-order-payer-shares';
import { returnDebtToCustomerInTx } from '../invoices/third-party-invoice-debt';
import { PurchaseListLinkService } from '../purchase-lists/purchase-list-link.service';
import {
  fetchPartCoefficients,
  freeQty,
  netReservedByWorkOrder,
  QTY_EPSILON,
  requiredForWorkOrder,
  splitStockKey,
  stockKey,
  stockLevels,
} from './work-order-stock-requirements';

/**
 * Bug #780: списує з нетто-резерву наряду не більше ніж `want`, повертає СКІЛЬКИ реально взято
 * і зменшує залишок у мапі. Мутація мапи критична: кілька рядків наряду можуть вказувати на той
 * самий (good,warehouse), і без декременту другий рядок звільнив би той самий резерв удруге.
 *
 * Використовується у writeOffPartsAndCharge: на 0 RELEASE пропускається, а WRITEOFF лишається.
 */
function takeFromReserve(
  reserveByStock: Map<string, number>,
  goodId: string,
  warehouseId: string,
  want: number,
): number {
  const key = stockKey(goodId, warehouseId);
  const held = reserveByStock.get(key) ?? 0;
  // Math.max(0, …): нетто може бути від'ємним на зіпсованих історичних даних (RELEASE без
  // парного RESERVATION) — тоді беремо 0, а не від'ємну «кількість».
  const taken = Math.min(want, Math.max(0, held));
  if (taken > 0) reserveByStock.set(key, held - taken);
  return taken;
}

/**
 * A3 (розбиття God-об'єктів): transaction-critical stock+settlement side-effects FSM-переходів наряду —
 * окремий bounded context (склад+баланс), винесений з WorkOrdersService.transition. Резерв/списання/
 * повернення запчастин (через InventoryService.createMovement) + борг/сторно (через
 * SettlementsService.createTransaction). Усі методи приймають `tx` і викликаються ВСЕРЕДИНІ
 * transition-$transaction — ефекти атомарні зі зміною статусу.
 *
 * ⚠️ Уся логіка перенесена ДОСЛІВНО з WorkOrdersService (behavior-identical), окрім однієї виправленої
 * латентної помилки: fetchPartCoefficients тепер фільтрує GoodUoM за orgId (tenant-isolation).
 * Потреба й net-резерв наряду — у work-order-stock-requirements.ts (спільні зі списками купівлі).
 */
/** Наряд, з якого списують запчастини й нараховують борг (і реверс цього при скасуванні). */
type ChargedWorkOrder = { id: string; counterpartyId: string; totalAmount: Prisma.Decimal | null };

@Injectable()
export class WorkOrderStockEffectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
    private readonly settlements: SettlementsService,
    // BR-PAY-022: курсова різниця наряду, сплаченого повністю авансом, — при нарахуванні боргу.
    private readonly exchangeRates: ExchangeRatesService,
    // BR-PL-013: позиції списків купівлі наряду реагують на його скасування, видалення, завершення
    // й зміну товарів — у транзакції наряду.
    private readonly purchaseLists: PurchaseListLinkService,
  ) {}

  /**
   * BR-PAY-022: курсова різниця наряду в іноземній валюті, якщо він уже сплачений повністю (аванс)
   * і борг щойно нараховано. Викликати в транзакції переходу ПІСЛЯ `writeOffPartsAndCharge`.
   */
  async postFxIfSettled(
    orgId: string,
    workOrderId: string,
    userId: string | undefined,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await postWorkOrderFxInTx(
      tx,
      { settlements: this.settlements, exchangeRates: this.exchangeRates },
      orgId,
      workOrderId,
      userId,
    );
  }

  /**
   * BR-WO-021: «В роботу» дорезервовує лише бракуюче — `потрібно − net-резерв наряду` по (товар,
   * склад), не більше `available`. Нестача не блокує перехід (рішення власника 2026-10-17): решту
   * дорезервує приймання від постачальника (BR-PL-011). Ідемпотентний: повторний вхід у «В роботі»
   * (з «Призупинено») подвійного резерву не дає — net уже покриває потребу.
   */
  async reserveParts(
    orgId: string,
    workOrderId: string,
    userId?: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    // Потреба в базових одиницях: qty × коефіцієнт одиниці рядка («1 пакет = 12 шт» → 12).
    const required = await requiredForWorkOrder(db, orgId, workOrderId);
    const net = await netReservedByWorkOrder(db, orgId, workOrderId);

    // Ключі в стабільному порядку — рядки складу блокуються (upsert у createMovement) в одному
    // порядку в усіх переходах, а не в порядку рядків наряду.
    const missing = new Map<string, number>();
    for (const key of Array.from(required.keys()).sort()) {
      const want = (required.get(key) ?? 0) - Math.max(0, net.get(key) ?? 0);
      if (want > QTY_EPSILON) missing.set(key, want);
    }
    // Вільний залишок — одним запитом на всі пари: кожна пара резервується один раз, тож рух
    // однієї не змінює прочитаного для іншої.
    const stock = await stockLevels(db, orgId, missing.keys());
    for (const [key, want] of missing) {
      const take = Math.min(want, freeQty(stock.get(key)));
      if (take <= QTY_EPSILON) continue;
      const [goodId, warehouseId] = splitStockKey(key);
      await this.inventory.createMovement(
        orgId,
        {
          goodId,
          warehouseId,
          type: 'RESERVATION',
          quantity: take,
          documentType: 'WorkOrder',
          documentId: workOrderId,
          createdBy: userId,
        },
        db,
      );
    }
  }

  /**
   * BR-WO-021: знімає ВЕСЬ net-резерв наряду за картою його рухів (BR-INVT-018), а не за рядками
   * товарів — резерв міг лишитись за рядком, якого вже немає, і бути зроблений у будь-якому
   * активному статусі (приймання від постачальника, BR-PL-011). Скасування з будь-якого статусу,
   * крім COMPLETED (там резерв знято списанням), і видалення наряду.
   */
  async releaseAllNetReservations(
    orgId: string,
    workOrderId: string,
    userId?: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const net = await netReservedByWorkOrder(db, orgId, workOrderId);
    await this.releaseExcess(orgId, workOrderId, net, new Map(), userId, db);
    // BR-PL-013: наряд скасовано чи видалено — його незамовлені позиції списків скасовуються,
    // а `reservedQty` позицій обнуляється слідом за знятим резервом.
    await this.purchaseLists.onWorkOrderClosed(db, orgId, workOrderId, { reserveReleased: true });
  }

  /**
   * BR-WO-021: після зміни товарів наряду (кількість, одиниця, видалення рядка, імпорт XLSX) знімає
   * надлишок net-резерву над потребою по кожній парі (товар, склад). Викликати в транзакції правки,
   * ПІСЛЯ запису рядків.
   */
  async reconcileAfterPartsChange(
    orgId: string,
    workOrderId: string,
    userId?: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const required = await requiredForWorkOrder(db, orgId, workOrderId);
    const net = await netReservedByWorkOrder(db, orgId, workOrderId);
    await this.releaseExcess(orgId, workOrderId, net, required, userId, db);
    // BR-PL-013: надлишок покриття знімається з OPEN-позицій наряду (після зняття резерву).
    // Потреба — та сама, що вище (рядки в цій транзакції не змінювались): хук її не перечитує.
    await this.purchaseLists.onWorkOrderPartsChanged(db, orgId, workOrderId, required);
  }

  /**
   * RESERVATION_RELEASE на `net − keep` по кожній парі, де net-резерв наряду перевищує те, що треба
   * лишити. Не більше `StockItem.reserved`: на зіпсованих історичних даних net наряду може бути
   * більшим за агрегат складу, і безумовне зняття впало б «cannotReleaseMoreThanReserved».
   */
  private async releaseExcess(
    orgId: string,
    workOrderId: string,
    net: Map<string, number>,
    keep: Map<string, number>,
    userId: string | undefined,
    db: Prisma.TransactionClient,
  ): Promise<void> {
    const excessByKey = new Map<string, number>();
    for (const key of Array.from(net.keys()).sort()) {
      const excess = (net.get(key) ?? 0) - (keep.get(key) ?? 0);
      if (excess > QTY_EPSILON) excessByKey.set(key, excess);
    }
    // Агрегат резерву — одним запитом на всі пари (кожна знімається один раз).
    const stock = await stockLevels(db, orgId, excessByKey.keys());
    for (const [key, excess] of excessByKey) {
      const release = Math.min(excess, stock.get(key)?.reserved ?? 0);
      if (release <= QTY_EPSILON) continue;
      const [goodId, warehouseId] = splitStockKey(key);
      await this.inventory.createMovement(
        orgId,
        {
          goodId,
          warehouseId,
          type: 'RESERVATION_RELEASE',
          quantity: -release,
          documentType: 'WorkOrder',
          documentId: workOrderId,
          createdBy: userId,
        },
        db,
      );
    }
  }

  /** Запчастини наряду (невидалені) і коефіцієнти їхніх одиниць до базової — спільний початок
   *  списання (`writeOffPartsAndCharge`) і реверсу (`returnPartsAndCredit`). */
  private async loadParts(db: Prisma.TransactionClient, orgId: string, workOrderId: string) {
    const parts = await db.workOrderPart.findMany({
      where: { workOrderId, orgId, deletedAt: null },
      take: 1000,
    });
    return { parts, coeffMap: await fetchPartCoefficients(db, orgId, parts) };
  }

  async writeOffPartsAndCharge(
    orgId: string,
    wo: ChargedWorkOrder,
    userId?: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const { parts, coeffMap } = await this.loadParts(db, orgId, wo.id);

    // Bug #780: резерв наряду може бути меншим за потребу (нестача на «В роботу», BR-WO-021) або
    // його може не бути зовсім. Безумовний RESERVATION_RELEASE(-baseQty) тоді: (а) reserved===0 →
    // "cannotReleaseMoreThanReserved" → наряд неможливо завершити; (б) резерв тримає ІНШИЙ наряд →
    // звільнили б ЧУЖИЙ резерв. reserved — агрегат на StockItem, не per-document, тож скільки саме
    // тримає ЦЕЙ наряд рахуємо з його RESERVATION-рухів.
    const reserveByStock = await netReservedByWorkOrder(db, orgId, wo.id);

    for (const part of parts) {
      const coeff = coeffMap[part.id] ?? 1;
      const baseQty = part.quantity * coeff;
      // Logic-bug fix: release the reservation BEFORE writeoff. InventoryService.createMovement
      // gates WRITEOFF on `available = quantity - reserved >= |qty|`. Якщо весь фізичний
      // залишок зарезервовано саме цим нарядом (квантитет = резерв = baseQty), available=0
      // і WRITEOFF падає з "Недостатньо товару на складі" попри те, що фізичні запчастини
      // на складі присутні. Послідовність RELEASE → WRITEOFF: спочатку звільняємо резерв
      // (reserved -= baseQty), потім списуємо (тепер available = quantity > 0).
      //
      // Bug #780: звільняємо РІВНО стільки, скільки цей наряд реально тримає у резерві для
      // (good,warehouse) — min(baseQty, залишок резерву наряду). 0 → RESERVATION_RELEASE
      // пропускаємо (резерву не було), але WRITEOFF нижче ВСЕ ОДНО робимо: available не включає
      // фантомного резерву цього наряду.
      const releaseQty = takeFromReserve(reserveByStock, part.goodId, part.warehouseId, baseQty);
      if (releaseQty > 0) {
        await this.inventory.createMovement(
          orgId,
          {
            goodId: part.goodId,
            warehouseId: part.warehouseId,
            type: 'RESERVATION_RELEASE',
            quantity: -releaseQty,
            documentType: 'WorkOrder',
            documentId: wo.id,
            createdBy: userId,
          },
          db,
        );
      }
      // WRITEOFF списує партії (FIFO/costMethod з налаштувань) і повертає реальну
      // собівартість (COGS). НЕ передаємо price=part.price (то ЦІНА ПРОДАЖУ) — собівартість
      // визначається партіями. Фіксуємо batchCostPrice/batchId у part для звіту рентабельності.
      const writeoff = await this.inventory.createMovement(
        orgId,
        {
          goodId: part.goodId,
          warehouseId: part.warehouseId,
          type: 'WRITEOFF',
          quantity: -baseQty,
          documentType: 'WorkOrder',
          documentId: wo.id,
          documentLineId: part.id,
          createdBy: userId,
        },
        db,
      );
      if (writeoff.weightedCostPrice != null) {
        // batchId лише коли списано рівно з однієї реальної партії. AVG_COST-агрегат
        // повертає batchId=null, span — length>1 → обидва дають null (нема single-batch
        // трасування). Нижче NULL коректно лягає у nullable uuid WorkOrderPart.batchId.
        const singleBatchId = writeoff.consumed.length === 1 ? writeoff.consumed[0].batchId : null;
        await db.workOrderPart.update({
          where: { id: part.id, orgId },
          data: {
            batchCostPrice: writeoff.weightedCostPrice,
            batchId: singleBatchId,
          },
        });
      }
    }
    // BR-WO-021: залишок net-резерву після списання рядків (резерв за рядком, якого вже немає, чи
    // за одиницею, що змінилась) знімається — інакше «завис» би на складі назавжди.
    await this.releaseExcess(orgId, wo.id, reserveByStock, new Map(), userId, db);
    // BR-PL-013: наряд завершено — незамовлені позиції списків купівлі вже не потрібні.
    await this.purchaseLists.onWorkOrderClosed(db, orgId, wo.id);
    // WO-H1: сума боргу — з IN-TX re-read totalAmount (не зі stale pre-tx знімка wo). Concurrent
    // addLine/updatePart міг змінити суму через recalcTotals між pre-tx read і цією транзакцією.
    const freshWo = await db.workOrder.findFirst({
      where: { id: wo.id, orgId },
      // Мультивалюта (Фаза 3): валюта + дата документа для base-конвертації CHARGE.
      select: { totalAmount: true, currencyId: true, documentDate: true },
    });
    const chargeAmount = moneyFromDecimal(freshWo?.totalAmount ?? wo.totalAmount);
    if (chargeAmount <= 0)
      throw new BadRequestException(err('err.workOrder.totalZeroCannotComplete'));
    await this.settlements.createTransaction(
      orgId,
      {
        counterpartyId: wo.counterpartyId,
        type: 'CHARGE',
        amount: chargeAmount,
        // Борг у base по курсу на дату документа (наряд ведеться у валюті). Без currencyId → base.
        currencyId: freshWo?.currencyId ?? undefined,
        date: freshWo?.documentDate ?? undefined,
        fallbackToLatest: true,
        documentType: 'WorkOrder',
        documentId: wo.id,
        createdBy: userId,
      },
      db,
    );
  }

  /**
   * BR-WO-043: скасування наряду спершу повертає замовнику борг, перенесений на інших платників, —
   * для кожного виставленого рахунку іншому платнику: платнику `CREDIT_NOTE`, замовнику
   * `CREDIT_NOTE_CANCEL` (BR-SETL-017). Викликати в транзакції скасування після CAS наряду й до
   * скасування його рахунків і `returnPartsAndCredit`. Оплат платників тут немає: CAS скасування
   * вимагає нульового сплаченого наряду (BR-WO-014), а оплати платників у нього входять.
   */
  async returnThirdPartyInvoiceDebt(
    orgId: string,
    wo: { id: string; counterpartyId: string },
    userId: string | undefined,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const issued = await tx.invoice.findMany({
      where: {
        orgId,
        workOrderId: wo.id,
        deletedAt: null,
        counterpartyId: { not: wo.counterpartyId },
        status: { in: [...ISSUED_INVOICE_STATUSES] },
      },
      select: { id: true, counterpartyId: true, currencyId: true },
      orderBy: { id: 'asc' },
      take: 100,
    });
    for (const inv of issued) {
      await returnDebtToCustomerInTx(tx, this.settlements, orgId, {
        invoiceId: inv.id,
        payerId: inv.counterpartyId,
        customerId: wo.counterpartyId,
        currencyId: inv.currencyId,
        userId,
      });
    }
  }

  /**
   * C2 — реверс writeOffPartsAndCharge при COMPLETED→CANCELLED. Дзеркалить його per-part:
   * замість WRITEOFF(−q) робимо RETURN(+q) (InventoryService інкрементує StockItem + повертає
   * у ті самі партії через returnToBatch), замість CHARGE — один CREDIT_NOTE на суму боргу
   * → баланс документа нетиться до нуля. Резерв НЕ відновлюємо (на COMPLETED його вже знято).
   * Викликається лише з CANCELLED-гілки transition() під wo.status==='COMPLETED' → single-shot
   * (in-tx status re-read + термінальний CANCELLED, як double-CHARGE guard).
   */
  async returnPartsAndCredit(
    orgId: string,
    wo: ChargedWorkOrder,
    userId?: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const { parts, coeffMap } = await this.loadParts(db, orgId, wo.id);
    // BR-WO-039: повертаємо стільки, скільки рядок РЕАЛЬНО списав (його BatchConsumption), а не
    // перерахунок за поточним коефіцієнтом одиниці — коефіцієнт товару можна змінити між «Виконано»
    // і «Скасувати» (12 замість 10 → +4 одиниці без партій, Σ-інваріант зламано; 1 замість 10 → 18
    // одиниць не повернулись). Записів рядка немає (списання до появи documentLineId) — як раніше.
    const writtenOff = await db.batchConsumption.groupBy({
      by: ['documentLineId'],
      where: {
        orgId,
        documentType: 'WorkOrder',
        documentId: wo.id,
        documentLineId: { in: parts.map(p => p.id) },
        quantity: { lt: 0 },
      },
      _sum: { quantity: true },
    });
    const writtenOffByLine = new Map(
      writtenOff.map(w => [w.documentLineId, -(w._sum.quantity ?? 0)] as const),
    );

    for (const part of parts) {
      const coeff = coeffMap[part.id] ?? 1;
      const written = writtenOffByLine.get(part.id) ?? 0;
      const baseQty = written > 0 ? written : part.quantity * coeff;
      // RETURN дзеркалить WRITEOFF: та сама кількість, той самий (documentType, documentId,
      // documentLineId). InventoryService інкрементує StockItem і повертає в партії те, що списав
      // САМЕ цей рядок, не більше baseQty (BR-INVT-014). batchCostPrice/batchId у WorkOrderPart НЕ
      // чистимо — історичний COGS-запис.
      await this.inventory.createMovement(
        orgId,
        {
          goodId: part.goodId,
          warehouseId: part.warehouseId,
          type: 'RETURN',
          quantity: baseQty,
          documentType: 'WorkOrder',
          documentId: wo.id,
          documentLineId: part.id,
          createdBy: userId,
        },
        db,
      );
    }

    // Сторно — дзеркало CHARGE цього наряду (один на документ, BR-SETL-015): та сама сума, валюта й
    // конвертація. Курс заново не шукається: курс, внесений чи виправлений після нарахування (CHARGE
    // брав «останній», бо на дату документа курсу ще не було), лишав би залишок у базовій валюті
    // (TECH-DEBT §17.1). Дублікати CHARGE, записані до індексу (Bug #943), розбирає оператор
    // компенсуючими записами — тому сторнується перше (справжнє) нарахування, а не сума всіх.
    const charge = await db.settlementTransaction.findFirst({
      where: { orgId, type: 'CHARGE', documentType: 'WorkOrder', documentId: wo.id },
      orderBy: { createdAt: 'asc' },
      select: { amount: true, currencyId: true, rateUsed: true, amountBase: true },
    });
    // Нарахування без конвертації (createTransaction пише обидва поля, старі рядки заповнила міграція
    // 20260914140000) — старим шляхом, а не 400 «сума має бути додатною» на скасуванні.
    const mirror =
      charge && charge.amountBase != null && charge.rateUsed != null
        ? {
            amount: moneyFromDecimal(charge.amount),
            currencyId: charge.currencyId,
            conversion: {
              rateUsed: Number(charge.rateUsed),
              amountBase: Number(charge.amountBase),
            },
          }
        : null;
    // Без CHARGE (старі дані): сума з IN-TX re-read totalAmount за курсом на дату документа, як CHARGE.
    const freshWo = mirror
      ? null
      : await db.workOrder.findFirst({
          where: { id: wo.id, orgId },
          select: { totalAmount: true, currencyId: true, documentDate: true },
        });
    const creditAmount = mirror
      ? mirror.amount
      : moneyFromDecimal(freshWo?.totalAmount ?? wo.totalAmount);
    if (creditAmount > 0) {
      await this.settlements.createTransaction(
        orgId,
        {
          counterpartyId: wo.counterpartyId,
          type: 'CREDIT_NOTE',
          amount: creditAmount,
          ...(mirror
            ? { currencyId: mirror.currencyId ?? undefined, conversion: mirror.conversion }
            : {
                currencyId: freshWo?.currencyId ?? undefined,
                date: freshWo?.documentDate ?? undefined,
                fallbackToLatest: true,
              }),
          documentType: 'WorkOrder',
          documentId: wo.id,
          createdBy: userId,
        },
        db,
      );
    }
  }
}

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { TRANSACTION_TIMEOUT_MS, translateError } from '@sto/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { CacheService } from '../../redis/cache.service';
import { getLocale } from '../../common/tenant/tenant-context';
import { formatMoneyForMessage } from '../../common/utils/money';
import { CashService } from '../cash/cash.service';
import {
  CashRegisterResponseDto,
  CreateCashRegisterDto,
  UpdateCashRegisterDto,
} from './cash-registers.dto';

// Кеш НЕ включає balance (він змінюється кожною операцією) — кешується лише статична частина каси;
// balance рахується свіжим після читання (getBalance по cash_operations).
const TTL = 300;
const cacheKey = (orgId: string, branchId?: string) =>
  branchId ? `ref:cash-registers:${orgId}:${branchId}` : `ref:cash-registers:${orgId}`;

@Injectable()
export class CashRegistersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
    private readonly cash: CashService,
  ) {}

  async findAll(
    orgId: string,
    branchId?: string,
  ): Promise<{ items: CashRegisterResponseDto[]; total: number }> {
    const key = cacheKey(orgId, branchId);
    let payload = await this.cache.get<{ items: CashRegisterResponseDto[]; total: number }>(key);
    if (!payload) {
      const where: Record<string, unknown> = { orgId, deletedAt: null };
      if (branchId) where['branchId'] = branchId;
      const [items, total] = await Promise.all([
        this.prisma.cashRegister.findMany({
          where,
          include: {
            currency: { select: { code: true, symbol: true } },
            branch: { select: { name: true } },
          },
          orderBy: { name: 'asc' },
          take: 200,
        }),
        this.prisma.cashRegister.count({ where }),
      ]);
      payload = { items: items.map(i => this.toDto(i)), total };
      await this.cache.set(key, payload, TTL);
    }
    // Balance завжди свіжий (поза кешем), але ПАКЕТНО: раніше map(async → getBalance) давав
    // 3×N запитів (N реєстрів × [findFirst + 2 aggregate]) і обходив кеш на КОЖНОМУ запиті.
    // Тепер один groupBy рахує всі баланси (initialBalance уже є у кешованому DTO).
    const initials = new Map(payload.items.map(i => [i.id, i.initialBalance] as const));
    const balances = await this.cash.getBalances(orgId, initials);
    const withBalance = payload.items.map(i => ({
      ...i,
      balance: balances.get(i.id) ?? i.initialBalance,
    }));
    return { items: withBalance, total: payload.total };
  }

  async findOne(orgId: string, id: string): Promise<CashRegisterResponseDto> {
    const item = await this.prisma.cashRegister.findFirst({
      where: { id, orgId, deletedAt: null },
      include: {
        currency: { select: { code: true, symbol: true } },
        branch: { select: { name: true } },
      },
    });
    if (!item)
      throw new NotFoundException(translateError('err.cashRegister.notFound', getLocale()));
    const dto = this.toDto(item);
    dto.balance = await this.cash.getBalance(orgId, id);
    return dto;
  }

  async create(orgId: string, dto: CreateCashRegisterDto): Promise<CashRegisterResponseDto> {
    // sto-optimize: narrow FK guards — only existence is checked, full rows are not used.
    const [currency, branch] = await Promise.all([
      this.prisma.currency.findFirst({
        where: { id: dto.currencyId, orgId, deletedAt: null },
        select: { id: true },
      }),
      this.prisma.garageBranch.findFirst({
        where: { id: dto.branchId, orgId, deletedAt: null },
        select: { id: true },
      }),
    ]);
    if (!currency)
      throw new NotFoundException(translateError('err.currency.notFound', getLocale()));
    if (!branch) throw new NotFoundException(translateError('err.branch.notFound', getLocale()));

    const isFiscal = dto.isFiscal ?? false;
    await this.assertFiscalProvider(orgId, dto.branchId, isFiscal, dto.fiscalProvider);

    const item = await this.prisma.cashRegister.create({
      data: {
        orgId,
        name: dto.name,
        currencyId: dto.currencyId,
        branchId: dto.branchId,
        isFiscal,
        fiscalProvider: dto.fiscalProvider ?? null,
        providerCashRegisterId: dto.providerCashRegisterId ?? null,
        initialBalance: dto.initialBalance ?? 0,
      },
      include: {
        currency: { select: { code: true, symbol: true } },
        branch: { select: { name: true } },
      },
    });
    await this.cache.del(cacheKey(orgId));
    await this.cache.del(cacheKey(orgId, dto.branchId));
    return this.toDto(item);
  }

  async update(
    orgId: string,
    id: string,
    dto: UpdateCashRegisterDto,
  ): Promise<CashRegisterResponseDto> {
    // Tier merger: existing tenant guard + optional FK validation у єдиний Promise.all
    // (sto-optimize pattern 2026-05-31). existing.branchId потрібен для cache invalidation,
    // тому select narrow projection. 3 RTT → 1 RTT.
    const [existing, currency, branch] = await Promise.all([
      this.prisma.cashRegister.findFirst({
        where: { id, orgId, deletedAt: null },
        select: { branchId: true, isFiscal: true, fiscalProvider: true },
      }),
      dto.currencyId
        ? this.prisma.currency.findFirst({
            where: { id: dto.currencyId, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(true as const),
      dto.branchId
        ? this.prisma.garageBranch.findFirst({
            where: { id: dto.branchId, orgId, deletedAt: null },
            select: { id: true },
          })
        : Promise.resolve(true as const),
    ]);
    if (!existing)
      throw new NotFoundException(translateError('err.cashRegister.notFound', getLocale()));
    if (dto.currencyId && !currency)
      throw new NotFoundException(translateError('err.currency.notFound', getLocale()));
    if (dto.branchId && !branch)
      throw new NotFoundException(translateError('err.branch.notFound', getLocale()));

    // Ефективні значення після мерджу (dto перекриває наявне) — валідуємо привʼязку до ПРРО.
    const effectiveBranchId = dto.branchId ?? existing.branchId;
    const effectiveIsFiscal = dto.isFiscal ?? existing.isFiscal;
    const effectiveProvider =
      dto.fiscalProvider !== undefined ? dto.fiscalProvider : existing.fiscalProvider;

    // Bug #732: зняли «Фіскальна каса» (isFiscal→false) → привʼязку до ПРРО треба АВТО-очистити,
    // а не кидати 400. Раніше PATCH {isFiscal:false} на привʼязаній касі (без явного стирання
    // провайдера) валив assertFiscalProvider («лише до фіскальної каси») — коректний перехід
    // блокувався, а БД лишалась у стані «нефіскальна+провайдер». Тепер реконсилюємо: домішуємо
    // fiscalProvider/providerCashRegisterId = null у write, guard бачить провайдера вже очищеним.
    // Зняти «фіскальна» при відкритій зміні не можна (BR-CASH-028): віджет зміни є лише у фіскальної
    // каси й питає зміну саме її (BR-CASH-027) — зміна лишилась би відкритою без Z-звіту.
    if (existing.isFiscal && !effectiveIsFiscal) await this.assertNoOpenShift(orgId, id);

    const data: Record<string, unknown> = { ...dto };
    if (!effectiveIsFiscal && (existing.fiscalProvider || dto.fiscalProvider)) {
      data.fiscalProvider = null;
      data.providerCashRegisterId = null;
    }
    await this.assertFiscalProvider(
      orgId,
      effectiveBranchId,
      effectiveIsFiscal,
      effectiveIsFiscal ? (effectiveProvider ?? undefined) : undefined,
    );

    // Defense-in-depth: updateMany with orgId guard (sto-review pattern 2026-05-30).
    const updated = await this.prisma.cashRegister.updateMany({
      where: { id, orgId, deletedAt: null },
      data,
    });
    if (updated.count === 0)
      throw new NotFoundException(translateError('err.cashRegister.notFound', getLocale()));
    const item = await this.prisma.cashRegister.findFirstOrThrow({
      where: { id, orgId },
      include: {
        currency: { select: { code: true, symbol: true } },
        branch: { select: { name: true } },
      },
    });
    await this.cache.del(cacheKey(orgId));
    await this.cache.del(cacheKey(orgId, existing.branchId));
    // Якщо змінили філію — інвалідовуємо і кеш НОВОЇ філії (інакше стара per-branch вибірка
    // показуватиме касу до TTL, а нова — не покаже до TTL).
    if (dto.branchId && dto.branchId !== existing.branchId)
      await this.cache.del(cacheKey(orgId, dto.branchId));
    return this.toDto(item);
  }

  async remove(orgId: string, id: string): Promise<void> {
    // Defense-in-depth: atomic soft-delete via updateMany (sto-review pattern 2026-05-30).
    // We still need the branchId for cache invalidation, so capture it first via findFirst —
    // but the actual mutation is the atomic guarded path.
    const existing = await this.prisma.cashRegister.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { branchId: true, currency: { select: { code: true } } },
    });
    if (!existing)
      throw new NotFoundException(translateError('err.cashRegister.notFound', getLocale()));
    // Видалена каса зникає з вкладки «Операції», а `GET /cash-shifts/current` з нею дає 404 —
    // відкриту зміну не було б чим закрити (BR-CASH-028).
    await this.assertNoOpenShift(orgId, id);
    await this.prisma.$transaction(
      async tx => {
        // BR-CASH-035: касу з грошима позначити на видалення не можна — інакше готівка зникла б
        // разом із касою (вкладка «Операції» видаленої каси не показує). Рядок каси — `FOR UPDATE`
        // ДО читання залишку: кожна касова операція тримає його `FOR SHARE`
        // (`CashService.createOperation`), тож позначка чекає операцій у дорозі й бачить їх у
        // залишку, а операція, що прийшла після, бачить касу видаленою й відмовляє. Дорадче
        // блокування черги видач тут свідомо НЕ береться: транзакція, що вже тримає рядок каси й
        // далі просить чергу видач, зустрілась би з позначкою у зворотному порядку (deadlock).
        await tx.$queryRaw`
          SELECT id FROM cash_registers
          WHERE id = ${id}::uuid AND "orgId" = ${orgId}::uuid
          FOR UPDATE
        `;
        const balance = await this.cash.getBalance(orgId, id, tx);
        if (Math.abs(balance) >= 0.005) {
          const locale = getLocale();
          throw new BadRequestException(
            translateError('err.cashRegister.hasBalance', locale, {
              balance: formatMoneyForMessage(balance, locale),
              currency: existing.currency.code,
            }),
          );
        }
        const result = await tx.cashRegister.updateMany({
          where: { id, orgId, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        if (result.count === 0)
          throw new NotFoundException(translateError('err.cashRegister.notFound', getLocale()));
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
    await this.cache.del(cacheKey(orgId));
    await this.cache.del(cacheKey(orgId, existing.branchId));
  }

  /**
   * Каса з відкритою зміною (ПРРО) — 400 «спершу закрийте зміну» (BR-CASH-028). Інакше зміна лишилась
   * би OPEN там, де її не видно: віджет показує зміну лише вибраної фіскальної каси (BR-CASH-027).
   */
  private async assertNoOpenShift(orgId: string, cashRegisterId: string): Promise<void> {
    const open = await this.prisma.cashShift.findFirst({
      where: { orgId, cashRegisterId, status: 'OPEN', deletedAt: null },
      select: { id: true },
    });
    if (open)
      throw new BadRequestException(translateError('err.cashRegister.shiftOpen', getLocale()));
  }

  /**
   * Валідує привʼязку каси до ПРРО-провайдера:
   *  - fiscalProvider можна задати лише фіскальній касі (isFiscal=true);
   *  - провайдер має бути серед налаштованих BranchProviderConfig(kind=FISCAL) тієї ж філії
   *    (креди введено — hasCredentials). Інакше касу неможливо фіскалізувати.
   */
  private async assertFiscalProvider(
    orgId: string,
    branchId: string,
    isFiscal: boolean,
    fiscalProvider: string | undefined,
  ): Promise<void> {
    if (!fiscalProvider) return; // не привʼязано — ок (fallback на per-branch провайдера)
    if (!isFiscal) {
      throw new BadRequestException(translateError('err.cashRegister.prroOnlyFiscal', getLocale()));
    }
    const cfg = await this.prisma.branchProviderConfig.findFirst({
      where: { orgId, branchId, kind: 'FISCAL', provider: fiscalProvider, deletedAt: null },
      select: { credentials: true },
    });
    // Bug #731: перевірка «є креди» має бути семантично ІДЕНТИЧною runtime-резолверу
    // (ProviderConfigService.hasCreds(parseCreds)). Сира `!cfg.credentials` пропускала рядок
    // із порожнім JSON ("{}", '{"k":""}', "null") як «налаштований», але resolveByCode повернув би
    // null на фіскалізації → чек навічно у QUEUED без жодного корисного провайдера. Парсимо JSON
    // і вимагаємо хоча б одне непорожнє значення — так само, як резолвер.
    if (!cfg || !this.hasUsableCredentials(cfg.credentials)) {
      throw new BadRequestException(
        translateError('err.cashRegister.prroNotConfigured', getLocale()),
      );
    }
  }

  /**
   * Дзеркалить ProviderConfigService.parseCreds+hasCreds (одне джерело правди семантики «є креди»):
   * credentials — JSON-рядок секретів; провайдер придатний до фіскалізації лише якщо містить
   * хоча б одне непорожнє строкове значення. Битий JSON / null / "{}" / порожні значення → false.
   */
  private hasUsableCredentials(raw: string | null): boolean {
    if (!raw) return false;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return false;
      return Object.values(parsed as Record<string, unknown>).some(
        v => typeof v === 'string' && v !== '',
      );
    } catch {
      return false;
    }
  }

  private toDto(item: {
    id: string;
    orgId: string;
    name: string;
    currencyId: string;
    branchId: string;
    isFiscal: boolean;
    fiscalProvider: string | null;
    providerCashRegisterId: string | null;
    initialBalance: unknown; // Prisma.Decimal
    createdAt: Date;
    updatedAt: Date;
    currency: { code: string; symbol: string | null };
    branch: { name: string };
  }): CashRegisterResponseDto {
    return {
      id: item.id,
      orgId: item.orgId,
      name: item.name,
      currencyId: item.currencyId,
      currencyCode: item.currency.code,
      currencySymbol: item.currency.symbol,
      branchId: item.branchId,
      branchName: item.branch.name,
      isFiscal: item.isFiscal,
      fiscalProvider: item.fiscalProvider,
      providerCashRegisterId: item.providerCashRegisterId,
      initialBalance: Number(item.initialBalance),
      balance: Number(item.initialBalance), // перекривається свіжим getBalance у findAll/findOne
      createdAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : item.createdAt,
      updatedAt: item.updatedAt instanceof Date ? item.updatedAt.toISOString() : item.updatedAt,
    };
  }
}

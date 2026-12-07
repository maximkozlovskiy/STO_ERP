import {
  IsUUID,
  IsOptional,
  IsNumber,
  Min,
  Max,
  IsString,
  IsNotEmpty,
  IsIn,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentSourceType } from '@prisma/client';
import { MONEY_AMOUNT_MAX } from '@sto/shared';
import { emptyToUndefined } from '../../common/transforms/empty-to-undefined';

// Тип проводки балансу для вхідного платежу. Дефолт PAYMENT (звичайна оплата — знак −1).
// Bank-statement рознесення передає PREPAYMENT (аванс) або REFUND (повернення). Клієнтські типи лише.
export const PAYMENT_SETTLEMENT_TYPES = ['PAYMENT', 'PREPAYMENT', 'REFUND'] as const;
export type PaymentSettlementType = (typeof PAYMENT_SETTLEMENT_TYPES)[number];

/**
 * BR-PAY-036: джерело оплати в реєстрі «Оплати клієнтів» — куди лягли гроші. Чотири взаємовиключні
 * значення; фільтр `?source=` і поле рядка `source` рахує одна функція (`paymentRegistrySource` і
 * `paymentSourceWhere` у `payment-registry.ts`).
 */
export const PAYMENT_REGISTRY_SOURCES = [
  'CASH_REGISTER',
  'BANK_ACCOUNT',
  'ONLINE',
  'NONE',
] as const;
export type PaymentRegistrySource = (typeof PAYMENT_REGISTRY_SOURCES)[number];

/** Булевий фільтр у query-рядку: лише `true` / `false`, інше — 400 (BR-PAY-025). */
const BOOLEAN_QUERY_VALUES = ['true', 'false'] as const;

export class CreatePaymentDto {
  @ApiProperty()
  @IsUUID()
  counterpartyId!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  workOrderId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  invoiceId?: string;
  // Стеля — місткість Decimal(12,2): більша сума давала 500 `numeric field overflow` (Bug #846).
  @ApiProperty() @IsNumber() @Min(0.01) @Max(MONEY_AMOUNT_MAX) amount!: number;
  @ApiProperty() @IsString() @IsNotEmpty() method!: string;
  @ApiPropertyOptional() @IsOptional() @IsString() notes?: string;
  // Рахунок-призначення (опц.): куди фізично лягли гроші. Якщо не задано — дефолт з methodConfig.
  @ApiPropertyOptional({ enum: PaymentSourceType })
  @IsOptional()
  @IsIn(Object.values(PaymentSourceType))
  sourceType?: PaymentSourceType;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  bankAccountId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  cashRegisterId?: string;
}

/**
 * Вхід `PaymentsService.create` для ВНУТРІШНІХ викликачів: тіло `POST /payments` плюс поля, які
 * людина не задає. Свідомо НЕ в `CreatePaymentDto`: глобальний ValidationPipe
 * (`forbidNonWhitelisted`) відхиляє їх у тілі запиту 400 «Поле … недозволене» (BR-PAY-027).
 *  - `onlinePaymentIntentId` — лінк на намір онлайн-оплати (QR від шлюзу, `payment-polling`).
 *    @unique у БД → idempotency-guard проти дубля Payment під час реконсиляції наміру (Bug #688).
 *    З тіла запиту знімав вимогу рахунку (BR-PAY-023), робив оплату несторнованою (BR-PAY-024) і
 *    займав унікальне посилання чужого наміру (Bug #1007).
 *  - `settlementType` — тип проводки балансу (дефолт PAYMENT); рознесення виписки передає
 *    PREPAYMENT / REFUND. З тіла запиту касир проводив «повернення» як оплату (Bug #1008).
 */
export interface CreatePaymentInput extends CreatePaymentDto {
  onlinePaymentIntentId?: string;
  settlementType?: PaymentSettlementType;
}

/**
 * Query `GET /payments`. До 2026-10-24 параметри йшли без DTO: `?method=a&method=b` (масив) ставав
 * `where.method = [...]`, і Prisma відповідала 500. Тепер кожен — рядок (масив → 400), `method` —
 * код способу оплати (`PaymentMethodConfig.code`, довільний рядок організації) до 64 символів.
 */
export class PaymentsListQueryDto {
  @ApiPropertyOptional({ description: 'Сторінка (з 1)' })
  @IsOptional()
  @IsString()
  page?: string;

  @ApiPropertyOptional({ description: 'Рядків на сторінку (сервіс обмежує)' })
  @IsOptional()
  @IsString()
  limit?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  counterpartyId?: string;

  @ApiPropertyOptional({ description: 'YYYY-MM-DD, київська доба' })
  @IsOptional()
  @IsString()
  dateFrom?: string;

  @ApiPropertyOptional({ description: 'YYYY-MM-DD, київська доба' })
  @IsOptional()
  @IsString()
  dateTo?: string;

  @ApiPropertyOptional({ description: 'Код способу оплати (PaymentMethodConfig.code)' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  method?: string;

  @ApiPropertyOptional({ description: "Статус фіскалізації або 'none'" })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  fiscalStatus?: string;

  @ApiPropertyOptional({ description: 'Клієнт, номер рахунку, номер наряду або примітка' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @ApiPropertyOptional({
    enum: PAYMENT_REGISTRY_SOURCES,
    description:
      'Джерело оплати (BR-PAY-036): каса, банківський рахунок, онлайн або без призначення',
  })
  @IsOptional()
  @IsIn(PAYMENT_REGISTRY_SOURCES)
  source?: PaymentRegistrySource;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Одна оплата за id — адреса `/payments?open=<id>` (журнал, «Пов’язані документи»)',
  })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Каса призначення' })
  @IsOptional()
  @IsUUID()
  cashRegisterId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Банківський рахунок призначення' })
  @IsOptional()
  @IsUUID()
  bankAccountId?: string;

  @ApiPropertyOptional({
    enum: BOOLEAN_QUERY_VALUES,
    description: '`true` — лише сторновані, `false` — лише чинні',
  })
  @IsOptional()
  @IsIn(BOOLEAN_QUERY_VALUES)
  reversed?: 'true' | 'false';

  @ApiPropertyOptional({
    enum: BOOLEAN_QUERY_VALUES,
    description: '`true` — оплата створена з рядка банківської виписки, `false` — ні',
  })
  @IsOptional()
  @IsIn(BOOLEAN_QUERY_VALUES)
  fromBank?: 'true' | 'false';

  @ApiPropertyOptional({
    enum: BOOLEAN_QUERY_VALUES,
    description:
      '`true` — є рядок виписки походження чи підтвердження; `false` — безготівкова на рахунок, ' +
      'не сторнована, ще без рядка виписки (BR-PAY-036, BR-BANK-050)',
  })
  @IsOptional()
  @IsIn(BOOLEAN_QUERY_VALUES)
  reconciled?: 'true' | 'false';
}

export class PaymentResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty() orgId!: string;
  @ApiProperty() counterpartyId!: string;
  @ApiPropertyOptional() counterpartyName?: string;
  @ApiPropertyOptional() workOrderId?: string | null;
  @ApiPropertyOptional() invoiceId?: string | null;
  @ApiProperty() amount!: number;
  // Мультивалюта (Фаза 2): валюта оплати + base-сума по курсу на дату. null → історичні/UAH.
  @ApiPropertyOptional() currencyId?: string | null;
  @ApiPropertyOptional() currencyCode?: string | null;
  @ApiPropertyOptional() amountBase?: number | null;
  @ApiPropertyOptional() rateUsed?: number | null;
  @ApiProperty() method!: string;
  @ApiPropertyOptional() notes?: string | null;
  @ApiPropertyOptional() fiscalReceiptId?: string | null;
  @ApiPropertyOptional() fiscalStatus?: string | null;
  @ApiPropertyOptional() fiscalError?: string | null;
  @ApiPropertyOptional() sourceType?: string | null;
  @ApiPropertyOptional() bankAccountId?: string | null;
  @ApiPropertyOptional() cashRegisterId?: string | null;
  @ApiPropertyOptional() sourceName?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Коли оплату сторновано — з каси чи безготівково (ISO); null — не сторновано (BR-CASH-024, BR-PAY-024)',
  })
  reversedAt?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Рядок каси-сторно; null — безготівкове сторно (BR-PAY-024) або не сторновано',
  })
  reversalCashOperationId?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Причина сторно (BR-PAY-024)' })
  reversalReason?: string | null;
  @ApiProperty() createdAt!: string;

  // ── Поля рядка реєстру «Оплати клієнтів» (BR-PAY-036) — лише у списку `GET /payments` ──
  @ApiPropertyOptional({ enum: PAYMENT_REGISTRY_SOURCES, description: 'Джерело оплати' })
  source?: PaymentRegistrySource;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Номер рахунку оплати' })
  invoiceNumber?: string | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Номер наряду оплати' })
  workOrderNumber?: string | null;
  @ApiPropertyOptional({ description: 'Онлайн-оплата від шлюзу (QR) — сторно немає' })
  isOnline?: boolean;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Шлюз онлайн-оплати' })
  gateway?: string | null;
  @ApiPropertyOptional({
    description: 'Оплата лежить у касі — сторнують лише в касі (та сама ознака, що в «Пов’язаних»)',
  })
  inCashDesk?: boolean;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Первинний рядок каси оплати (не сторно); null — рядка каси немає',
  })
  cashOperationId?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Каса первинного рядка каси — для переходу в касу',
  })
  cashOperationRegisterId?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Рядок виписки, з якого створено оплату (походження, і після сторно — BR-PAY-037)',
  })
  fromBankTransactionId?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Дата операції рядка походження (YYYY-MM-DD)',
  })
  bankOperationDate?: string | null;
  @ApiPropertyOptional({
    description:
      'Рядок походження звільнено сторно оплати (BR-BANK-040) — він уже не на цій оплаті',
  })
  originBankRowReleased?: boolean;
  @ApiPropertyOptional({
    enum: ['UNMATCHED', 'MATCHED', 'IGNORED'],
    nullable: true,
    description: 'Статус рядка походження: звільнений — «Не рознесено» чи рознесено заново',
  })
  originBankRowStatus?: 'UNMATCHED' | 'MATCHED' | 'IGNORED' | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Рядок виписки, що ПІДТВЕРДИВ наявну оплату (BR-BANK-050)',
  })
  settledBankTransactionId?: string | null;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Дата операції рядка підтвердження (YYYY-MM-DD)',
  })
  settledBankOperationDate?: string | null;
  @ApiPropertyOptional({
    enum: PAYMENT_SETTLEMENT_TYPES,
    nullable: true,
    description: 'Вид проводки оплати: оплата, аванс чи повернення',
  })
  settlementKind?: PaymentSettlementType | null;
  @ApiPropertyOptional({ type: String, nullable: true, description: 'Хто сторнував' })
  reversedByName?: string | null;
}

/** Тіло `POST /payments/:id/reverse` (BR-PAY-024) — для Swagger; валідує `paymentReversalSchema`. */
export class PaymentReversalDto {
  @ApiProperty({ description: 'Причина сторно — обов’язкова, до 500 символів', maxLength: 500 })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class PaginatedPaymentsDto {
  @ApiProperty({ type: [PaymentResponseDto] }) items!: PaymentResponseDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() limit!: number;
}

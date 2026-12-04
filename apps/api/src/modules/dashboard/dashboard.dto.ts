import { ApiProperty } from '@nestjs/swagger';

/** Неоплачені рахунки однієї валюти (BR-DASH-002). */
export class UnpaidByCurrencyDto {
  @ApiProperty({ example: 'UAH' }) currencyCode!: string;
  @ApiProperty({ description: 'Σ(amount − paidAmount) рахунків цієї валюти, до копійки' })
  amount!: number;
  @ApiProperty({ description: 'Кількість рахунків' }) count!: number;
}

/**
 * Знімок головної сторінки. `null` у полі — підзапит не встиг (тайм-аут) або впав: показника
 * немає, а не «0»; web показує «—».
 */
export class DashboardSummaryDto {
  @ApiProperty({ type: Number, nullable: true, description: 'Наряди «В роботі» / «На паузі»' })
  activeWo!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'BR-DASH-001: наряди в редагованих статусах (DRAFT, ESTIMATE, APPROVED)',
  })
  waitingWo!: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'BR-DASH-001: наряди (крім скасованих), завершені сьогодні за Києвом',
  })
  completedTodayWo!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Чиста виручка сьогодні, база' })
  todayRevenue!: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Рахунки до сплати' })
  pendingInvoices!: number | null;

  @ApiProperty({
    type: [UnpaidByCurrencyDto],
    nullable: true,
    description:
      'BR-DASH-002/003: неоплачені за валютами (базова першою); null — роль не читає рахунки ' +
      'або підзапит не встиг',
  })
  unpaidByCurrency!: UnpaidByCurrencyDto[] | null;

  @ApiProperty({ type: Number, nullable: true }) lowStockCount!: number | null;

  @ApiProperty() timestamp!: string;
}

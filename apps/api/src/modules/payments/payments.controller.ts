import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiOkResponse,
} from '@nestjs/swagger';
import { paymentReversalSchema, type PaymentReversalFormValues } from '@sto/shared';
import { Throttle } from '@nestjs/throttler';
import { RequireIdempotencyKey } from '../../common/interceptors/idempotency.interceptor';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { OrgContext } from '../../auth/decorators/org-context.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { assertCalendarDateQuery } from '../../common/utils/date-query';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { PaymentsService } from './payments.service';
import {
  CreatePaymentDto,
  PaginatedPaymentsDto,
  PaymentResponseDto,
  PaymentReversalDto,
  PaymentsListQueryDto,
} from './payments.dto';

@ApiTags('Payments')
@Controller('payments')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class PaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Get()
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @ApiOperation({
    summary: 'Реєстр оплат клієнтів: джерело, документ, вид проводки, сторно (BR-PAY-036)',
  })
  @ApiOkResponse({ type: PaginatedPaymentsDto })
  findAll(@OrgContext() orgId: string, @Query() query: PaymentsListQueryDto) {
    const { page = '1', limit = '20', dateFrom, dateTo } = query;
    assertCalendarDateQuery(dateFrom, dateTo);
    return this.service.findAll(orgId, {
      page: +page,
      limit: +limit,
      counterpartyId: query.counterpartyId,
      dateFrom,
      dateTo,
      method: query.method,
      fiscalStatus: query.fiscalStatus,
      q: query.q,
      id: query.id,
      source: query.source,
      cashRegisterId: query.cashRegisterId,
      bankAccountId: query.bankAccountId,
      reversed: query.reversed === undefined ? undefined : query.reversed === 'true',
      fromBank: query.fromBank === undefined ? undefined : query.fromBank === 'true',
      reconciled: query.reconciled === undefined ? undefined : query.reconciled === 'true',
    });
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT', 'RECEPTIONIST')
  @RequireIdempotencyKey() // A1: дедуплікація create під offline-retry (money-critical) (ключ обов'язковий, 400 без нього)
  @ApiOperation({ summary: 'Зареєструвати оплату' })
  create(
    @OrgContext() orgId: string,
    @Body() dto: CreatePaymentDto,
    @CurrentUser() user: { id: string },
  ) {
    // jwt.strategy.ts повертає { id, orgId, role }. Поле `sub` живе тільки у JWT payload, не в request.user.
    return this.service.create(orgId, dto, user?.id, undefined, { fromRequest: true });
  }

  // BR-PAY-024: сторно безготівкової оплати (і старої без призначення). Касову сторнують у касі.
  @Post(':id/reverse')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @RequireIdempotencyKey() // повтор після обриву не дає другої спроби сторно (ключ обов'язковий, 400 без нього)
  @ApiOperation({
    summary:
      'Сторно безготівкової оплати клієнта: борг, «сплачено» й статуси наряду та рахунку назад; рядок виписки — «Нерознесений»',
  })
  @ApiBody({ type: PaymentReversalDto })
  @ApiCreatedResponse({ type: PaymentResponseDto })
  reverse(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(paymentReversalSchema)) dto: PaymentReversalFormValues,
    @CurrentUser() user: { id: string },
  ): Promise<PaymentResponseDto> {
    return this.service.reverseNonCash(orgId, id, dto, user.id);
  }

  // Повторна фіскалізація невдалого чеку (FAILED). Зовн. HTTP через чергу — тротлимо.
  @Post(':id/retry-fiscal')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Повторити фіскалізацію (для чеків у статусі FAILED)' })
  retryFiscal(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.retryFiscal(orgId, id);
  }
}

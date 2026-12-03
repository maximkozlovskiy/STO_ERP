import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
  Header,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { OrgContext } from '../../auth/decorators/org-context.decorator';
import {
  CreateExpenseCategoryDto,
  ExpenseCategoryResponseDto,
  UpdateExpenseCategoryDto,
} from './expense-categories.dto';
import { ExpenseCategoriesService } from './expense-categories.service';

@ApiTags('Статті руху коштів')
@Controller('expense-categories')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class ExpenseCategoriesController {
  constructor(private readonly service: ExpenseCategoriesService) {}

  // `private, no-cache`: the list is editable, and with `max-age=300` the browser kept serving the
  // pre-edit copy for up to 5 minutes after a save (Bug #299 class; brands - owner report 2026-10-12).
  // The server-side Redis cache, invalidated on every write, keeps the response fast.
  @Header('Cache-Control', 'private, no-cache')
  @Get()
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  @ApiOperation({ summary: 'Список статей витрат' })
  @ApiQuery({ name: 'showDeleted', required: false, type: Boolean })
  @ApiResponse({ status: 200, type: [ExpenseCategoryResponseDto] })
  findAll(@OrgContext() orgId: string, @Query('showDeleted') showDeleted?: string) {
    return this.service.findAll(orgId, showDeleted === 'true');
  }

  @Post(':id/restore')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Відновити видалену статтю витрат' })
  restore(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.restore(orgId, id);
  }

  @Get(':id')
  @Roles('OWNER', 'ADMIN', 'ACCOUNTANT')
  findOne(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(orgId, id);
  }

  @Post()
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Створити статтю витрат' })
  create(@OrgContext() orgId: string, @Body() dto: CreateExpenseCategoryDto) {
    return this.service.create(orgId, dto);
  }

  @Patch(':id/toggle-active')
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Увімкнути/вимкнути статтю (каскадно на нащадків)' })
  toggleActive(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { isActive: boolean },
  ) {
    return this.service.toggleActive(orgId, id, body.isActive);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN')
  update(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateExpenseCategoryDto,
  ) {
    return this.service.update(orgId, id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Видалити статтю витрат (soft delete)' })
  remove(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(orgId, id);
  }
}

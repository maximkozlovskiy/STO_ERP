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
import { BrandResponseDto, CreateBrandDto, UpdateBrandDto } from './brands.dto';
import { BrandsService } from './brands.service';

@ApiTags('Бренди')
@Controller('brands')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class BrandsController {
  constructor(private readonly service: BrandsService) {}

  // `private, no-cache`: the list is editable, and with `max-age=300` the browser kept serving the
  // pre-edit copy for up to 5 minutes after a save (Bug #299 class; brands - owner report 2026-10-12).
  // The server-side Redis cache, invalidated on every write, keeps the response fast.
  @Header('Cache-Control', 'private, no-cache')
  @Get()
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER', 'RECEPTIONIST', 'MECHANIC', 'ACCOUNTANT')
  @ApiOperation({ summary: 'Список брендів' })
  @ApiQuery({ name: 'showDeleted', required: false, type: Boolean })
  @ApiResponse({ status: 200, type: [BrandResponseDto] })
  findAll(@OrgContext() orgId: string, @Query('showDeleted') showDeleted?: string) {
    return this.service.findAll(orgId, showDeleted === 'true');
  }

  @Post(':id/restore')
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Відновити видалений бренд',
    description:
      'Повертає синоніми, видалені разом із брендом, якщо написання вільне; зайняті — у skippedSynonyms',
  })
  @ApiResponse({ status: 200, type: BrandResponseDto })
  restore(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.restore(orgId, id);
  }

  @Get(':id')
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER')
  @ApiOperation({ summary: 'Бренд' })
  @ApiResponse({ status: 200, type: BrandResponseDto })
  findOne(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(orgId, id);
  }

  @Post()
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER')
  @ApiOperation({ summary: 'Створити бренд' })
  @ApiResponse({ status: 201, type: BrandResponseDto })
  create(@OrgContext() orgId: string, @Body() dto: CreateBrandDto) {
    return this.service.create(orgId, dto);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER')
  @ApiOperation({ summary: 'Оновити бренд' })
  @ApiResponse({ status: 200, type: BrandResponseDto })
  update(
    @OrgContext() orgId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateBrandDto,
  ) {
    return this.service.update(orgId, id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN', 'STOREKEEPER')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Видалити бренд (soft delete)' })
  remove(@OrgContext() orgId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(orgId, id);
  }
}

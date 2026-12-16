import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  IsUUID,
  IsEnum,
  ValidateNested,
  Min,
  Max,
  IsInt,
  ArrayMinSize,
  ValidateIf,
  ArrayUnique,
  IsIn,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString } from 'class-validator';

export class AgeLimitDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @ApiPropertyOptional({ description: 'Minimum age', example: 18 })
  @Type(() => Number)
  min?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @ApiPropertyOptional({ description: 'Maximum age', example: 65 })
  @Type(() => Number)
  max?: number;
}

export class TicketBatchDto {
  /** Em updates, envie o id do lote existente para preservar vendas vinculadas. Omita para criar um lote novo. */
  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({
    description: 'Existing batch UUID (required on update to keep sales linked to this lot)',
  })
  id?: string;

  @IsNumber()
  @Min(1)
  @ApiProperty({ description: 'Quantity available in this batch', example: 100 })
  @Type(() => Number)
  quantity: number;

  @IsNumber()
  @Min(0)
  @ApiProperty({ description: 'Price for this batch', example: 50.0 })
  @Type(() => Number)
  price: number;

  @IsOptional()
  @IsDateString()
  @ApiPropertyOptional({ description: 'Batch start date (ISO 8601)', example: '2024-01-01T00:00:00Z' })
  startDate?: string;

  @IsOptional()
  @IsDateString()
  @ApiPropertyOptional({ description: 'Batch end date (ISO 8601)', example: '2024-12-31T23:59:59Z' })
  endDate?: string;

  @IsOptional()
  @IsIn(['BY_TIME', 'AFTER_PREVIOUS_SOLD_OUT'])
  @ApiPropertyOptional({
    description:
      'BY_TIME (default): lote abre quando startDate é atingida. ' +
      'AFTER_PREVIOUS_SOLD_OUT: lote abre quando todas as vagas do lote anterior forem vendidas (pagamentos confirmados).',
    enum: ['BY_TIME', 'AFTER_PREVIOUS_SOLD_OUT'],
    default: 'BY_TIME',
  })
  triggerType?: string;
}

export class CreateTicketDto {
  @IsString()
  @ApiProperty({ description: 'Ticket name', example: 'Corrida 5KM' })
  name: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({ description: 'Ticket description', example: 'Ingresso para corrida de 5KM' })
  description?: string;

  @IsOptional()
  @IsUUID()
  @ApiPropertyOptional({ description: 'Category ID', example: 'uuid' })
  categoryId?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @ApiPropertyOptional({
    description:
      'Display order within the same category (or among uncategorized tickets). If omitted, appends after the last ticket in that group.',
  })
  @Type(() => Number)
  sortOrder?: number;

  @IsString()
  @ApiProperty({
    description: 'Modality (value from template, e.g., "Corrida de rua")',
    example: 'Corrida de rua',
  })
  modality: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({ description: 'Distance', example: '5' })
  distance?: string;

  @IsOptional()
  @IsString()
  @ApiPropertyOptional({ description: 'Distance unit', example: 'KM', default: 'KM' })
  distanceUnit?: string;

  @IsOptional()
  @IsEnum(['all', 'male', 'female'])
  @ApiPropertyOptional({ description: 'Gender restriction', enum: ['all', 'male', 'female'], example: 'all' })
  gender?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => AgeLimitDto)
  @ApiPropertyOptional({ description: 'Age limits', type: AgeLimitDto })
  ageLimit?: AgeLimitDto;

  // Teto 20 = limite de ingressos por pedido do checkout; acima disso ninguém compraria.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Minimum units of this ticket per order', example: 2 })
  minPurchaseQuantity?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Maximum units of this ticket per order', example: 4 })
  maxPurchaseQuantity?: number;

  // Wall-clock como UTC (`...Z`), igual às datas do lote.
  @IsOptional()
  @IsDateString()
  @ApiPropertyOptional({ description: 'Ticket becomes sold out at this date/time (wall-clock as UTC)' })
  autoSoldOutAt?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => TicketBatchDto)
  @ApiProperty({
    description: 'Price batches (at least one required)',
    type: [TicketBatchDto],
  })
  batches: TicketBatchDto[];

  @IsOptional()
  @IsBoolean()
  @ApiPropertyOptional({ description: 'If ticket has linked products (kits or products)', default: false })
  hasKit?: boolean;

  @ValidateIf((o) => o.hasKit === true)
  @IsOptional()
  @IsUUID()
  /** [KIT ANTIGO — desativado em 16/12/2026] Aceito e ignorado: o kit vai em `productIds`. */
  @ApiPropertyOptional({ description: 'Deprecated: ignored. Kits are products; use productIds', deprecated: true })
  kitId?: string;

  @ValidateIf((o) => o.hasKit === true)
  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ApiPropertyOptional({
    description: 'Product IDs, kits included (used when hasKit is true)',
    type: [String],
  })
  productIds?: string[];
}

export class UpdateTicketDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  sortOrder?: number;

  @IsOptional()
  @IsString()
  modality?: string;

  @IsOptional()
  @IsString()
  distance?: string;

  @IsOptional()
  @IsString()
  distanceUnit?: string;

  @IsOptional()
  @IsEnum(['all', 'male', 'female'])
  gender?: string;

  @IsOptional()
  @ValidateIf((o) => o.ageLimit !== null)
  @ValidateNested()
  @Type(() => AgeLimitDto)
  ageLimit?: AgeLimitDto | null;

  /** null = remove o mínimo. */
  @IsOptional()
  @ValidateIf((o) => o.minPurchaseQuantity !== null)
  @IsInt()
  @Min(1)
  @Max(20)
  @Type(() => Number)
  minPurchaseQuantity?: number | null;

  /** null = remove o máximo. */
  @IsOptional()
  @ValidateIf((o) => o.maxPurchaseQuantity !== null)
  @IsInt()
  @Min(1)
  @Max(20)
  @Type(() => Number)
  maxPurchaseQuantity?: number | null;

  /** null = remove o esgotamento automático. */
  @IsOptional()
  @ValidateIf((o) => o.autoSoldOutAt !== null)
  @IsDateString()
  autoSoldOutAt?: string | null;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TicketBatchDto)
  batches?: TicketBatchDto[];

  @IsOptional()
  @IsBoolean()
  hasKit?: boolean;

  /** [KIT ANTIGO — desativado em 16/12/2026] Aceito e ignorado: o kit vai em `productIds`. */
  @IsOptional()
  @IsUUID()
  kitId?: string;

  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  productIds?: string[];
}

/** Lista ordenada com todos os productIds já vinculados ao ingresso (mesmo conjunto, nova ordem). */
export class ReorderTicketProductsDto {
  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  @ApiProperty({
    description:
      'All product UUIDs linked to this ticket, in the desired display order (same set as currently linked, no extras or omissions)',
    type: [String],
  })
  productIds: string[];
}

/** Reordena ingressos dentro de uma categoria ou entre os sem categoria (categoryId omitido ou null). */
export class ReorderTicketsDto {
  @IsOptional()
  @ValidateIf((_, v) => v != null && v !== '')
  @IsUUID()
  @ApiPropertyOptional({
    description:
      'UUID da categoria. Omita ou envie null para reordenar apenas ingressos sem categoria.',
    nullable: true,
  })
  categoryId?: string | null;

  @IsArray()
  @ArrayUnique()
  @IsUUID(undefined, { each: true })
  @ApiProperty({
    description:
      'Todos os UUIDs de ingressos ativos desse grupo (mesma categoria ou sem categoria), na ordem desejada (índice 0 = primeiro).',
    type: [String],
  })
  ticketIds: string[];
}

export class FilterTicketsDto {
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Type(() => Number)
  page?: number;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => value === true || value === 'true')
  includeInactive?: boolean;
}

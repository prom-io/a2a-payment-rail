import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsISO8601, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export enum AuditExportFormat {
  CSV = 'csv',
  NDJSON = 'ndjson',
}

export class ExportAuditQueryDto {
  @ApiProperty({ required: false, enum: AuditExportFormat, default: AuditExportFormat.NDJSON })
  @IsOptional()
  @IsEnum(AuditExportFormat, { message: 'format must be csv or ndjson' })
  format?: AuditExportFormat;

  @ApiProperty({ required: false, description: 'Value of X-Next-Cursor from the previous page' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  cursor?: string;

  @ApiProperty({ required: false, description: 'Events per page, default 1000, at most 10000' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  limit?: number;

  @ApiProperty({ required: false, description: 'Events at or after this ISO-8601 instant' })
  @IsOptional()
  @IsISO8601()
  from?: string;

  @ApiProperty({ required: false, description: 'Events before this ISO-8601 instant' })
  @IsOptional()
  @IsISO8601()
  to?: string;

  @ApiProperty({ required: false, description: 'Only events of this admin (JWT subject)' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  actor?: string;
}

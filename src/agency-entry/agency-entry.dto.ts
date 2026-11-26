import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const optional = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

export class CreateAgencyCustomerDto {
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(160) fullName!: string;
  @Transform(optional)
  @IsOptional()
  @IsString()
  @MaxLength(160)
  companyName?: string;
  @Transform(optional) @IsOptional() @IsString() @MaxLength(50) phone?: string;
  @Transform(optional) @IsOptional() @IsEmail() @MaxLength(254) email?: string;
  @Transform(optional) @IsOptional() @IsString() @MaxLength(100) city?: string;
  @Transform(optional)
  @IsOptional()
  @IsString()
  @MaxLength(100)
  country?: string;
  @Transform(optional)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  language?: string;
}

export class AgencyCustomersQuery {
  @Type(() => Number) @IsInt() @Min(1) page = 1;
  @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize = 25;
  @Transform(optional) @IsOptional() @IsString() @MaxLength(100) q?: string;
}

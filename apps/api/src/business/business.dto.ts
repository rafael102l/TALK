import { Transform } from "class-transformer";
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

export class WebClaimDto {
  @IsString()
  @MaxLength(12)
  code!: string;
}

export class AccountKindDto {
  @IsIn(["private", "business"])
  kind!: "private" | "business";
}

export class BusinessWhatsappDto {
  @IsString()
  @MaxLength(20)
  whatsapp!: string;
}

export class UpdateBusinessDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(800)
  about?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  menuText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  address?: string;

  @IsOptional()
  @Transform(({ value }) => (value === "" || value === null ? null : Number(value)))
  @IsNumber()
  @Min(-85)
  @Max(85)
  lat?: number | null;

  @IsOptional()
  @Transform(({ value }) => (value === "" || value === null ? null : Number(value)))
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number | null;

  @IsOptional()
  @Transform(({ value }) => (value === "" ? null : value))
  @IsString()
  @MaxLength(20)
  landline?: string | null;

  @IsOptional()
  @IsBoolean()
  allowChat?: boolean;

  @IsOptional()
  @IsBoolean()
  allowWalkie?: boolean;

  @IsOptional()
  @IsBoolean()
  allowCall?: boolean;
}

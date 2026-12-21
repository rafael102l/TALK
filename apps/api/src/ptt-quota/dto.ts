import { IsOptional, IsString, MaxLength, MinLength } from "class-validator";

export class PttQuotaConsumeDto {
  @IsString()
  @MinLength(8)
  @MaxLength(120)
  idempotencyKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  source?: string;
}

export class PttQuotaDirectDto {
  @IsString()
  @MinLength(8)
  @MaxLength(120)
  idempotencyKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  source?: string;
}

export class PttQuotaRewardStartDto {
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(120)
  idempotencyKey?: string;
}

export class PttQuotaRewardCompleteDto {
  @IsString()
  @MinLength(8)
  @MaxLength(120)
  idempotencyKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  testProof?: string;
}

export class PttQuotaPremiumVerifyDto {
  @IsString()
  @MinLength(8)
  @MaxLength(4096)
  purchaseToken!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  productId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  packageName!: string;
}

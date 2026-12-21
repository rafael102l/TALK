import { IsBoolean, IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from "class-validator";

export class RequestOtpDto {
  @IsString()
  @MinLength(8)
  phone!: string;

  /** Android SMS Retriever hash so the app can read the code automatically. */
  @IsOptional()
  @IsString()
  @MaxLength(11)
  appHash?: string;

  /** WhatsApp number that receives the code when the login phone is a landline. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  whatsapp?: string;
}

export class VerifyOtpDto {
  @IsString()
  @MinLength(8)
  phone!: string;

  @IsString()
  @Matches(/^\d{4,8}$/)
  code!: string;
}

export class ConfirmDeviceTransferDto {
  @IsString()
  @MinLength(20)
  challengeToken!: string;

  @IsEmail()
  email!: string;

  @IsString()
  @Matches(/^\d{4,8}$/)
  smsCode!: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4,8}$/)
  emailCode?: string;

  /** Explicit confirmation that this is the account owner. */
  @IsBoolean()
  confirmOwnership!: boolean;
}

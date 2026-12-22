import { Transform } from "class-transformer";
import { IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from "class-validator";
import { LANGUAGES } from "@talk/shared";

const codes = LANGUAGES.map((l) => l.code);

export class UpdateProfileDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  displayName?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsIn(codes)
  speakLang?: string;

  @IsOptional()
  @IsIn(codes)
  listenLang?: string;

  @IsOptional()
  @IsIn(["male", "female", "child"])
  voiceGender?: "male" | "female" | "child";

  @IsOptional()
  @IsIn(["FREE", "PLUS"])
  plan?: "FREE" | "PLUS";

  @IsOptional()
  @Transform(({ value }) => (value === "" || value === null ? null : value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(120)
  mapAge?: number | null;

  @IsOptional()
  @Transform(({ value }) => (value === "" ? null : value))
  @IsIn(["male", "female"])
  mapGender?: "male" | "female" | null;

  @IsOptional()
  @Transform(({ value }) => (value === "" ? null : value))
  @IsString()
  @MaxLength(60)
  mapCity?: string | null;

  @IsOptional()
  @Transform(({ value }) => (value === "" ? null : value))
  @IsString()
  @MaxLength(2)
  mapNation?: string | null;

  @IsOptional()
  @IsBoolean()
  mapShowPhoto?: boolean;
}

export class TokTokAnswerDto {
  @IsIn(["approve", "decline", "block"])
  answer!: "approve" | "decline" | "block";
}

export class PushTokenDto {
  @IsString()
  @MinLength(8)
  token!: string;
}

export class CallPushDto {
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  fcmToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4096)
  voipToken?: string;
}

export class CallEndDto {
  @IsString()
  @MaxLength(80)
  callId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  reason?: string;
}

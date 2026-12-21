import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { User } from "@prisma/client";
import { CurrentUser } from "../auth/current-user.decorator";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import {
  PttQuotaConsumeDto,
  PttQuotaDirectDto,
  PttQuotaPremiumVerifyDto,
  PttQuotaRewardCompleteDto,
  PttQuotaRewardStartDto,
} from "./dto";
import { PttQuotaService } from "./ptt-quota.service";

@Controller("ptt-quota")
export class PttQuotaController {
  constructor(private readonly quota: PttQuotaService) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: User) {
    return this.quota.snapshot(user);
  }

  @Post("consume")
  @UseGuards(JwtAuthGuard)
  consume(@CurrentUser() user: User, @Body() body: PttQuotaConsumeDto) {
    return this.quota.consume(user, body.idempotencyKey, body.source);
  }

  @Post("direct")
  @UseGuards(JwtAuthGuard)
  direct(@CurrentUser() user: User, @Body() body: PttQuotaDirectDto) {
    return this.quota.allowDirectNumber(user, body.idempotencyKey);
  }

  @Post("reward/start")
  @UseGuards(JwtAuthGuard)
  startReward(@CurrentUser() user: User, @Body() body: PttQuotaRewardStartDto) {
    return this.quota.startReward(user, body.idempotencyKey);
  }

  @Post("reward/complete")
  @UseGuards(JwtAuthGuard)
  completeReward(@CurrentUser() user: User, @Body() body: PttQuotaRewardCompleteDto) {
    return this.quota.completeReward(user, body.idempotencyKey, body.testProof);
  }

  /** AdMob server-side verification callback. No JWT — Google calls this URL. */
  @Get("reward/ssv")
  @HttpCode(200)
  ssv(@Query() query: Record<string, string>, @Req() req: Request) {
    const raw = typeof req.url === "string" ? req.url.split("?")[1] || "" : "";
    return this.quota.handleSsv(query || {}, raw);
  }

  @Post("premium/verify")
  @UseGuards(JwtAuthGuard)
  verifyPremium(@CurrentUser() user: User, @Body() body: PttQuotaPremiumVerifyDto) {
    return this.quota.verifyPremium(user, body);
  }
}

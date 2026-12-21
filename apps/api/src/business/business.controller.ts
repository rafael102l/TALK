import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { User } from "@prisma/client";
import type { Request, Response } from "express";
import { memoryStorage } from "multer";
import { CurrentUser } from "../auth/current-user.decorator";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { AccountKindDto, BusinessWhatsappDto, UpdateBusinessDto, WebClaimDto } from "./business.dto";
import { BusinessService } from "./business.service";

@Controller("business")
export class BusinessController {
  constructor(private readonly business: BusinessService) {}

  @Post("kind")
  @UseGuards(JwtAuthGuard)
  kind(@CurrentUser() user: User, @Body() body: AccountKindDto) {
    return this.business.chooseKind(user, body.kind);
  }

  @Post("whatsapp")
  @UseGuards(JwtAuthGuard)
  whatsapp(@CurrentUser() user: User, @Body() body: BusinessWhatsappDto) {
    return this.business.saveWhatsapp(user, body.whatsapp);
  }

  @Get("me")
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: User) {
    return this.business.mine(user);
  }

  @Patch("me")
  @UseGuards(JwtAuthGuard)
  update(@CurrentUser() user: User, @Body() body: UpdateBusinessDto) {
    return this.business.update(user, body);
  }

  @Post("me/photo")
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor("photo", { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  photo(@CurrentUser() user: User, @UploadedFile() file: Express.Multer.File) {
    if (!file?.buffer?.length) throw new BadRequestException("לא נבחרה תמונה");
    return this.business.savePhoto(user, file, "photo");
  }

  @Post("me/price-photo")
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor("photo", { storage: memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }))
  pricePhoto(@CurrentUser() user: User, @UploadedFile() file: Express.Multer.File) {
    if (!file?.buffer?.length) throw new BadRequestException("לא נבחרה תמונה");
    return this.business.savePhoto(user, file, "price");
  }

  @Post("checkout")
  @UseGuards(JwtAuthGuard)
  checkout(@CurrentUser() user: User) {
    return this.business.checkout(user);
  }

  @Get("pay-status")
  @UseGuards(JwtAuthGuard)
  payStatus(@CurrentUser() user: User) {
    return this.business.payStatus(user);
  }

  @Post("webhook")
  @HttpCode(200)
  webhook(@Body() body: Record<string, unknown>, @Query() query: Record<string, string>, @Req() req: Request) {
    const raw = {
      ...(typeof req.query === "object" ? (req.query as Record<string, unknown>) : {}),
      ...(query || {}),
      ...(body && typeof body === "object" ? body : {}),
    };
    return this.business.webhook(raw);
  }

  @Get("webhook")
  @HttpCode(200)
  webhookGet(@Query() query: Record<string, string>) {
    return this.business.webhook(query || {});
  }

  @Get("done")
  @Header("Cache-Control", "no-store")
  done(@Query("ok") ok: string, @Res() res: Response) {
    const good = ok !== "0" && ok !== "false";
    res.type("html").send(`<!doctype html>
<html lang="he" dir="rtl">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TalkHim</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#E8F4FC;color:#111B21;font:18px/1.5 system-ui,sans-serif;padding:24px;text-align:center">
  <div>
    <p style="font-weight:800;font-size:22px;margin:0 0 8px">${good ? "התשלום התקבל" : "התשלום לא הושלם"}</p>
    <p style="margin:0;color:#667781">${good ? "אפשר לחזור לאפליקציה ולהשלים את דף העסק." : "אפשר לחזור לאפליקציה ולנסות שוב."}</p>
  </div>
</body>
</html>`);
  }

  @Post("web/qr")
  @UseGuards(JwtAuthGuard)
  webQr(@CurrentUser() user: User) {
    return this.business.openWebQr(user);
  }

  @Post("web/claim")
  webClaim(@Body() body: WebClaimDto) {
    return this.business.claimWebQr(body.code);
  }

  @Get("site")
  @Header("Cache-Control", "no-store")
  site(@Res() res: Response) {
    res.type("html").send(this.business.siteHtml());
  }

  @Get(":userId")
  @UseGuards(JwtAuthGuard)
  page(@Param("userId") userId: string) {
    return this.business.publicPage(userId);
  }
}

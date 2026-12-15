import { Body, Controller, Post, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { extname } from "path";
import { apiLangCode, keepSpeechCode } from "@talk/shared";
import { User } from "@prisma/client";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { CurrentUser } from "../auth/current-user.decorator";
import { readyCloneId } from "./voice-clone.service";
import { TranslateDto, TranslatorDto, TranslatorSpeakDto } from "./translate.dto";
import { TranslateService } from "./translate.service";
import { TranslatorService } from "./translator.service";

@Controller("ai")
@UseGuards(JwtAuthGuard)
export class AiController {
  constructor(
    private readonly translate: TranslateService,
    private readonly translator: TranslatorService,
  ) {}

  @Post("translate")
  async translateText(@Body() body: TranslateDto) {
    const text = body.text?.trim() ?? "";
    const source = apiLangCode(body.source, "he");
    const target = apiLangCode(body.target, "en");
    if (!text) return { text: "" };
    const result = await this.translate.translate(text, source, target);
    return { text: result.text };
  }

  @Post("translator")
  @UseInterceptors(
    FileInterceptor("audio", { storage: memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } }),
  )
  async translatorTurn(@UploadedFile() file: Express.Multer.File | undefined, @Body() body: TranslatorDto) {
    const original = file?.originalname || "";
    return this.translator.runTurn({
      text: (body.text || "").replace(/\s+/g, " ").trim(),
      audio: file?.buffer ? Buffer.from(file.buffer) : undefined,
      mime: file?.mimetype || "audio/mp4",
      ext: extname(original).replace(".", "") || "m4a",
      langA: keepSpeechCode(body.langA, "he"),
      langB: keepSpeechCode(body.langB, "en"),
      gender: body.gender || "male",
      sourceLang: (body.sourceLang || "").trim(),
    });
  }

  @Post("translator/detect")
  @UseInterceptors(
    FileInterceptor("audio", { storage: memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } }),
  )
  async translatorDetect(@UploadedFile() file: Express.Multer.File | undefined, @Body() body: TranslatorDto) {
    const original = file?.originalname || "";
    return this.translator.detectOnly({
      audio: file?.buffer ? Buffer.from(file.buffer) : undefined,
      mime: file?.mimetype || "audio/wav",
      ext: extname(original).replace(".", "") || "wav",
      langA: keepSpeechCode(body.langA, "he"),
      langB: keepSpeechCode(body.langB, "en"),
    });
  }

  @Post("translator/speak")
  async translatorSpeak(@CurrentUser() user: User, @Body() body: TranslatorSpeakDto) {
    return this.translator.speakTurn(
      body.text || "",
      keepSpeechCode(body.lang, "en"),
      body.gender || "male",
      readyCloneId(user),
    );
  }
}

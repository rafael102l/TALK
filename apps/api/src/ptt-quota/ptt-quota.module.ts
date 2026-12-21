import { Module } from "@nestjs/common";
import { PttQuotaController } from "./ptt-quota.controller";
import { PttQuotaService } from "./ptt-quota.service";

@Module({
  controllers: [PttQuotaController],
  providers: [PttQuotaService],
  exports: [PttQuotaService],
})
export class PttQuotaModule {}

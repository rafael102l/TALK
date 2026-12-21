import { Module } from "@nestjs/common";
import { AiModule } from "../ai/ai.module";
import { ContactsModule } from "../contacts/contacts.module";
import { PttQuotaModule } from "../ptt-quota/ptt-quota.module";
import { RealtimeModule } from "../realtime/realtime.module";
import { UsersController } from "./users.controller";
import { UsersService } from "./users.service";

@Module({
  imports: [AiModule, RealtimeModule, ContactsModule, PttQuotaModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}

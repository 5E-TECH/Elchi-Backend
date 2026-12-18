import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AppLoggerModule,
  BusinessDayModule,
  ClaudeModule,
  DatabaseModule,
  RmqModule,
  aiValidationSchema,
} from '@app/common';
import { AiServiceController } from './ai-service.controller';
import { AiBudgetService } from './budget/ai-budget.service';
import { AiDraftService } from './draft/ai-draft.service';
import { DistrictPickService } from './district-pick/district-pick.service';
import { BalanceScreenshotService } from './balance-screenshot/balance-screenshot.service';
import { ReceiptExtractService } from './receipt-extract/receipt-extract.service';
import { CashIntentService } from './cash-intent/cash-intent.service';
import { SpeechToTextService } from './speech/speech-to-text.service';
import {
  AiOrderDraft,
  AiOrderDraftItem,
} from './entities/ai-order-draft.entity';
import { AI_IMAGE_STORE, AiImageStore } from '@app/common/ai/ai-image-store';
import { AiImageSweeper } from './order-extract/ai-image-sweeper';
import { OrderExtractService } from './order-extract/order-extract.service';
import { ProductDisambiguateService } from './product-disambiguate/product-disambiguate.service';
import { AiUsageModule } from './usage/ai-usage.module';
import {
  AiAssistantAccess,
  AiConversation,
  AiMessage,
} from './entities/ai-assistant.entity';
import { AiUsageLog } from './entities/ai-usage-log.entity';
import { AssistantReader } from './assistant/assistant-reader';
import { AssistantService } from './assistant/assistant.service';
import { AssistantStore } from './assistant/assistant-store.service';
import { AiUsageService } from './usage/ai-usage.service';
import { AdvisorModule } from './advisor/advisor.module';
import { AiConfigModule } from './ai-config/ai-config.module';
import { AiRuntimeProvider } from './ai-config/ai-runtime.provider';
import { AiWalletController } from './wallet/ai-wallet.controller';
import { AiWalletReconciler } from './wallet/ai-wallet.reconciler';
import { AiWalletSettler } from './wallet/ai-wallet.settler';
import { AiWalletNotifier } from './wallet/ai-wallet.notifier';
import { AiWalletService } from './wallet/ai-wallet.service';

/**
 * ai-service — Anthropic'ni chaqiradigan YAGONA jarayon (ANTHROPIC_API_KEY
 * faqat shu konteynerda). Port 3024, navbat `ai_queue` (id `AI`), sxema
 * `ai_schema`.
 *
 * ⚠️ ConfigModule global — ClaudeModule, RmqModule va DatabaseModule
 * ConfigService'ni global deb hisoblaydi.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: aiValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'ai-service' }),
    // xhiXv3w3 — ish kuni jadvali (kun almashish soati), daqiqada bir.
    BusinessDayModule.forRoot(),
    RmqModule,
    DatabaseModule,
    AiUsageModule,
    // vncdmXOy: AI buyurtma audit izi (ai_order_draft, ai_order_draft_item).
    TypeOrmModule.forFeature([AiOrderDraft, AiOrderDraftItem]),
    // F7PWp6cK: AI moliyaviy yordamchi — suhbatlar, audit, ruxsatlar va
    // yordamchi xarajati (ai_usage_log, feature='assistant').
    TypeOrmModule.forFeature([
      AiConversation,
      AiMessage,
      AiAssistantAccess,
      AiUsageLog,
    ]),
    // F7PWp6cK: yordamchi tool'lari FAQAT o'qiydi (AssistantReader oq ro'yxati).
    RmqModule.register({ name: 'FINANCE' }),
    RmqModule.register({ name: 'ANALYTICS' }),
    RmqModule.register({ name: 'BRANCH' }),
    // AI hamyon tiklovchisi: band qilingan yechimning buyurtmasi yaratilganmi
    // (`order.ai_confirm.completed`, faqat o'qish).
    RmqModule.register({ name: 'ORDER' }),
    // AI hamyon bildirishnomalari: market + operatorlari (identity, faqat
    // o'qish) va `notification.dispatch`.
    RmqModule.register({ name: 'IDENTITY' }),
    RmqModule.register({ name: 'NOTIFICATION' }),
    // Xarajat jurnali (sink) va global kunlik shift (budget guard) portlari.
    ClaudeModule.forRoot({
      imports: [AiUsageModule, AiConfigModule],
      usageSink: AiUsageService,
      budgetGuard: AiBudgetService,
      // «AI kalit va modellar»: kalit manbai UI > env > yo'q (flag o'chiq —
      // faqat env, DB o'qilmaydi).
      clientProvider: AiRuntimeProvider,
    }),
    // BE-5 (LhTIno57) — AI maslahatchi: ogohlantirishlar R1–R8.
    AdvisorModule,
    // «AI kalit va modellar» — ai.config.* (ai_config_queue, DLX'siz).
    AiConfigModule,
  ],
  // AiWalletController — AI hamyon (ega 2026-12-06): darvoza, yechim, admin.
  controllers: [AiServiceController, AiWalletController],
  providers: [
    OrderExtractService,
    ProductDisambiguateService,
    AiDraftService,
    DistrictPickService,
    // kiZgTybn — smena yopishda karta qoldig'i skrinshoti.
    BalanceScreenshotService,
    ReceiptExtractService,
    // Bot kassir yordamchisi — admin matni/cheki → kassa amali taklifi.
    CashIntentService,
    // Bot kassir ovozli buyrug'i — Telegram ovozi → matn (ElevenLabs Scribe).
    SpeechToTextService,
    // F7PWp6cK — AI moliyaviy yordamchi.
    AssistantReader,
    AssistantStore,
    AssistantService,
    // WHMAIqyo #3: ai-parse rasmlari vaqtinchalik saqlovi (MinIO, TTL 1 soat)
    // va uning tozalovchisi. MINIO_* yo'q bo'lsa null — base64 yo'li.
    {
      provide: AI_IMAGE_STORE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => AiImageStore.fromConfig(config),
    },
    AiImageSweeper,
    // AI hamyon (oldindan to'lov / kassadan) va natijasi noma'lum yechimlar
    // tiklovchisi.
    AiWalletService,
    AiWalletReconciler,
    // «Kassadan yechish»: tugagan kunlar haqi market kassasiga (00:00 dan
    // keyin 5 daqiqa ichida) va oldindan to'lov qoldig'i o'tkazmasi.
    AiWalletSettler,
    AiWalletNotifier,
  ],
})
export class AiServiceModule {}

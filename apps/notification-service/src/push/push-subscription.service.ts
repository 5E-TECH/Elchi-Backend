import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { assertPublicUrl } from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import {
  PUSH_PLATFORMS,
  PushPlatform,
  PushSubscription,
} from '../entities/push-subscription.entity';
import { WebPushService } from './web-push.service';

export interface SubscribePushInput {
  user_id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  user_agent?: string | null;
  platform?: string | null;
  is_standalone?: boolean | null;
}

export interface UnsubscribePushInput {
  user_id: string;
  endpoint: string;
}

const USER_AGENT_MAX = 256;
/** Bir odamning qurilmalari soni: ortig'i — eng uzoq ishlatilmagani o'chadi. */
export const MAX_SUBSCRIPTIONS_PER_USER = 10;

const badRequest = (message: string) =>
  new RpcException({ statusCode: 400, message });

const requireText = (value: unknown, field: string): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw badRequest(`${field} majburiy`);
  return text;
};

/** Obunani saqlash / o'chirish va public kalit (kf0uVbyg). */
@Injectable()
export class PushSubscriptionService {
  private readonly logger = new Logger(PushSubscriptionService.name);

  constructor(
    @InjectRepository(PushSubscription)
    private readonly repo: Repository<PushSubscription>,
    private readonly webPush: WebPushService,
  ) {}

  /** Faqat PUBLIC kalit qaytadi — private kalit hech bir javobga chiqmaydi. */
  getPublicKey() {
    return successRes({
      enabled: this.webPush.enabled,
      public_key: this.webPush.publicKey,
    });
  }

  /**
   * Idempotent: shu `endpoint` qayta kelsa mavjud qator yangilanadi (id
   * o'zgarmaydi) — `user_id` ham yangilanadi, ya'ni umumiy qurilmada boshqa
   * odam kirsa obuna o'shanga o'tadi, avvalgi egasiga xabar ketmaydi.
   */
  async subscribe(input: SubscribePushInput) {
    if (!this.webPush.enabled) {
      throw new RpcException({
        statusCode: 503,
        message: "Push bildirishnomalar serverda hozircha o'chiq",
      });
    }

    const userId = requireText(input?.user_id, 'user_id');
    const endpoint = requireText(input?.endpoint, 'endpoint');
    await this.assertPushEndpoint(endpoint);
    const p256dh = requireText(input?.keys?.p256dh, 'keys.p256dh');
    const auth = requireText(input?.keys?.auth, 'keys.auth');
    const platform: PushPlatform = PUSH_PLATFORMS.includes(
      input?.platform as PushPlatform,
    )
      ? (input.platform as PushPlatform)
      : 'desktop';
    const userAgent =
      typeof input?.user_agent === 'string' && input.user_agent.trim()
        ? input.user_agent.trim().slice(0, USER_AGENT_MAX)
        : null;

    await this.repo
      .createQueryBuilder()
      .insert()
      .into(PushSubscription)
      .values({
        user_id: userId,
        endpoint,
        p256dh,
        auth,
        user_agent: userAgent,
        platform,
        is_standalone: input?.is_standalone === true,
        last_used_at: new Date(),
        last_error: null,
        vapid_key_fp: this.webPush.keyFingerprint,
      })
      .orUpdate(
        [
          'user_id',
          'p256dh',
          'auth',
          'user_agent',
          'platform',
          'is_standalone',
          'last_used_at',
          'last_error',
          'vapid_key_fp',
          'updated_at',
        ],
        ['endpoint'],
      )
      .execute();

    const saved = await this.repo.findOneOrFail({ where: { endpoint } });
    await this.dropExtraDevices(userId, saved.id);
    return successRes(
      {
        id: saved.id,
        platform: saved.platform,
        is_standalone: saved.is_standalone,
      },
      201,
      'Push subscription saved',
    );
  }

  /**
   * Server shu manzilga o'zi so'rov yuboradi, shuning uchun faqat ochiq
   * internetdagi oddiy https (443) manzil qabul qilinadi. Host ro'yxati yo'q:
   * brauzerlar har xil push xizmatidan foydalanadi. Sabab (ichki IP) javobga
   * emas, logga yoziladi.
   */
  private async assertPushEndpoint(endpoint: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw badRequest("endpoint https manzil bo'lishi kerak");
    }
    // Sukut port (443) `URL.port` da bo'sh satr bo'ladi.
    if (
      url.protocol !== 'https:' ||
      url.port !== '' ||
      url.username ||
      url.password
    ) {
      throw badRequest("endpoint https manzil bo'lishi kerak");
    }
    try {
      await assertPublicUrl(endpoint);
    } catch (error) {
      this.logger.warn(
        `Push obunasi rad etildi: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      throw badRequest(
        "endpoint push xizmatining ochiq manzili bo'lishi kerak",
      );
    }
  }

  /** Eski brauzerlar yig'ilib qolmasin; hozir saqlangani doim qoladi. */
  private async dropExtraDevices(userId: string, savedId: string) {
    const extra = await this.repo.find({
      select: { id: true },
      where: { user_id: userId, id: Not(savedId) },
      order: { last_used_at: { direction: 'DESC', nulls: 'LAST' }, id: 'DESC' },
      skip: MAX_SUBSCRIPTIONS_PER_USER - 1,
    });
    if (!extra.length) return;
    await this.repo.delete({ id: In(extra.map((row) => row.id)) });
  }

  /**
   * Faqat O'Z obunasi o'chadi: begona endpoint ham, mavjud bo'lmagani ham
   * bir xil 404 — kimning endpointi borligi oshkor bo'lmaydi.
   */
  async unsubscribe(input: UnsubscribePushInput) {
    const userId = requireText(input?.user_id, 'user_id');
    const endpoint = requireText(input?.endpoint, 'endpoint');
    const result = await this.repo.delete({ user_id: userId, endpoint });
    if (!result.affected) {
      throw new RpcException({
        statusCode: 404,
        message: 'Push obunasi topilmadi',
      });
    }
    return successRes(
      { deleted: result.affected },
      200,
      'Push subscription removed',
    );
  }
}

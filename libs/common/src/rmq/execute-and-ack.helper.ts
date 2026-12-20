import { RmqContext } from '@nestjs/microservices';
import { RmqService } from './rmq.service';
import { captureException } from '../sentry/sentry.helper';

/**
 * Wrap a message handler to automatically ack on success and smart-nack on
 * error. Smart-nack: RpcException → DLQ; transient → requeue once → DLQ.
 * Unexpected errors (non-RpcException, 5xx-shaped) are forwarded to Sentry.
 *
 * `retryQueueId` — takrorga chidamli hodisa: vaqtinchalik xatoda DLQ o'rniga
 * keyinroq qayta bajariladi (`RmqService.retryLater`).
 */
export async function executeAndAck<T>(
  rmqService: RmqService,
  context: RmqContext,
  handler: () => Promise<T> | T,
  retryQueueId?: string,
): Promise<T> {
  try {
    const result = await handler();
    rmqService.ack(context);
    return result;
  } catch (error) {
    captureException(error, {
      rmq_pattern: context.getPattern?.() ?? 'unknown',
    });
    if (
      !retryQueueId ||
      !(await rmqService.retryLater(context, retryQueueId, error))
    ) {
      rmqService.nackForError(context, error);
    }
    throw error;
  }
}

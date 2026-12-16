import { resolveOrderDisplayStatus } from '@app/common';
import type { Order } from '../entities/order.entity';

/**
 * `search.index.upsert` hujjati (manba `order`). Lifecycle (`syncOrderToSearch`)
 * va ombor qaytarish partiyasi (`onReturnBatchReceived`) bir xil shaklda
 * yozadi — global qidiruv natijasidagi `metadata` bitta joyda.
 */
export function orderSearchDocument(order: Order) {
  return {
    source: 'order',
    type: 'order',
    sourceId: order.id,
    title: `Order #${order.id}`,
    content: [
      order.status,
      order.address,
      order.comment,
      order.market_id,
      order.customer_id,
    ]
      .filter(Boolean)
      .join(' '),
    tags: ['order', order.status, order.where_deliver].filter(Boolean),
    metadata: {
      status: order.status,
      // Ega 2026-12-16: «Omborga qaytdi» global qidiruvda ham (holat
      // `returned_to_market` qoladi). Eski hujjatlarda yo'q — `status` ga qarang.
      display_status: resolveOrderDisplayStatus(
        order.status,
        order.returned_to_warehouse_at,
      ),
      returned_to_warehouse_at: order.returned_to_warehouse_at ?? null,
      source: order.source,
      market_id: order.market_id,
      customer_id: order.customer_id,
      post_id: order.post_id,
      canceled_post_id: order.canceled_post_id,
      branch_id: order.branch_id,
      current_batch_id: order.current_batch_id,
      courier_id: order.courier_id,
      holder_type: order.holder_type,
      holder_branch_id: order.holder_branch_id,
      holder_courier_id: order.holder_courier_id,
      last_handover_at: order.last_handover_at,
      last_handover_by: order.last_handover_by,
      assigned_at: order.assigned_at,
      return_reason: order.return_reason,
      region_id: order.region_id,
      district_id: order.district_id,
      total_price: order.total_price,
      isDeleted: order.isDeleted,
    },
  };
}

/**
 * 2-xil yetkazuvchi kuryerini bog'lash — `CarrierAccountService` ning
 * ulanishga kerakli qismi. Token orqali (`useExisting`): integration-service
 * asosiy servisi carrier modulini (va uning entity'larini) runtime'da import
 * qilmaydi — `@app/common` ni mock qiladigan eski speclar buzilmasin.
 */
export const CARRIER_LINK_PROVIDER = 'CARRIER_LINK_PROVIDER';

type Requester = { id?: string; roles?: string[] } | null | undefined;

export interface CarrierLinkProvider {
  assertLinkableCourier(
    courierId: string,
  ): Promise<{ id: string; name: string | null }>;
  createLinkedCourier(
    accountName: string,
    raw: unknown,
    requester: Requester,
  ): Promise<{ id: string; name: string | null }>;
  compensateLinkedCourier(
    courierId: string,
    accountName: string,
    requester: Requester,
  ): Promise<void>;
}

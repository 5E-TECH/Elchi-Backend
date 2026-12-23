import { CourierLocation } from './courier-location.entity';
import { CourierShiftBreak } from './courier-shift-break.entity';
import { CourierShift } from './courier-shift.entity';
import { CourierState } from './courier-state.entity';
import { DispatchJob } from './dispatch-job.entity';
import { DispatchOffer } from './dispatch-offer.entity';
import { DispatchSettingsVersion } from './dispatch-settings.entity';
import { FraudSignal } from './fraud-signal.entity';
import { ServiceSwitch } from './service-switch.entity';

export {
  CourierLocation,
  CourierShift,
  CourierShiftBreak,
  CourierState,
  DispatchJob,
  DispatchOffer,
  DispatchSettingsVersion,
  FraudSignal,
  ServiceSwitch,
};

/** dispatch-service entity'lari (migratsiya 1716000000309). */
export const DISPATCH_ENTITIES = [
  CourierState,
  CourierShift,
  CourierShiftBreak,
  CourierLocation,
  DispatchSettingsVersion,
  DispatchJob,
  DispatchOffer,
  ServiceSwitch,
  FraudSignal,
];

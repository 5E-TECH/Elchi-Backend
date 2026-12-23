import { CourierLocation } from './courier-location.entity';
import { CourierShiftBreak } from './courier-shift-break.entity';
import { CourierShift } from './courier-shift.entity';
import { CourierState } from './courier-state.entity';
import { DispatchJob } from './dispatch-job.entity';
import { DispatchOffer } from './dispatch-offer.entity';
import { DispatchRuntime } from './dispatch-runtime.entity';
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
  DispatchRuntime,
  DispatchSettingsVersion,
  FraudSignal,
  ServiceSwitch,
};

/** dispatch-service entity'lari (migratsiyalar 1716000000309 – 311). */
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
  DispatchRuntime,
];

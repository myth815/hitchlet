import type { DeviceSessionPorts } from "@hitchlet/device-session";
import type { SQLiteHostEnrollmentStore } from "@hitchlet/sqlite/inventory";
import type { SQLiteSystemProfiles } from "@hitchlet/sqlite/lease-monitoring";

/** Use the same enrollment and profile stores as the rest of this Controller. */
export function deviceSessionPorts(
  enrollments: SQLiteHostEnrollmentStore,
  profiles: SQLiteSystemProfiles,
): DeviceSessionPorts {
  return {
    connectDevice: enrollments.connectDevice.bind(enrollments),
    syncDevice: (id, credential, now, host, engines) =>
      enrollments.syncDevice(id, credential, now, undefined, host, engines),
    deviceSettings: profiles.deviceSettings.bind(profiles),
    recordDevice: profiles.recordDevice.bind(profiles),
  };
}

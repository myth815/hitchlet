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
    syncDevice: (id, now, host, engines, hypervRole) =>
      enrollments.syncDevice(id, now, undefined, host, engines, hypervRole),
    deviceSettings: profiles.deviceSettings.bind(profiles),
    recordDevice: profiles.recordDevice.bind(profiles),
  };
}

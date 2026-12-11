import type { PlugAdapter, PlugPort } from "@hitchlet/inventory";

/** A controlled plug with no discovery or real network access. */
export function testPlug(meter: Omit<PlugPort, "identify">): PlugAdapter {
  return {
    provider: { id: "test", name: "测试", credential: { hint: "测试凭据" } },
    validate() {},
    clients: async () => [
      {
        ...meter,
        identify: async () => ({ model: "test-meter", fingerprint: null }),
      },
    ],
  };
}

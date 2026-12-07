/**
 * Checks the fixed SSH endpoint shape used by supported images and provisioning plans.
 * @param protocols - Declared protocols.
 * @param ports - Declared port numbers.
 * @returns Whether SSH on port 22 is the only endpoint.
 */
export function hasFixedSshEndpoint(
  protocols: unknown,
  ports: unknown,
): boolean {
  return (
    Array.isArray(protocols) &&
    protocols.length === 1 &&
    protocols[0] === "ssh" &&
    Array.isArray(ports) &&
    ports.length === 1 &&
    ports[0] === 22
  );
}

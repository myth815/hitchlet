import "./architecture-badge.css";

/** Uses the same readable architecture names in the topology and catalogue. */
export function architectureLabel(architecture: string): string {
  return architecture === "amd64" ? "x86-64" : architecture.toUpperCase();
}

/** Shows the architecture as a node ribbon or an inline badge. */
export function ArchitectureBadge({
  architecture,
  corner = false,
}: {
  readonly architecture: string;
  readonly corner?: boolean;
}) {
  const label = architectureLabel(architecture);
  return (
    <span
      className={
        corner
          ? "architecture-badge resource-architecture-corner"
          : "architecture-badge"
      }
      data-architecture={architecture}
      title={corner ? undefined : label}
    >
      <span>{label}</span>
    </span>
  );
}

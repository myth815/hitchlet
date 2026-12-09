import type { ReactNode } from "react";
import "./architecture-badge.css";

/** Uses the same readable architecture names in the topology and catalogue. */
export function architectureLabel(architecture: string): string {
  return architecture === "amd64" ? "x86-64" : architecture.toUpperCase();
}

/** Shows the architecture as a node ribbon or an inline badge. */
export function ArchitectureBadge({
  architecture,
  corner = false,
  icon,
  platformLabel,
}: {
  readonly architecture: string;
  readonly corner?: boolean;
  readonly icon?: ReactNode;
  readonly platformLabel?: string;
}) {
  const label = architectureLabel(architecture);
  const accessibleLabel = platformLabel
    ? platformLabel + " / " + label
    : undefined;
  return (
    <span
      className={
        corner
          ? "architecture-badge resource-architecture-corner"
          : "architecture-badge"
      }
      data-architecture={architecture}
      title={corner ? undefined : (accessibleLabel ?? label)}
      role={accessibleLabel ? "img" : undefined}
      aria-label={accessibleLabel}
    >
      <span className={icon ? "architecture-badge-with-icon" : undefined}>
        {icon}
        {label}
      </span>
    </span>
  );
}

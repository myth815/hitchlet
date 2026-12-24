import type { ReactNode } from "react";

export function OsInformationSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="workbench-section" aria-label={title}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

export function OsFact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

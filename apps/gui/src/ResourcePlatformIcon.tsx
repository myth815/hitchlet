import type { ReactNode } from "react";
import type { osFamilyLabels } from "./resource-node-display.js";

/**
 * Renders the platform mark that accompanies a runtime node's readable label.
 * @param props - The platform represented by the node.
 * @returns The decorative platform mark.
 */
export function ResourcePlatformIcon({
  platform,
}: {
  readonly platform: keyof typeof osFamilyLabels | "docker" | "virtualization";
}): ReactNode {
  const glyphs: Readonly<Record<typeof platform, ReactNode>> = {
    windows: <path d="M2 2h9v9H2zm11 0h9v9h-9zM2 13h9v9H2zm11 0h9v9h-9z" />,
    macos: (
      <path d="M14.9 4.5c.8-.9 1.1-2 .9-3.1-1.2.1-2.3.7-3 1.5-.7.8-1.1 1.9-1 2.9 1.2.1 2.4-.5 3.1-1.3Zm4.6 13.4c-.7 1.2-1.2 2-2 3-.6.7-1.2 1.3-2.1 1.3-1.3 0-1.7-.8-3.3-.8s-2.1.8-3.4.8c-.9 0-1.5-.6-2.1-1.3C5.2 19.3 3 15.9 3 12.5c0-3.6 2.4-5.9 5-5.9 1.4 0 2.6.8 3.6.8s2.5-.9 4.2-.9c1.9 0 3.3 1 4 2-1.6 1-2.4 2.2-2.4 3.9 0 1.9 1.1 3.4 2.9 4.1-.2.5-.5 1-.8 1.4Z" />
    ),
    linux: (
      <>
        <path d="M6.6 9.6c0-4.2 1.8-7.3 5.4-7.3s5.4 3.1 5.4 7.3c0 1.6 2.1 3.4 2.9 6.5.3 1.3.1 2.4-.6 2.7-.9.3-1.5-.6-2.2-1.8.1 2.2-1.7 4.4-5.5 4.4s-5.6-2.2-5.5-4.4c-.7 1.2-1.3 2.1-2.2 1.8-.7-.3-.9-1.4-.6-2.7.8-3.1 2.9-4.9 2.9-6.5Z" />
        <path
          fill="var(--platform-icon-background)"
          d="M11.2 7.3c0 .9-.4 1.4-.9 1.4s-1-.5-1-1.4.5-1.4 1-1.4.9.5.9 1.4Zm3.5 0c0 .9-.5 1.4-1 1.4s-.9-.5-.9-1.4.4-1.4.9-1.4 1 .5 1 1.4ZM10 10l2-.8 2 .8-2 1.2-2-1.2Zm6 6c0 2.2-1.6 3.6-4 3.6S8 18.2 8 16s1.8-4 4-4 4 1.8 4 4Z"
        />
        <path d="M5.3 19.3c1.1-.5 2.5-.4 3.5.5.7.7.1 1.6-1.1 1.8l-3 .5c-1.4.2-1.9-1.1-.7-1.9l1.3-.9Zm10 2.3c-1.2-.2-1.8-1.1-1.1-1.8 1-.9 2.4-1 3.5-.5l1.3.9c1.2.8.7 2.1-.7 1.9l-3-.5Z" />
      </>
    ),
    virtualization: (
      <path
        d="M2 4h20v13H2zM8 21h8m-4-4v4M7 8l2.5 5L12 8m2 5V8l2 3 2-3v5"
        fill="none"
        stroke="currentColor"
        strokeLinejoin="round"
        strokeLinecap="round"
        strokeWidth="1.6"
      />
    ),
    docker: (
      <>
        <path d="M3 8h3v3H3zm4 0h3v3H7zm4 0h3v3h-3zm4 0h3v3h-3zm-4-4h3v3h-3Z" />
        <path d="M21.6 8.2c.6.1 1.4.4 1.9.8-.6 1.5-2.1 2.3-4 2.4-1.9 4.9-5.5 7.5-11.4 7.5-4.4 0-6.7-2.3-7-5.8 0-.6.3-1 .9-1h15.3l1.1-.3c-.4-1.2-.1-2.4.6-3.6.7.5 1.3 1.1 1.6 1.7.2-.7.5-1.2 1-1.7Z" />
      </>
    ),
  };

  return (
    <svg
      className="resource-platform-icon"
      data-platform-icon={platform}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {glyphs[platform]}
    </svg>
  );
}

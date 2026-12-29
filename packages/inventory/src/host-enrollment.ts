import { createHash } from "node:crypto";
import type { DeviceHyperVRole, HostEnrollmentAttachment } from "@hitchlet/contracts/admin";

/** An explicit Windows role observation in the enrolled host's inventory. */
export interface HyperVRoleObservation
{
    /** Conclusive state from the native role probe. */
    readonly state: Exclude<DeviceHyperVRole, "unobserved">;
    /** Controller receipt time of this observation. */
    readonly observedAtMs: number;
}

/** Registered device with any existing SSH binding needed by remote access or recovery. */
export interface HostEnrollmentRecord
{
    /** Controller-side enrollment key. */
    readonly id: string;
    /** SSH facts supplied by the initialized target. */
    readonly attachment: HostEnrollmentAttachment | null;
    /** This identity belongs to the installed device service. */
    readonly deviceService?: boolean;
    /** Latest operating system reported by the Go device service. */
    readonly platform?: "linux" | "macos" | "windows";
    /** Published machine after verification. */
    readonly machineId: string | null;
    /** Retirement of the current binding. */
    readonly retirement?: "draining" | "retired";
    /** Current protected management credential after an explicitly installed replacement. */
    readonly managementSecretRef?: string;
}

/**
 * Resolves the protected reference for a host enrollment.
 * @param id - Enrollment identity.
 * @returns Reference to the existing enrollment credential.
 */
export function hostEnrollmentSecretRef(id: string): string
{
    return "secret:" + createHash("sha256").update("host-enrollment:" + id).digest("hex").slice(0, 32);
}

/** Protected references shared by desktop setup and device retirement. */
export interface HostDesktopSecretRefs
{
    /** Password for the managed desktop. */
    readonly password: string;
    /** Current verified endpoint and binding. */
    readonly configured: string;
}

/**
 * Derive the references for a single enrollment.
 * @param enrollmentId - Stable enrollment identity.
 * @returns References owned by the enrollment.
 */
export function hostDesktopSecretRefs(enrollmentId: string): HostDesktopSecretRefs
{
    return {
        password: desktopSecretRef(enrollmentId, "password"),
        configured: desktopSecretRef(enrollmentId, "configured"),
    };
}

/**
 * Scope a secret to the enrollment and its purpose.
 * @param enrollmentId - Stable enrollment identity.
 * @param purpose - Desktop material being referenced.
 * @returns Opaque store reference.
 */
function desktopSecretRef(enrollmentId: string, purpose: keyof HostDesktopSecretRefs): string
{
    return "secret:" + createHash("sha256")
        .update("host-desktop:" + enrollmentId + ":" + purpose)
        .digest("hex")
        .slice(0, 32);
}

/**
 * Reads the dedicated host key material for an authenticated Provider connection.
 * @param serialized - Protected enrollment credential record.
 * @returns Controller private key for this enrollment.
 */
export function enrollmentManagementKey(serialized: string): string
{
    const value: unknown = JSON.parse(serialized);
    if (!value || typeof value !== "object" || !("privateKey" in value) ||
        typeof value.privateKey !== "string" || !value.privateKey)
    {
        throw new Error("Enrollment management credential is unavailable");
    }
    return value.privateKey;
}

/** Conflict or lifecycle failure of an enrollment request. */
export class HostEnrollmentError extends Error
{
    /**
     * Creates a typed request failure.
     * @param code - Stable failure code.
     */
    public constructor(public readonly code: "not_found" | "conflict")
    {
        super(code);
    }
}

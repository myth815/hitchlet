/** Roles assigned to Hitchlet principals. */
export type AccessRole = "viewer" | "consumer" | "operator" | "admin";

/**
 * Returns the credential scope ceiling for the selected role.
 * @param role - Role assigned to the original principal.
 * @returns A fresh array of scopes the role may grant.
 * @remarks Existing credentials may only be narrowed to this set.
 */
export function roleScopes(
    role: AccessRole,
): string[]
{
    if (role === "viewer")
    {
        return ["tickets:read", "images:read", "events:read"];
    }
    if (role === "operator" || role === "admin")
    {
        return [
            "tickets:read",
            "tickets:write",
            "tickets:revoke",
            "images:read",
            "events:read",
        ];
    }
    return ["tickets:read", "tickets:write", "images:read", "events:read"];
}

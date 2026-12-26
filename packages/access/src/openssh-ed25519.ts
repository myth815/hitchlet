import { randomBytes, type JsonWebKey, type KeyObject } from "node:crypto";

/** Matching public and private material for an SSH credential. */
export interface Ed25519OpenSshKey
{
    /** OpenSSH authorized_keys entry. */
    readonly publicKey: string;
    /** OpenSSH private key in PEM form. */
    readonly privateKey: string;
}

/**
 * Encodes a bounded SSH protocol length prefix.
 * @param value - Unsigned 32-bit field value.
 * @returns Four big-endian bytes.
 */
function sshLength(value: number): Buffer
{
    const bytes: Buffer = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
}

/**
 * Encodes one SSH wire-format string.
 * @param value - UTF-8 text or raw bytes.
 * @returns Length-prefixed SSH string bytes.
 */
function sshString(value: string | Buffer): Buffer
{
    const bytes: Buffer = typeof value === "string" ? Buffer.from(value) : value;
    return Buffer.concat([sshLength(bytes.length), bytes]);
}

/**
 * Encodes the original Ed25519 bytes without trimming leading zeroes.
 * @param key - Node Ed25519 private key.
 * @returns OpenSSH encoded public and private key material.
 */
export function encodeEd25519OpenSshKey(key: KeyObject): Ed25519OpenSshKey
{
    if (key.type !== "private" || key.asymmetricKeyType !== "ed25519")
    {
        throw new Error("An Ed25519 private key is required");
    }
    const jwk: JsonWebKey = key.export({ format: "jwk" });
    if (!jwk.x || !jwk.d)
    {
        throw new Error("Ed25519 key bytes are missing");
    }
    const publicBytes: Buffer = Buffer.from(jwk.x, "base64url");
    const seed: Buffer = Buffer.from(jwk.d, "base64url");
    if (publicBytes.length !== 32 || seed.length !== 32)
    {
        throw new Error("Ed25519 keys require 32-byte public and seed values");
    }
    const publicBlob: Buffer = Buffer.concat([
        sshString("ssh-ed25519"),
        sshString(publicBytes),
    ]);
    const check: Buffer = randomBytes(4);
    const privateBlock: Buffer = Buffer.concat([
        check,
        check,
        publicBlob,
        sshString(Buffer.concat([seed, publicBytes])),
        sshString("hitchlet"),
    ]);
    const padding: Buffer = Buffer.alloc(8 - (privateBlock.length % 8));
    for (let index: number = 0; index < padding.length; index++)
    {
        padding[index] = index + 1;
    }
    const envelope: Buffer = Buffer.concat([
        Buffer.from("openssh-key-v1\0"),
        sshString("none"),
        sshString("none"),
        sshString(""),
        sshLength(1),
        sshString(publicBlob),
        sshString(Buffer.concat([privateBlock, padding])),
    ]);
    const encodedLines: string[] = envelope.toString("base64").match(/.{1,70}/gu) ?? [];
    return {
        privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${encodedLines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
        publicKey: `ssh-ed25519 ${publicBlob.toString("base64")} hitchlet`,
    };
}

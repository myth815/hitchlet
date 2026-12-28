import "reflect-metadata";
import {
  BasicConstraintsExtension,
  AuthorityKeyIdentifierExtension,
  SubjectKeyIdentifierExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsagesExtension,
  KeyUsageFlags,
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509Certificate,
  X509CertificateGenerator,
  PublicKey,
} from "@peculiar/x509";
import {
  createHash,
  createPrivateKey,
  X509Certificate as PeerCertificate,
} from "node:crypto";
import { isIP } from "node:net";
import type { SecretStore } from "@hitchlet/identity/secrets";
import {
  DeviceCertificateRequestSchema,
  DeviceTrustStateSchema,
  type DeviceTrustMaterial,
  type DeviceTrustState,
} from "@hitchlet/contracts/internal";
import type { DeviceChannels } from "./channels.js";
import { z } from "zod";

const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const day = 86_400_000;
const savedIdentity = z
  .object({ certificate: z.string(), key: z.string() })
  .strict();

export function deviceKeyBinding(
  certificate: PeerCertificate | string,
): string {
  const peer =
    typeof certificate === "string"
      ? new PeerCertificate(certificate)
      : certificate;
  const key = peer.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(key).digest("base64url");
}

export function managedDeviceHash(identity: string, binding: string): string {
  return createHash("sha256")
    .update("device-tls:" + identity + ":" + binding)
    .digest("hex");
}

function keyPair() {
  return crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
}

function reference(installationId: string, purpose: string): string {
  const id = createHash("sha256")
    .update("hitchlet/device/" + purpose + "/" + installationId)
    .digest("hex");
  return "secret:" + id.slice(0, 32);
}

/** The signing key stays in the installation's existing encrypted secret store. */
export class DeviceAuthority {
  private readonly updates = new Map<string, Promise<void>>();
  private readonly authority: string;
  private readonly keyID: string;
  private constructor(
    private readonly installationId: string,
    private readonly root: X509Certificate,
    private readonly signingKey: CryptoKey,
  ) {
    this.authority = createHash("sha256")
      .update(new Uint8Array(root.rawData))
      .digest("hex");
    this.keyID = createHash("sha256")
      .update(new Uint8Array(root.publicKey.rawData))
      .digest("hex");
  }

  static forInstallation(
    installationId: () => Promise<string>,
    store: () => Promise<SecretStore>,
  ) {
    let authority: Promise<DeviceAuthority> | undefined;
    let refreshAt = 0;
    return () => {
      if (Date.now() >= refreshAt) authority = undefined;
      if (authority) return authority;
      refreshAt = Infinity;
      authority = installationId()
        .then(async (id) => DeviceAuthority.open(id, await store()))
        .then((issuer) => {
          refreshAt = issuer.root.notAfter.getTime() - 180 * day;
          return issuer;
        })
        .catch((error) => {
          authority = undefined;
          throw error;
        });
      return authority;
    };
  }

  static async open(
    installationId: string,
    store: Pick<SecretStore, "get" | "getOrCreate">,
  ) {
    const ref = reference(installationId, "authority");
    let value: string;
    try {
      value = await store.get(ref);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const keys = await keyPair();
      const certificate = await X509CertificateGenerator.createSelfSigned({
        name: "CN=Hitchlet " + installationId,
        keys,
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 3650 * day),
        extensions: [
          new BasicConstraintsExtension(true, 0, true),
          new SubjectKeyIdentifierExtension(
            createHash("sha256")
              .update(
                Buffer.from(
                  await crypto.subtle.exportKey("spki", keys.publicKey),
                ),
              )
              .digest("hex"),
          ),
          new KeyUsagesExtension(KeyUsageFlags.keyCertSign, true),
        ],
      });
      const key = Buffer.from(
        await crypto.subtle.exportKey("pkcs8", keys.privateKey),
      ).toString("base64");
      value = await store.getOrCreate(ref, () =>
        JSON.stringify({ certificate: certificate.toString("pem"), key }),
      );
    }
    const saved = savedIdentity.parse(JSON.parse(value));
    let root = new X509Certificate(saved.certificate);
    const privateKey = createPrivateKey({
      key: Buffer.from(saved.key, "base64"),
      format: "der",
      type: "pkcs8",
    });
    const certificate = new PeerCertificate(saved.certificate);
    if (
      !certificate.ca ||
      !certificate.checkPrivateKey(privateKey) ||
      certificate.subject !== "CN=Hitchlet " + installationId
    )
      throw new Error("Invalid installation authority");
    const signingKey = await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(saved.key, "base64"),
      algorithm,
      false,
      ["sign"],
    );
    // Re-issue the installation anchor before leaf validity could overlap its
    // expiry. The stable signing key lets the old and new anchors verify the
    // same sessions while each connected service adopts the new certificate.
    while (root.notAfter.getTime() <= Date.now() + 180 * day) {
      const version = reference(
        installationId,
        "authority/" + root.notAfter.getTime(),
      );
      let renewed: string;
      try {
        renewed = await store.get(version);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const next = await X509CertificateGenerator.create({
          subject: root.subject,
          issuer: root.issuer,
          publicKey: root.publicKey,
          signingKey,
          notBefore: new Date(Date.now() - 60_000),
          notAfter: new Date(Date.now() + 3650 * day),
          extensions: root.extensions,
        });
        renewed = await store.getOrCreate(version, () => next.toString("pem"));
      }
      const next = new X509Certificate(renewed);
      if (
        next.notAfter <= root.notAfter ||
        !new PeerCertificate(renewed).checkPrivateKey(privateKey)
      )
        throw new Error("Invalid renewed installation authority");
      root = next;
    }
    return new DeviceAuthority(installationId, root, signingKey);
  }

  private async issue(
    name: string,
    publicKey: PublicKey | CryptoKey,
    host?: string,
  ) {
    const certificate = await X509CertificateGenerator.create({
      issuer: this.root.subject,
      subject: "CN=" + name,
      publicKey,
      signingKey: this.signingKey,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(
        Math.min(Date.now() + 90 * day, this.root.notAfter.getTime()),
      ),
      extensions: [
        new BasicConstraintsExtension(false, undefined, true),
        new AuthorityKeyIdentifierExtension(this.keyID),
        new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
        new ExtendedKeyUsageExtension([
          host ? ExtendedKeyUsage.serverAuth : ExtendedKeyUsage.clientAuth,
        ]),
        ...(host
          ? [
              new SubjectAlternativeNameExtension([
                { type: isIP(host) ? "ip" : "dns", value: host },
              ]),
            ]
          : []),
      ],
    });
    return certificate.toString("pem");
  }

  /** Use only the enrolled identity and dial address. A CSR cannot choose its role or SAN. */
  async device(
    {
      identity,
      request,
    }: ReturnType<typeof DeviceCertificateRequestSchema.parse>,
    host?: string,
  ): Promise<DeviceTrustMaterial> {
    if (identity === this.installationId)
      throw new Error("Controller identity is reserved");
    const csr = new Pkcs10CertificateRequest(request);
    if (!(await csr.verify()))
      throw new Error("Invalid device certificate request");
    return {
      installationId: this.installationId,
      ca: this.root.toString("pem"),
      certificate: await this.issue(identity, csr.publicKey, host),
    };
  }

  /** A verified connection already proves possession of the enrolled key. Its
   * original identity is sufficient for renewal; no second challenge or login. */
  renew(
    channels: DeviceChannels,
    enrollmentId: string,
    peer: PeerCertificate,
    state: DeviceTrustState,
    host?: string,
    managementOrigin?: string,
  ): Promise<void> {
    if (
      state.authority === this.authority &&
      state.expiresAtMs > Date.now() + 30 * day
    )
      return Promise.resolve();
    const existing = this.updates.get(enrollmentId);
    if (existing) return existing;
    const updating = (async () => {
      const identity = z.uuid().parse(peer.subject.replace(/^CN=/, ""));
      const publicKey = new PublicKey(
        peer.publicKey.export({ type: "spki", format: "der" }),
      );
      const certificate = await this.issue(identity, publicKey, host);
      const material = {
        installationId: this.installationId,
        ca: this.root.toString("pem"),
        certificate,
        managementOrigin,
      };
      const receipt = await channels.call(
        enrollmentId,
        (id) => ({ type: "device.trust", id }),
        AbortSignal.timeout(25_000),
        {
          request: material,
          maxBytes: 1024,
          decode: (data) => DeviceTrustStateSchema.parse(data),
        },
      );
      if (
        receipt.authority !== this.authority ||
        receipt.expiresAtMs !==
          new PeerCertificate(certificate).validToDate.getTime()
      )
        throw new Error("Device trust update was not applied");
    })().finally(() => this.updates.delete(enrollmentId));
    this.updates.set(enrollmentId, updating);
    return updating;
  }

  private readonly identities = new Map<
    string,
    { refreshAt: number; tls: ReturnType<DeviceAuthority["issueController"]> }
  >();

  refreshAfter(host: string): number {
    const refresh = Math.min(
      this.root.notAfter.getTime() - 180 * day,
      this.identities.get(host)?.refreshAt ?? 0,
    );
    return Math.max(0, refresh - Date.now());
  }

  controller(host?: string) {
    const name = host ?? "";
    const current = this.identities.get(name);
    if (current && current.refreshAt > Date.now()) return current.tls;
    const tls = this.issueController(host).catch((error) => {
      this.identities.delete(name);
      throw error;
    });
    this.identities.set(name, { refreshAt: Date.now() + 60 * day, tls });
    return tls;
  }

  private async issueController(host?: string) {
    const keys = await keyPair();
    const cert = await this.issue(this.installationId, keys.publicKey, host);
    const key = createPrivateKey({
      key: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
      format: "der",
      type: "pkcs8",
    });
    return {
      ca: this.root.toString("pem"),
      cert,
      key: key.export({ format: "pem", type: "pkcs8" }).toString(),
    };
  }
}

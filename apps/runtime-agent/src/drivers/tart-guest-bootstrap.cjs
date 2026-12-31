const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const MARKER_NAME = "guest-bootstrap-prepared.json";
const SERVICE_PREFIX = "com.hitchlet.sshd.";
const ACCOUNT = "admin";

function runGuestBootstrap(input, overrides) {
  const deps = overrides || defaultDependencies();
  const request = validateRequest(input);
  const linux = deps.platform === "linux";
  requirePreparedGuest(deps);

  const clientBlob = decodePublicKey(request.clientPublicKey);
  if (
    fingerprint(clientBlob) !==
    request.clientPublicKeyFingerprint
      .replace(/^SHA256:/, "")
      .replace(/=+$/, "")
  )
    fail("client_key_fingerprint_mismatch");

  if (request.projectVolumeId)
    ensureProjectMount(deps, request.projectVolumeId);

  const allocationHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        request.identity.installationId,
        request.identity.runtimeIdentityId,
        request.identity.connectionRevisionId,
        request.identity.allocationId,
        request.identity.generation,
        request.identity.purpose,
      ]),
    )
    .digest("hex");
  const requestHash = crypto
    .createHash("sha256")
    .update(canonical(request))
    .digest("hex");
  const stateDirectory = path.join(deps.root, "allocations", allocationHash);
  const statePath = path.join(stateDirectory, "bootstrap.json");
  const expectedServiceLabel =
    (linux ? "hitchlet-sshd-" : SERVICE_PREFIX) + allocationHash.slice(0, 24);
  const expectedConfigPath = path.join(stateDirectory, "sshd_config");
  const publicKeysDirectory =
    deps.publicKeysRoot || "/var/db/hitchlet-ssh-authorized-keys";
  const publicAllocationDirectory = path.join(
    publicKeysDirectory,
    allocationHash,
  );
  const authorizedKeysPath = path.join(
    publicAllocationDirectory,
    "authorized_keys",
  );
  const expectedServicePath = linux
    ? path.join(
        deps.systemdDirectory || "/etc/systemd/system",
        expectedServiceLabel + ".service",
      )
    : path.join(
        deps.launchdDirectory || "/Library/LaunchDaemons",
        expectedServiceLabel + ".plist",
      );
  deps.mkdir(path.dirname(stateDirectory), 0o700);
  assertRootDirectory(
    deps,
    path.dirname(stateDirectory),
    "guest_state_directory_invalid",
  );
  deps.mkdir(stateDirectory, 0o700);
  assertRootDirectory(deps, stateDirectory, "guest_state_directory_invalid");
  const accountUid = deps.run("/usr/bin/id", ["-u", ACCOUNT]).stdout.trim();
  if (!/^\d+$/.test(accountUid) || accountUid === "0")
    fail("guest_account_unavailable");

  let state = readJson(deps, statePath);
  if (state) {
    if (
      state.version !== 1 ||
      canonical(state.identity) !== canonical(request.identity) ||
      state.nonce !== request.nonce ||
      state.requestHash !== requestHash ||
      !["preparing", "applied"].includes(state.state) ||
      state.serviceLabel !== expectedServiceLabel ||
      state.stateDirectory !== stateDirectory ||
      state.configPath !== expectedConfigPath ||
      state.authorizedKeysPath !== authorizedKeysPath ||
      (state.servicePath || state.plistPath) !== expectedServicePath
    )
      fail("guest_allocation_already_bootstrapped");
    if (
      state.state === "applied" &&
      !validStoredReceipt(state.receipt, request)
    )
      fail("guest_bootstrap_receipt_invalid");
  } else {
    state = {
      version: 1,
      identity: request.identity,
      nonce: request.nonce,
      requestHash: requestHash,
      state: "preparing",
      serviceLabel: expectedServiceLabel,
      stateDirectory: stateDirectory,
      configPath: expectedConfigPath,
      authorizedKeysPath: authorizedKeysPath,
      ...(linux
        ? { servicePath: expectedServicePath }
        : { plistPath: expectedServicePath }),
    };
    writeJsonAtomic(deps, statePath, state);
  }

  const hostKeyPath = path.join(stateDirectory, "ssh_host_ed25519_key");
  const hostPublicKeyPath = hostKeyPath + ".pub";
  const privateFacts = deps.lstat(hostKeyPath);
  const publicFacts = deps.lstat(hostPublicKeyPath);
  const hasPrivate = !!privateFacts;
  const hasPublic = !!publicFacts;
  if (hasPrivate !== hasPublic) fail("guest_host_key_state_incomplete");
  if (!hasPrivate) {
    ensurePortAvailable(deps, state.serviceLabel);
    deps.run("/usr/bin/ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "hitchlet:" + allocationHash,
      "-f",
      hostKeyPath,
    ]);
    deps.chmod(hostKeyPath, 0o600);
    deps.chmod(hostPublicKeyPath, 0o644);
  }
  assertRootFile(deps, hostKeyPath, true);
  assertRootFile(deps, hostPublicKeyPath, false);
  // ssh-keygen writes outside writeAtomic. Flush both files before the service
  // can start, including retries after an interrupted preparation.
  if (state.state === "preparing") {
    deps.syncPath(hostKeyPath);
    deps.syncPath(hostPublicKeyPath);
    deps.syncPath(stateDirectory);
  }
  const hostPublicKey = deps
    .readText(hostPublicKeyPath)
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  const hostFingerprint = fingerprint(decodePublicKey(hostPublicKey));
  const authorizedKey =
    request.clientPublicKey.split(/\s+/).slice(0, 2).join(" ") + "\n";
  ensurePublicDirectory(deps, publicKeysDirectory);
  ensurePublicDirectory(deps, publicAllocationDirectory);
  writeOwnedPublicKey(deps, authorizedKeysPath, authorizedKey);

  const sshdConfig = [
    "Port 22",
    "AddressFamily inet",
    "ListenAddress 0.0.0.0",
    "HostKey " + hostKeyPath,
    "PidFile " + path.join(stateDirectory, "sshd.pid"),
    "AuthorizedKeysFile " + authorizedKeysPath,
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "ChallengeResponseAuthentication no",
    "PubkeyAuthentication yes",
    "AuthenticationMethods publickey",
    "PermitRootLogin no",
    "AllowTcpForwarding no",
    "X11Forwarding no",
    "PermitTunnel no",
    "AllowUsers " + ACCOUNT,
    "Subsystem sftp internal-sftp",
    "UsePAM yes",
    "StrictModes yes",
    "",
  ].join("\n");
  writeOwnedText(deps, state.configPath, sshdConfig, 0o600);

  const service = linux
    ? systemdUnit(state.configPath)
    : launchdPlist(state.serviceLabel, state.configPath, stateDirectory);
  writeOwnedText(deps, expectedServicePath, service, 0o644);
  if (linux) {
    const runtimeDirectory = deps.sshRuntimeDirectory || "/run/sshd";
    ensurePublicDirectory(deps, runtimeDirectory);
  }
  deps.run("/usr/sbin/sshd", ["-t", "-f", state.configPath]);
  ensureService(
    deps,
    state.serviceLabel,
    expectedServicePath,
    state.configPath,
  );

  if (state.state === "applied") {
    if (
      state.receipt.hostPublicKey !== hostPublicKey ||
      state.receipt.hostKeyFingerprint !== "SHA256:" + hostFingerprint
    )
      fail("guest_bootstrap_receipt_invalid");
    return state.receipt;
  }

  const receipt = {
    status: "applied",
    identity: request.identity,
    nonce: request.nonce,
    account: request.account,
    clientPublicKeyFingerprint: request.clientPublicKeyFingerprint,
    hostPublicKey: hostPublicKey,
    hostKeyFingerprint: "SHA256:" + hostFingerprint,
    ...(request.projectVolumeId
      ? { projectVolumeId: request.projectVolumeId }
      : {}),
    networkEvidenceReference: request.networkEvidence.reference,
    networkEvidenceExpiresAt: request.networkEvidence.expiresAt,
    observedAt: deps.now().toISOString(),
  };
  writeJsonAtomic(
    deps,
    statePath,
    Object.assign({}, state, { state: "applied", receipt: receipt }),
  );
  return receipt;
}

function requirePreparedGuest(deps) {
  if (!["darwin", "linux"].includes(deps.platform) || deps.arch !== "arm64")
    fail("guest_platform_unsupported");
  if (Number(String(deps.nodeVersion).replace(/^v/, "").split(".")[0]) !== 24)
    fail("guest_node24_required");
  if (deps.uid !== 0) fail("guest_root_required");

  const prepared = readJson(deps, path.join(deps.root, MARKER_NAME));
  if (
    !prepared ||
    prepared.version !== 1 ||
    prepared.guestOS !== (deps.platform === "linux" ? "linux" : "macos") ||
    prepared.guestArch !== "arm64" ||
    prepared.nodeMajor !== 24 ||
    prepared.defaultSshDisabled !== true ||
    prepared.sshPort !== 22
  )
    fail("guest_template_not_prepared");
  assertRootDirectory(deps, deps.root, "guest_root_directory_invalid");
  assertRootFile(deps, path.join(deps.root, MARKER_NAME), true);
}

function ensureProjectMount(deps, volumeId) {
  if (deps.platform !== "darwin") fail("guest_project_platform_unsupported");
  const mountPath = "/Volumes/HitchletProject";
  const diskutil = "/usr/sbin/diskutil";
  const projectInfo = () =>
    deps.run(diskutil, ["info", "-plist", volumeId]).stdout;
  const field = (xml, name) =>
    new RegExp("<key>" + name + "</key>\\s*<string>([^<]+)</string>").exec(
      xml,
    )?.[1];
  let info = projectInfo();
  if (field(info, "VolumeUUID")?.toLowerCase() !== volumeId.toLowerCase())
    fail("guest_project_volume_unconfirmed");
  const current = field(info, "MountPoint");
  if (!current) {
    deps.run(diskutil, ["mount", volumeId]);
    info = projectInfo();
  }
  if (field(info, "MountPoint") !== mountPath)
    fail("guest_project_mount_path_mismatch");
  const prove = deps
    .run("/usr/bin/sudo", [
      "-n",
      "-u",
      ACCOUNT,
      "/usr/bin/mktemp",
      mountPath + "/.hitchlet-write.XXXXXXXX",
    ])
    .stdout.trim();
  if (
    !prove.startsWith(mountPath + "/.hitchlet-write.") ||
    prove.slice(mountPath.length + 1).includes("/")
  )
    fail("guest_project_write_probe_invalid");
  deps.run("/usr/bin/sudo", ["-n", "-u", ACCOUNT, "/bin/rm", "--", prove]);
}

/** Fixed GuestAgent commands for prepared images and Runtime-created blank disks. */
function runGuestCheckout(input, overrides) {
  const deps = overrides || defaultDependencies();
  requirePreparedGuest(deps);
  const { action, challenge, slots, retireOwner, canary } = input;
  if (
    !["mount", "quiesce", "probe"].includes(action) ||
    !/^[a-f0-9-]{36}$/.test(challenge) ||
    !Array.isArray(slots) ||
    (action === "probe"
      ? !canary ||
        !validWorkspaceUUID(canary.key) ||
        (canary.expected !== null && !validWorkspaceUUID(canary.expected)) ||
        (canary.write !== undefined && !validWorkspaceUUID(canary.write))
      : canary !== undefined) ||
    (retireOwner !== undefined &&
      (action !== "quiesce" || !/^[a-f0-9]{64}$/.test(retireOwner)))
  )
    fail("guest_checkout_request_invalid");
  const mountRoot =
    deps.platform === "linux"
      ? "/mnt/hitchlet-workspaces"
      : "/Volumes/HitchletWorkspaces";
  const slotIds = new Set();
  const sourceTokens = new Set();
  for (const { slotId, volumeId, blank } of slots) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(slotId) ||
      slotIds.has(slotId.toLowerCase()) ||
      sourceTokens.has(blank?.token ?? volumeId) ||
      (blank
        ? action !== "mount" ||
          volumeId !== undefined ||
          !validWorkspaceUUID(blank.token) ||
          !Number.isSafeInteger(blank.bytes) ||
          blank.bytes < 4096 ||
          blank.bytes % 4096 !== 0
        : !validWorkspaceUUID(volumeId))
    )
      fail("guest_checkout_slot_invalid");
    slotIds.add(slotId.toLowerCase());
    sourceTokens.add(blank?.token ?? volumeId);
  }
  if (retireOwner) retireGuestAccess(deps, retireOwner);
  if (action === "mount" && slots.length)
    ensurePublicDirectory(deps, mountRoot);
  const mounted = slots.map(({ slotId, volumeId, blank }) => ({
    slotId,
    volumeId: blank ? initializeGuestWorkspace(deps, slotId, blank) : volumeId,
    blank,
  }));
  if (new Set(mounted.map(({ volumeId }) => volumeId)).size !== mounted.length)
    fail("guest_checkout_volume_duplicated");
  for (const { slotId, volumeId, blank } of mounted) {
    const target = path.join(mountRoot, slotId);
    const volume =
      deps.platform === "linux"
        ? linuxWorkspaceVolume(deps, volumeId)
        : macWorkspaceVolume(deps, volumeId);
    const observed = volume.mount();
    if (action === "mount") {
      if (observed && observed !== target) {
        // Disk Arbitration can auto-mount a newly attached macOS volume by label.
        if (deps.platform !== "darwin" || path.dirname(observed) !== "/Volumes")
          fail("guest_checkout_volume_already_mounted");
        volume.unmount();
      }
      if (observed !== target) {
        ensurePublicDirectory(deps, target);
        volume.attach(target);
      }
      if (volume.mount() !== target) fail("guest_checkout_mount_unconfirmed");
      if (blank)
        deps.run(
          deps.platform === "linux" ? "/usr/bin/chown" : "/usr/sbin/chown",
          [ACCOUNT, target],
        );
      verifyWorkspaceWrite(deps, target, challenge);
    } else if (action === "probe") {
      if (observed !== target) fail("guest_checkout_mount_unconfirmed");
      probeCheckoutCanary(deps, target, slotId, canary);
    } else if (observed && observed !== target) {
      fail("guest_checkout_mount_changed");
    }
  }
  if (action === "probe")
    probeCheckoutCanary(
      deps,
      deps.platform === "linux" ? "/home/admin" : "/Users/admin",
      "system",
      canary,
    );
  if (action !== "mount") deps.run("/bin/sync", []);
  return {
    challenge,
    slots: mounted.map(({ slotId, volumeId }) => ({ slotId, volumeId })),
    ...(action === "probe" && { canaryVerified: true }),
  };
}

function probeCheckoutCanary(deps, directory, label, canary) {
  const runtime =
    deps.platform === "linux"
      ? "/usr/local/bin/node"
      : "/opt/homebrew/bin/node";
  const program = `
    const fs = require("node:fs");
    const { O_RDONLY, O_NOFOLLOW, O_WRONLY, O_CREAT, O_EXCL, O_TRUNC } = fs.constants;
    const [file, expected, next] = process.argv.slice(1);
    const read = () => {
      let fd;
      try {
        fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || info.size > 256) throw Error();
        return fs.readFileSync(fd, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return "";
        throw error;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    if (read() !== expected) throw Error();
    if (next) {
      const fd = fs.openSync(file, O_NOFOLLOW | O_WRONLY | (expected ? O_TRUNC : O_CREAT | O_EXCL), 0o600);
      try {
        fs.writeFileSync(fd, next);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (read() !== next) throw Error();
    }
  `;
  deps.run("/usr/bin/sudo", [
    "-n",
    "-u",
    ACCOUNT,
    runtime,
    "-e",
    program,
    path.join(directory, ".hitchlet-checkout-proof-" + canary.key),
    canary.expected ? canary.expected + ":" + label : "",
    canary.write ? canary.write + ":" + label : "",
  ]);
}

function validWorkspaceUUID(value) {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
  );
}

function initializeGuestWorkspace(deps, slotId, blank) {
  const directory = path.join(deps.root, "workspace-volumes");
  deps.mkdir(directory, 0o700);
  assertRootDirectory(
    deps,
    directory,
    "guest_checkout_workspace_registry_invalid",
  );
  const receiptPath = path.join(directory, blank.token + ".json");
  const saved = readJson(deps, receiptPath);
  if (saved) {
    if (
      saved.slotId !== slotId ||
      saved.bytes !== blank.bytes ||
      !validWorkspaceUUID(saved.volumeId)
    )
      fail("guest_checkout_blank_binding_changed");
    return saved.volumeId;
  }

  const linux = deps.platform === "linux";
  // Replay after mkfs can identify its filesystem by the same unique UUID.
  const linuxVolume = linux
    ? deps.tryRun("/usr/sbin/blkid", [
        "-c",
        "/dev/null",
        "-t",
        "UUID=" + blank.token,
        "-o",
        "device",
      ])
    : undefined;
  let volumeId;
  if (linuxVolume?.status === 0) {
    if (!/^\/dev\/vd[a-z]+$/.test(linuxVolume.stdout.trim()))
      fail("guest_checkout_blank_volume_unconfirmed");
    volumeId = blank.token;
  } else {
    const disk = blankWorkspaceDevice(deps, blank);
    if (linux) {
      const layout = deps
        .run("/usr/bin/lsblk", ["-n", "-r", "-o", "TYPE,MOUNTPOINTS", disk])
        .stdout.trim();
      const probe = deps.tryRun("/usr/sbin/blkid", [
        "-p",
        "-c",
        "/dev/null",
        disk,
      ]);
      if (layout !== "disk" || probe.status !== 2)
        fail("guest_checkout_blank_disk_in_use");
      deps.run("/usr/sbin/mkfs.ext4", ["-F", "-U", blank.token, disk]);
      volumeId = blank.token;
    } else {
      const diskutil = "/usr/sbin/diskutil";
      const label = "Hitchlet-" + blank.token.replaceAll("-", "");
      const target = "/Volumes/" + label;
      if (deps.lstat(target)) fail("guest_checkout_blank_mount_collision");
      deps.run(diskutil, ["eraseDisk", "APFS", label, "GPT", disk]);
      const info = deps.run(diskutil, ["info", "-plist", target]).stdout;
      volumeId = plistField(info, "VolumeUUID")?.toLowerCase();
      if (!validWorkspaceUUID(volumeId))
        fail("guest_checkout_blank_volume_unconfirmed");
    }
  }
  writeJsonAtomic(deps, receiptPath, { slotId, bytes: blank.bytes, volumeId });
  return volumeId;
}

function blankWorkspaceDevice(deps, blank) {
  let devices;
  if (deps.platform === "linux") {
    const inventory = deps.run("/usr/bin/lsblk", [
      "-b",
      "-d",
      "-n",
      "-r",
      "-o",
      "NAME,SIZE,TYPE",
    ]).stdout;
    devices = inventory.split(/\r?\n/).flatMap((line) => {
      const match = /^(vd[a-z]+)\s+(\d+)\s+disk$/.exec(line.trim());
      return match && Number(match[2]) === blank.bytes
        ? ["/dev/" + match[1]]
        : [];
    });
  } else {
    const diskutil = "/usr/sbin/diskutil";
    const inventory = deps.run(diskutil, ["list", "-plist"]).stdout;
    const whole =
      /<key>WholeDisks<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
        inventory,
      )?.[1] ?? "";
    devices = [...whole.matchAll(/<string>(disk\d+)<\/string>/g)].map(
      ([, disk]) => "/dev/" + disk,
    );
  }
  const marker = Buffer.alloc(4096);
  marker.write("HITCHLET-BLANK-WORKSPACE\n" + blank.token + "\n", "utf8");
  const matches = devices.filter((device) =>
    deps.readDiskHeader(device)?.equals(marker),
  );
  if (matches.length !== 1) fail("guest_checkout_blank_disk_unconfirmed");
  const disk = matches[0];
  if (deps.platform === "darwin") {
    const info = deps.run("/usr/sbin/diskutil", [
      "info",
      "-plist",
      disk,
    ]).stdout;
    const size =
      /<key>(?:TotalSize|Size)<\/key>\s*<integer>(\d+)<\/integer>/.exec(
        info,
      )?.[1];
    if (
      Number(size) !== blank.bytes ||
      !/<key>Whole<\/key>\s*<true\s*\/>/.test(info)
    )
      fail("guest_checkout_blank_disk_geometry_changed");
  }
  return disk;
}

function macWorkspaceVolume(deps, volumeId) {
  const diskutil = "/usr/sbin/diskutil";
  return {
    mount() {
      const xml = deps.run(diskutil, ["info", "-plist", volumeId]).stdout;
      if (plistField(xml, "VolumeUUID")?.toLowerCase() !== volumeId)
        fail("guest_checkout_volume_unconfirmed");
      return plistField(xml, "MountPoint");
    },
    attach: (target) =>
      deps.run(diskutil, ["mount", "-mountPoint", target, volumeId]),
    unmount: () => deps.run(diskutil, ["unmount", volumeId]),
  };
}

function plistField(xml, name) {
  return new RegExp("<key>" + name + "</key>\\s*<string>([^<]+)</string>").exec(
    xml,
  )?.[1];
}

function linuxWorkspaceVolume(deps, volumeId) {
  const device = deps
    .run("/usr/sbin/blkid", [
      "-c",
      "/dev/null",
      "-t",
      "UUID=" + volumeId,
      "-o",
      "device",
    ])
    .stdout.trim();
  if (!/^\/dev\/[A-Za-z0-9/_-]+$/.test(device))
    fail("guest_checkout_volume_unconfirmed");
  return {
    mount() {
      const result = deps.tryRun("/usr/bin/findmnt", [
        "-n",
        "-r",
        "-o",
        "TARGET",
        "--source",
        device,
      ]);
      if (result.status === 1 && !result.stdout.trim()) return undefined;
      if (result.status !== 0) fail("guest_checkout_mount_unconfirmed");
      return result.stdout.trim();
    },
    attach: (target) => deps.run("/usr/bin/mount", [device, target]),
    unmount: () => deps.run("/usr/bin/umount", [device]),
  };
}

function verifyWorkspaceWrite(deps, directory, challenge) {
  const asAccount = (...args) =>
    deps.run("/usr/bin/sudo", ["-n", "-u", ACCOUNT, ...args]);
  const file = asAccount(
    "/usr/bin/mktemp",
    directory + "/.hitchlet-checkout.XXXXXXXX",
  ).stdout.trim();
  if (
    path.dirname(file) !== directory ||
    !path.basename(file).startsWith(".hitchlet-checkout.")
  )
    fail("guest_checkout_probe_path_changed");
  try {
    const node =
      deps.platform === "linux"
        ? "/usr/local/bin/node"
        : "/opt/homebrew/bin/node";
    const program =
      'const fs=require("node:fs");const [file,value]=process.argv.slice(1);fs.writeFileSync(file,value,{flush:true});process.stdout.write(fs.readFileSync(file));';
    if (asAccount(node, "-e", program, file, challenge).stdout !== challenge)
      fail("guest_checkout_write_readback_failed");
  } finally {
    asAccount("/bin/rm", "--", file);
  }
}

function retireGuestAccess(deps, owner) {
  const linux = deps.platform === "linux";
  const label =
    (linux ? "hitchlet-sshd-" : SERVICE_PREFIX) + owner.slice(0, 24);
  const directory = path.join(deps.root, "allocations", owner);
  const config = path.join(directory, "sshd_config");
  const service = linux
    ? path.join(deps.systemdDirectory, label + ".service")
    : path.join(deps.launchdDirectory, label + ".plist");
  const keys = path.join(deps.publicKeysRoot, owner, "authorized_keys");
  const unit = label + ".service";
  if (deps.lstat(service)) {
    assertRootFile(deps, service, false);
    const expected = linux
      ? systemdUnit(config)
      : launchdPlist(label, config, directory);
    if (deps.readText(service) !== expected)
      fail("guest_checkout_access_binding_changed");
    if (linux) deps.run("/usr/bin/systemctl", ["disable", "--now", unit]);
    else if (
      deps.tryRun("/bin/launchctl", ["print", "system/" + label]).status === 0
    )
      deps.run("/bin/launchctl", ["bootout", "system/" + label]);
    deps.unlink(service);
  }
  const active = linux
    ? deps.tryRun("/usr/bin/systemctl", ["is-active", "--quiet", unit])
    : deps.tryRun("/bin/launchctl", ["print", "system/" + label]);
  if (active.status === 0 || active.status < 0)
    fail("guest_checkout_access_still_active");
  ensurePortAvailable(deps, label);
  if (deps.lstat(keys)) {
    assertPublicDirectory(deps, path.dirname(keys));
    assertRootFile(deps, keys, false);
    deps.unlink(keys);
  }
}

function validStoredReceipt(receipt, request) {
  return (
    !!receipt &&
    receipt.status === "applied" &&
    canonical(receipt.identity) === canonical(request.identity) &&
    receipt.nonce === request.nonce &&
    receipt.account === ACCOUNT &&
    receipt.projectVolumeId === request.projectVolumeId &&
    receipt.clientPublicKeyFingerprint === request.clientPublicKeyFingerprint &&
    receipt.networkEvidenceReference === request.networkEvidence.reference &&
    receipt.networkEvidenceExpiresAt === request.networkEvidence.expiresAt &&
    Number.isFinite(Date.parse(receipt.observedAt))
  );
}

function ensureService(deps, label, plistPath, configPath) {
  if (deps.platform === "linux") {
    const unit = label + ".service";
    if (
      deps.tryRun("/usr/bin/systemctl", ["is-active", "--quiet", unit])
        .status === 0
    )
      return;
    ensurePortAvailable(deps, label);
    deps.run("/usr/sbin/sshd", ["-t", "-f", configPath]);
    deps.run("/usr/bin/systemctl", ["daemon-reload"]);
    deps.run("/usr/bin/systemctl", ["enable", "--now", unit]);
    if (
      deps.tryRun("/usr/bin/systemctl", ["is-active", "--quiet", unit])
        .status !== 0
    )
      fail("guest_sshd_launch_unverified");
    return;
  }
  const loaded = deps.tryRun("/bin/launchctl", ["print", "system/" + label]);
  if (loaded.status === 0) return;
  ensurePortAvailable(deps, label);
  deps.run("/usr/sbin/sshd", ["-t", "-f", configPath]);
  deps.run("/bin/launchctl", ["bootstrap", "system", plistPath]);
  if (deps.tryRun("/bin/launchctl", ["print", "system/" + label]).status !== 0)
    fail("guest_sshd_launch_unverified");
}

function ensurePortAvailable(deps, label) {
  if (deps.platform === "linux") {
    if (
      deps.tryRun("/usr/bin/systemctl", [
        "is-active",
        "--quiet",
        label + ".service",
      ]).status === 0
    )
      return;
    const result = deps.tryRun("/usr/bin/ss", ["-H", "-ltn", "sport = :22"]);
    if (result.status !== 0) fail("guest_ssh_port_check_unknown");
    if (result.stdout.trim()) fail("guest_ssh_port_22_in_use");
    return;
  }
  if (deps.tryRun("/bin/launchctl", ["print", "system/" + label]).status === 0)
    return;
  const result = deps.tryRun("/usr/sbin/lsof", [
    "-nP",
    "-iTCP:22",
    "-sTCP:LISTEN",
  ]);
  if (result.status === 0) fail("guest_ssh_port_22_in_use");
  if (result.status !== 1) fail("guest_ssh_port_check_unknown");
}

function systemdUnit(configPath) {
  return [
    "[Unit]",
    "Description=Hitchlet allocation SSH",
    "After=network.target",
    "[Service]",
    "Type=simple",
    "ExecStart=/usr/sbin/sshd -D -e -f " + configPath,
    "RuntimeDirectory=sshd",
    "RuntimeDirectoryMode=0755",
    "Restart=on-failure",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

function launchdPlist(label, configPath, stateDirectory) {
  const args = ["/usr/sbin/sshd", "-D", "-e", "-f", configPath];
  const list = args
    .map((value) => "<string>" + xml(value) + "</string>")
    .join("");
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict><key>Label</key><string>' +
    xml(label) +
    "</string><key>ProgramArguments</key><array>" +
    list +
    "</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>" +
    "<key>StandardOutPath</key><string>" +
    xml(path.join(stateDirectory, "sshd.log")) +
    "</string><key>StandardErrorPath</key><string>" +
    xml(path.join(stateDirectory, "sshd.log")) +
    "</string></dict></plist>\n"
  );
}

function writeOwnedText(deps, file, content, mode) {
  if (deps.lstat(file)) {
    assertRootFile(deps, file, mode === 0o600);
    if (deps.readText(file) !== content)
      fail("guest_bootstrap_owned_file_conflict");
    return;
  }
  deps.writeAtomic(file, content, mode);
}

function assertRootDirectory(deps, directory, code) {
  const facts = deps.lstat(directory);
  if (
    !facts ||
    !facts.isDirectory ||
    facts.isSymbolicLink ||
    facts.uid !== 0 ||
    (facts.mode & 0o077) !== 0
  )
    fail(code);
}

function assertPublicDirectory(deps, directory) {
  const facts = deps.lstat(directory);
  if (
    !facts ||
    !facts.isDirectory ||
    facts.isSymbolicLink ||
    facts.uid !== 0 ||
    (facts.mode & 0o777) !== 0o755
  )
    fail("guest_authorized_keys_directory_invalid");
}

function ensurePublicDirectory(deps, directory) {
  if (deps.lstat(directory)) {
    assertPublicDirectory(deps, directory);
    return;
  }
  try {
    // Exclusive creation distinguishes a directory created here from a path
    // that another actor established. Never chmod the latter into compliance.
    deps.mkdirExclusive(directory, 0o755);
  } catch (error) {
    if (!error || error.code !== "EEXIST") throw error;
    assertPublicDirectory(deps, directory);
    return;
  }
  const created = deps.lstat(directory);
  if (
    !created ||
    !created.isDirectory ||
    created.isSymbolicLink ||
    created.uid !== 0 ||
    created.dev === undefined ||
    created.ino === undefined
  )
    fail("guest_authorized_keys_directory_invalid");
  deps.chmod(directory, 0o755);
  const after = deps.lstat(directory);
  if (
    !after ||
    after.dev !== created.dev ||
    after.ino !== created.ino ||
    after.uid !== created.uid
  )
    fail("guest_authorized_keys_directory_invalid");
  assertPublicDirectory(deps, directory);
}

function writeOwnedPublicKey(deps, file, content) {
  if (deps.lstat(file)) {
    const facts = deps.lstat(file);
    if (
      !facts ||
      !facts.isFile ||
      facts.isSymbolicLink ||
      facts.uid !== 0 ||
      (facts.mode & 0o777) !== 0o644
    )
      fail("guest_bootstrap_file_permissions_invalid");
    if (deps.readText(file) !== content)
      fail("guest_bootstrap_owned_file_conflict");
    return;
  }
  deps.writeAtomic(file, content, 0o644);
  const facts = deps.lstat(file);
  if (
    !facts ||
    !facts.isFile ||
    facts.isSymbolicLink ||
    facts.uid !== 0 ||
    (facts.mode & 0o777) !== 0o644
  )
    fail("guest_bootstrap_file_permissions_invalid");
}

function assertRootFile(deps, file, privateFile) {
  const facts = deps.lstat(file);
  if (
    !facts ||
    !facts.isFile ||
    facts.isSymbolicLink ||
    facts.uid !== 0 ||
    (facts.mode & (privateFile ? 0o077 : 0o022)) !== 0
  )
    fail("guest_bootstrap_file_permissions_invalid");
}

function validateRequest(request) {
  exactKeys(request, [
    "identity",
    "nonce",
    "account",
    "clientPublicKey",
    "clientPublicKeyFingerprint",
    "networkEvidence",
    ...(request?.projectVolumeId === undefined ? [] : ["projectVolumeId"]),
  ]);
  exactKeys(request.identity, [
    "installationId",
    "runtimeIdentityId",
    "connectionRevisionId",
    "allocationId",
    "generation",
    "operationId",
    "controlVersion",
    "purpose",
  ]);
  exactKeys(request.networkEvidence, ["reference", "revisionId", "expiresAt"]);
  const id = request.identity;
  if (
    typeof id.installationId !== "string" ||
    typeof id.runtimeIdentityId !== "string" ||
    typeof id.connectionRevisionId !== "string" ||
    typeof id.allocationId !== "string" ||
    !Number.isSafeInteger(id.generation) ||
    id.generation < 1 ||
    !Number.isSafeInteger(id.controlVersion) ||
    id.controlVersion < 1 ||
    typeof id.operationId !== "string" ||
    !["tenant", "validation"].includes(id.purpose) ||
    typeof request.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{16,256}$/.test(request.nonce) ||
    request.account !== ACCOUNT ||
    (request.projectVolumeId !== undefined &&
      (typeof request.projectVolumeId !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
          request.projectVolumeId,
        ))) ||
    typeof request.clientPublicKey !== "string" ||
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/]+={0,2}(?: .*)?$/.test(
      request.clientPublicKey,
    ) ||
    typeof request.clientPublicKeyFingerprint !== "string" ||
    !/^SHA256:[A-Za-z0-9+/]{20,44}={0,2}$/.test(
      request.clientPublicKeyFingerprint,
    ) ||
    typeof request.networkEvidence.reference !== "string" ||
    typeof request.networkEvidence.revisionId !== "string" ||
    !Number.isFinite(Date.parse(request.networkEvidence.expiresAt))
  )
    fail("guest_bootstrap_request_invalid");
  return request;
}

function decodePublicKey(publicKey) {
  const fields = publicKey.split(/\s+/);
  const algorithm = fields[0],
    encoded = fields[1];
  if (
    !new Set(["ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256"]).has(
      algorithm,
    ) ||
    !encoded
  )
    fail("guest_public_key_invalid");
  const blob = Buffer.from(encoded, "base64");
  if (blob.length < 8) fail("guest_public_key_invalid");
  const algorithmLength = blob.readUInt32BE(0);
  if (
    algorithmLength > blob.length - 4 ||
    blob.subarray(4, 4 + algorithmLength).toString("ascii") !== algorithm
  )
    fail("guest_public_key_invalid");
  return blob;
}

function fingerprint(blob) {
  return crypto
    .createHash("sha256")
    .update(blob)
    .digest("base64")
    .replace(/=+$/, "");
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("guest_bootstrap_request_invalid");
  const actual = Object.keys(value).sort();
  const wanted = expected.slice().sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  )
    fail("guest_bootstrap_request_invalid");
}

function readJson(deps, file) {
  if (!deps.lstat(file)) return undefined;
  assertRootFile(deps, file, true);
  try {
    return JSON.parse(deps.readText(file));
  } catch {
    fail("guest_bootstrap_marker_invalid");
  }
}

function writeJsonAtomic(deps, file, value) {
  deps.writeAtomic(file, JSON.stringify(value) + "\n", 0o600);
}

function xml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function syncPath(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function defaultDependencies() {
  return {
    root:
      process.platform === "linux" ? "/var/lib/hitchlet" : "/var/db/hitchlet",
    publicKeysRoot:
      process.platform === "linux"
        ? "/var/lib/hitchlet-ssh-authorized-keys"
        : "/var/db/hitchlet-ssh-authorized-keys",
    systemdDirectory: "/etc/systemd/system",
    launchdDirectory: "/Library/LaunchDaemons",
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    now: () => new Date(),
    exists: (file) => fs.existsSync(file),
    lstat: (file) => {
      try {
        const value = fs.lstatSync(file);
        return {
          uid: value.uid,
          dev: value.dev,
          ino: value.ino,
          mode: value.mode,
          isDirectory: value.isDirectory(),
          isFile: value.isFile(),
          isSymbolicLink: value.isSymbolicLink(),
        };
      } catch {
        return undefined;
      }
    },
    readText: (file) => fs.readFileSync(file, "utf8"),
    readDiskHeader: (file) => {
      let fd;
      try {
        if (!fs.lstatSync(file).isBlockDevice()) return undefined;
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const bytes = Buffer.alloc(4096);
        return fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length
          ? bytes
          : undefined;
      } catch {
        return undefined;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    mkdir: (directory, mode) =>
      fs.mkdirSync(directory, { recursive: true, mode: mode }),
    mkdirExclusive: (directory, mode) => fs.mkdirSync(directory, { mode }),
    chmod: (file, mode) => fs.chmodSync(file, mode),
    unlink: (file) => fs.unlinkSync(file),
    syncPath,
    writeAtomic: (file, content, mode) => {
      const temporary = file + "." + crypto.randomUUID() + ".tmp";
      const fd = fs.openSync(temporary, "wx", mode);
      try {
        fs.writeFileSync(fd, content);
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
      syncPath(path.dirname(file));
    },
    tryRun: (command, args) => {
      const result = spawnSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      return {
        status: result.error || result.status === null ? -1 : result.status,
        stdout: result.stdout || "",
      };
    },
    run: (command, args) => {
      const result = spawnSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (result.error || result.status !== 0)
        fail("guest_bootstrap_command_failed");
      return { status: 0, stdout: result.stdout || "" };
    },
  };
}

module.exports = { runGuestBootstrap, runGuestCheckout };

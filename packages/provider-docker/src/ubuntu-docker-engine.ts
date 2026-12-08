import {
  UnsupportedEnginePlatform,
  type EngineDeploymentTarget,
  type IDockerEngineDeploymentProvider,
  type InstalledDockerEngine,
} from "@hitchlet/contracts/admin";

const ensureUbuntuDocker = `set -eu
test -f /etc/os-release || exit 63
. /etc/os-release
test "${"${ID:-}"}" = ubuntu || exit 63
docker_local() {
  docker -H unix:///var/run/docker.sock "$@"
}
if ! docker_local info --format '{{.ID}}' >/dev/null 2>&1; then
  if ! command -v docker >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get -o Acquire::Retries=1 update >/dev/null
    apt-get -o DPkg::Lock::Timeout=30 install -y docker.io >/dev/null
  fi
  systemctl start docker >/dev/null
fi
docker_local info --format '{{json .ID}}'
docker_local version --format '{{json .Server.Version}}'
`;

/** Validates the bounded scalar output of the native Engine. */
function nativeText(line: string | undefined): string {
  const value: unknown = JSON.parse(line ?? "null");
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9.+_:-]{0,99}$/.test(value)
  )
    throw new Error("Invalid Docker Engine probe result");
  return value;
}

/** Installs Ubuntu's packaged Docker or adopts an already running local Engine. */
export class UbuntuDockerEngine implements IDockerEngineDeploymentProvider {
  public constructor(
    private readonly run: (
      target: EngineDeploymentTarget,
      program: string,
    ) => Promise<{ readonly code: number | null; readonly output: string }>,
  ) {}

  /** Uses authenticated inventory to decide whether to show the Ubuntu installer. */
  public supports(target: EngineDeploymentTarget): boolean {
    return target.os === "linux" && /^Ubuntu(?:\s|$)/.test(target.osVersion);
  }

  public async ensure(
    target: EngineDeploymentTarget,
  ): Promise<InstalledDockerEngine> {
    const result = await this.run(target, ensureUbuntuDocker);
    if (result.code === 63) throw new UnsupportedEnginePlatform();
    if (result.code !== 0)
      throw new Error("Could not start the selected host's Docker Engine");
    const [identity, version] = result.output.trim().split(/\r?\n/);
    return {
      nativeId: nativeText(identity),
      version: nativeText(version),
    };
  }
}

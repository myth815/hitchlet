import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { startHyperVInspectionProcess } from "../src/drivers/hyperv-inspection-process.js";
import { HyperVProvisionInspection } from "../src/drivers/hyperv-provision-inspection.js";
import type { HyperVNativeCommand } from "../src/drivers/hyperv.js";
import { serveVmRuntimeStdio } from "../src/vm-stdio.js";

const command: HyperVNativeCommand = {
  action: "inspect",
  vmId: randomUUID(),
  owner: "hitchlet/v1/owner",
  directory: "E:\\Testing\\vm",
  toolCache: "E:\\Testing\\cache",
  specHash: "spec",
};
const fixture = `
  const readline = require("node:readline");
  let calls = 0;
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const input = JSON.parse(line);
    if (input.owner === "wait") return;
    if (input.owner === "broken") {
      process.stdout.write("malformed JSON\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ calls: ++calls, pid: process.pid, owner: input.owner }) + "\\n");
  });
`;
const start = () =>
  startHyperVInspectionProcess(process.execPath, ["-e", fixture]);
const signal = () => AbortSignal.timeout(2_000);

function checkExited(pid: number): Promise<void> {
  return vi.waitFor(() => {
    let gone = false;
    try {
      process.kill(pid, 0);
    } catch (error) {
      gone = (error as NodeJS.ErrnoException).code === "ESRCH";
    }
    expect(gone).toBe(true);
  });
}

it("uses one real child for fresh reads and terminates it on deadline", async () => {
  const child = start();
  try {
    const first = (await child.read(command, signal())) as { pid: number };
    expect(first).toMatchObject({ calls: 1, owner: command.owner });
    expect(await child.read(command, signal())).toEqual({
      calls: 2,
      owner: command.owner,
      pid: first.pid,
    });
    // Attach the rejection handler before the timeout fires.
    await expect(
      child.read({ ...command, owner: "wait" }, AbortSignal.timeout(50)),
    ).rejects.toThrow("process stopped");
    await checkExited(first.pid);
  } finally {
    child.close();
  }
});

it("cannot reuse a stale attempt, a different target, or a broken output pipe", async () => {
  const launch = vi.fn(start);
  const readers = new HyperVProvisionInspection(launch);
  try {
    const first = (await readers.read(
      "allocation",
      "first",
      command,
      signal(),
      true,
    )) as { pid: number };
    expect(
      readers.read(
        "allocation",
        "first",
        { ...command, vmId: randomUUID() },
        signal(),
        false,
      ),
    ).toBeUndefined();
    const next = (await readers.read(
      "allocation",
      "next",
      command,
      signal(),
      true,
    )) as { pid: number };
    await checkExited(first.pid);
    expect(next.pid).not.toBe(first.pid);
    readers.close("allocation", "first");
    expect(
      await readers.read("allocation", "next", command, signal(), false),
    ).toMatchObject({ calls: 2, pid: next.pid });
    const broken = { ...command, owner: "broken" };
    await expect(
      readers.read("other", "attempt", broken, signal(), true),
    ).rejects.toThrow("process stopped");
    expect(
      readers.read("other", "attempt", broken, signal(), false),
    ).toBeUndefined();
    expect(launch).toHaveBeenCalledTimes(3);
    readers.closeAll();
    await checkExited(next.pid);
  } finally {
    readers.closeAll();
  }
});

it("transfers a primed child once to a matching claim and performs a new read", async () => {
  const child = start();
  const read = vi.spyOn(child, "read");
  const launch = vi.fn(start).mockReturnValueOnce(child);
  const readers = new HyperVProvisionInspection(launch);
  try {
    const release = readers.primeStandby(command, signal());
    await read.mock.results[0]?.value;
    const unrelated = await readers.read(
      "unrelated",
      "attempt",
      { ...command, vmId: randomUUID() },
      signal(),
      true,
    );
    expect(unrelated).toMatchObject({ calls: 1 });
    const claimed = (await readers.read(
      "tenant",
      "first",
      command,
      signal(),
      true,
    )) as { pid: number };
    expect(claimed).toMatchObject({ calls: 2 });
    expect(launch).toHaveBeenCalledTimes(2);
    release();
    expect(
      await readers.read("tenant", "first", command, signal(), false),
    ).toMatchObject({
      calls: 3,
      pid: claimed.pid,
    });
    const retried = await readers.read(
      "tenant",
      "retry",
      command,
      signal(),
      true,
    );
    expect(retried).toMatchObject({ calls: 1 });
    await checkExited(claimed.pid);
  } finally {
    readers.closeAll();
  }
});

it("reads immediately on claim if warmup is outstanding or has failed", async () => {
  let cancelWarmup!: (error: Error) => void;
  const pending = {
    read: vi.fn(
      () =>
        new Promise<unknown>((_, reject) => {
          cancelWarmup = reject;
        }),
    ),
    close: vi.fn(() => cancelWarmup(Error("closed"))),
  };
  const launch = vi.fn(start).mockReturnValueOnce(pending);
  const readers = new HyperVProvisionInspection(launch);
  try {
    const release = readers.primeStandby(command, signal());
    expect(
      await readers.read("tenant", "attempt", command, signal(), true),
    ).toMatchObject({ calls: 1 });
    expect(pending.close).toHaveBeenCalledOnce();
    release();
    expect(pending.close).toHaveBeenCalledOnce();
    const broken = start();
    const read = vi.spyOn(broken, "read");
    launch.mockReturnValueOnce(broken);
    readers.primeStandby({ ...command, owner: "broken" }, signal());
    await expect(read.mock.results[0]?.value).rejects.toThrow(
      "process stopped",
    );
    expect(
      await readers.read("tenant", "retry", command, signal(), true),
    ).toMatchObject({ calls: 1 });
  } finally {
    readers.closeAll();
  }
});

it("cancels a pending inspection on stdio EOF before draining replies", async () => {
  const child = start();
  const life = new AbortController();
  const namespace = randomUUID();
  const input = new PassThrough();
  const output = new PassThrough();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  try {
    const first = (await child.read(command, signal())) as { pid: number };
    const serving = serveVmRuntimeStdio(
      {
        facts: async () => ({ status: 409 }),
        action: async () => {
          const read = child.read({ ...command, owner: "wait" }, life.signal);
          started();
          await expect(read).rejects.toThrow("process stopped");
          return { status: 409 };
        },
      },
      namespace,
      input,
      output,
      () => life.abort(),
    );
    input.write(
      JSON.stringify({
        id: randomUUID(),
        operation: "action",
        nativeRuntimeNamespaceId: namespace,
        request: {},
      }) + "\n",
    );
    await waiting;
    input.end();
    await serving;
    await checkExited(first.pid);
  } finally {
    child.close();
    input.end();
  }
});

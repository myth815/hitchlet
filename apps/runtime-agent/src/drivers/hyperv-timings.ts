export async function measureHyperV<T>(
  step: string,
  target: string,
  run: () => Promise<T>,
): Promise<T> {
  if (process.env.HITCHLET_HYPERV_TIMINGS !== "1") return run();
  const at = new Date().toISOString();
  const start = performance.now();
  try {
    return await run();
  } finally {
    process.stderr.write(
      JSON.stringify({
        hypervTiming: step,
        target,
        at,
        ms: Math.round(performance.now() - start),
      }) + "\n",
    );
  }
}

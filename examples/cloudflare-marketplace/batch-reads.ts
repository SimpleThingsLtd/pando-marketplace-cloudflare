type Result<T> = { ok: true; value: T } | { ok: false };
type Read<T> = { started: number; result?: Result<T> };
export class SharedReadBusy extends Error {}

const WAIT_MS = 5_000;
const ABANDONED_MS = 30_000;

/**
 * Worker requests have separate I/O contexts. Joining a promise backed by another
 * request's RPC can hang. Share only plain results and let each waiter use its own timer.
 */
export function sharedReads<T>(mode: "validate" | "render") {
  const running = new Map<string, Read<T>>();

  async function waitForResult(slot: Read<T>): Promise<T> {
    // A slow origin must not turn every waiting visitor into another origin read.
    for (let waited = 0, delay = 1; waited < WAIT_MS; delay = Math.min(delay * 2, 32)) {
      await scheduler.wait(delay);
      if (slot.result) break;
      waited += delay;
    }
    if (!slot.result) throw new SharedReadBusy("The marketplace view is still updating.");
    if (!slot.result.ok) throw new Error("Could not read the current marketplace view.");
    return slot.result.value;
  }

  function active(key: string) {
    const slot = running.get(key);
    if (slot && Date.now() - slot.started < ABANDONED_MS) return slot;
    running.delete(key);
  }

  function run(key: string, ctx: ExecutionContext, read: () => Promise<T>): Promise<T> {
    const previous = active(key);
    if (previous) return waitForResult(previous);
    const slot: Read<T> = { started: Date.now() };
    running.set(key, slot);
    const dispatch = async () => {
      try {
        if (mode === "validate") {
          // A request arriving after validation starts must see a subsequent check.
          await scheduler.wait(0);
          if (running.get(key) === slot) running.delete(key);
        }
        const value = await read();
        slot.result = { ok: true, value: mode === "validate" ? structuredClone(value) : value };
        return value;
      } catch (error) {
        slot.result = { ok: false };
        throw error;
      } finally {
        if (running.get(key) === slot) running.delete(key);
      }
    };
    const work = dispatch();
    ctx.waitUntil(work.then(() => undefined, () => undefined));
    return work;
  }
  return { run, active: (key: string) => Boolean(active(key)) };
}

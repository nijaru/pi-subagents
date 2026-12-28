import { expect, jest, spyOn, test } from "bun:test";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { SubagentManager } from "../extensions/pi-subagents/manager.ts";
import { summaryLine } from "../extensions/pi-subagents/format.ts";
import { renderDelegation } from "../extensions/pi-subagents/render.ts";
import type { ChildResult, ChildTask } from "../extensions/pi-subagents/types.ts";
import { assistant, FakeSession } from "./fixtures/session.ts";

const fresh = { cwd: process.cwd(), tools: ["read"], prompt: "first", background: false };
const background = { ...fresh, background: true };

function harness(onBackgroundResults?: (results: ChildResult[]) => void) {
  const calls: { task: ChildTask; history: SessionManager; session: FakeSession }[] = [];
  const usage: ChildResult[] = [];
  const manager = new SubagentManager({
    async createSession(task, history) {
      if (task.model === "bad/model") throw new Error("unknown model");
      const session = new FakeSession(task.prompt === "hold");
      if (task.prompt === "preflight") session.prompt = async () => { throw new Error("auth preflight failed"); };
      calls.push({ task, history, session });
      return { session, model: task.model ?? "fixture/model", thinking: task.thinking ?? "low" };
    },
    onUsage: result => usage.push(result), onBackgroundResults,
  });
  return { manager, calls, usage, [Symbol.asyncDispose]: () => manager.close() };
}

test("admission counts startup and releases capacity on disposal", async () => {
  await using h = harness();
  const runs = Array.from({ length: 4 }, () => h.manager.start(fresh));
  expect(() => h.manager.start(fresh)).toThrow("maximum 4");
  await Promise.all(runs.map(run => run.done));
  expect(h.calls.every(call => call.session.disposed)).toBe(true);
  expect((await h.manager.start(fresh).done).status).toBe("completed");
});

test("evicting the oldest finished handle also evicts its pending delivery", async () => {
  await using h = harness();
  h.manager.setBusy(true);
  const ids: string[] = [];
  for (let i = 0; i < 33; i++) ids.push((await h.manager.start(background).done).id);
  expect(() => h.manager.inspect(ids[0]!)).toThrow("Unknown child");
  expect(h.manager.list().map(row => row.id)).toEqual(ids.slice(1));
  expect(h.manager.takeReports().map(row => row.id)).toEqual(ids.slice(1));
});

test("resume transfers the same memory once, applies overrides and pins effective settings", async () => {
  await using h = harness();
  const first = await h.manager.start({ ...fresh, label: "original" }).done;
  const follow = { prompt: "again", background: false, resume: first.id };
  const overrides = { label: "new", model: "other/m", thinking: "high" as const, tools: [] };
  const second = h.manager.start({ ...follow, ...overrides });
  expect(() => h.manager.start(follow)).toThrow("already continued");
  expect(await second.done).toMatchObject({ id: second.handle, resumedFrom: first.id, resumable: true });
  expect(h.manager.inspect(first.id)).toMatchObject({ output: "Answer: first", continuedBy: second.handle });
  expect(h.manager.inspect(first.id).resumable).toBeUndefined();
  await h.manager.start({ ...follow, resume: second.handle }).done;
  for (const { history, task } of h.calls.slice(1)) {
    expect(history).toBe(h.calls[0]!.history);
    expect(task).toMatchObject({ ...overrides, cwd: fresh.cwd });
  }
  expect(h.manager.list().every(row => row.output === undefined)).toBe(true);
});

test("resume switching model without thinking resets effort to model default", async () => {
  await using h = harness();
  const first = await h.manager.start({ ...fresh, model: "fixture/model", thinking: "high" }).done;
  const second = await h.manager.start({ prompt: "switch", background: false, resume: first.id, model: "other/m" }).done;
  expect(second.status).toBe("completed");
  expect(h.calls[1]!.task.model).toBe("other/m");
  expect(h.calls[1]!.task.thinking).toBeUndefined();
});

test("creation failure restores the previous tip without inheriting failed overrides", async () => {
  await using h = harness();
  const first = await h.manager.start(fresh).done;
  const follow = { prompt: "again", background: false, resume: first.id };
  const failed = await h.manager.start({ ...follow, model: "bad/model", tools: [] }).done;
  expect(failed.status).toBe("failed");
  expect(failed.resumable).toBeUndefined();
  expect(h.manager.inspect(first.id).resumable).toBe(true);
  expect(h.manager.inspect(first.id).continuedBy).toBeUndefined();
  expect((await h.manager.start(follow).done).status).toBe("completed");
  expect(h.calls[1]!.history).toBe(h.calls[0]!.history);
  expect(h.calls[1]!.task).toMatchObject({ tools: ["read"], model: "fixture/model", thinking: "low" });
});

test("prompt preflight rejection restores the prior tip and releases steering waiters", async () => {
  await using h = harness();
  const first = await h.manager.start(fresh).done;
  expect(h.calls[0]!.task).not.toHaveProperty("id");
  const follow = { background: false, resume: first.id };
  const run = h.manager.start({ ...follow, prompt: "preflight", tools: [] });
  await expect(h.manager.steer(run.handle, "wait")).rejects.toThrow("no longer running");
  expect(await run.done).toMatchObject({ status: "failed", error: "auth preflight failed" });
  expect(h.manager.inspect(first.id).resumable).toBe(true);
  expect(h.manager.inspect(first.id).continuedBy).toBeUndefined();
  expect((await h.manager.start({ ...follow, prompt: "retry" }).done).status).toBe("completed");
  expect(h.calls[2]!.history).toBe(h.calls[0]!.history);
  expect(h.calls[2]!.task.tools).toEqual(["read"]);
});

for (const background of [false, true]) {
  test(`warn once per silence, not per long operation (background=${background})`, async () => {
    jest.useFakeTimers();
    try {
      await using h = harness();
      const warnings: ChildResult[] = [];
      const updates: ChildResult[] = [];
      const run = h.manager.start({ ...fresh, prompt: "hold", background }, undefined, {
        onQuiet: row => warnings.push(row),
        onProgress: row => updates.push(row),
      });
      await h.manager.steer(run.handle, "wait");
      const { session } = h.calls[0]!;
      const delta = () => session.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta" } } as any);
      delta();
      const count = updates.length;
      const minute = 60_000;
      jest.advanceTimersByTime(4 * minute);
      delta();
      jest.advanceTimersByTime(4 * minute);
      expect(warnings).toHaveLength(0);
      expect(updates).toHaveLength(count);
      jest.advanceTimersByTime(minute);
      expect(summaryLine(h.manager.inspect(run.handle))).toContain("no events for 5m");
      jest.advanceTimersByTime(6 * minute);
      expect(warnings).toHaveLength(1);
      delta();
      expect(h.manager.inspect(run.handle).quietSince).toBeUndefined();
      expect(updates).toHaveLength(background ? 0 : count + 2);
      jest.advanceTimersByTime(5 * minute);
      expect(warnings).toHaveLength(2);
      session.release.resolve();
      expect((await run.done).status).toBe("completed");
      jest.advanceTimersByTime(6 * minute);
      expect(warnings).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });
}

test("a quiet TUI row redraws without parent events and stops its clock on disposal", async () => {
  await using h = harness();
  const updates: ChildResult[] = [];
  const run = h.manager.start({ ...fresh, prompt: "hold" }, undefined, { onProgress: result => updates.push(result) });
  await h.manager.steer(run.handle, "wait");
  const session = h.calls[0]!.session;
  session.emit({ type: "tool_execution_start", toolCallId: "b", toolName: "bash", args: { command: "make test" } });
  const count = updates.length;
  const latest = updates.at(-1)!;
  const result = { content: [], details: { results: [latest] } };
  const interval = spyOn(globalThis, "setInterval");
  const clear = spyOn(globalThis, "clearInterval");
  const now = spyOn(Date, "now");
  try {
    const ctx = { state: {}, invalidate() { rows = draw(true); } };
    const draw = (expanded: boolean) => renderDelegation(h.manager, result, { expanded, isPartial: true }, ctx).render(80).join("\n");
    let rows = draw(false);
    expect(rows).toContain("bash");
    expect(rows).not.toContain("make test");
    now.mockReturnValue(latest.activityStartedAt! + 120000);
    expect(interval).toHaveBeenCalledTimes(1);
    const tick = interval.mock.calls[0]![0] as () => void;
    tick();
    expect(rows).toContain("bash 2m 0s");
    expect(rows).toContain("make test");
    expect(interval).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(count);
    await h.manager.stop(run.handle);
    expect(clear).toHaveBeenCalledWith(interval.mock.results[0]!.value);
  } finally {
    now.mockRestore();
    interval.mockRestore();
    clear.mockRestore();
  }
});

test("SDK cancellation retains the operation before message_end and drains usage", async () => {
  await using h = harness();
  const run = h.manager.start({ ...fresh, prompt: "hold" });
  await h.manager.steer(run.handle, "wait");
  const { session } = h.calls[0]!;
  session.emit({ type: "turn_start" } as any);
  session.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } } as any);
  session.emit({ type: "message_update", assistantMessageEvent: { type: "error" } } as any);
  session.emit({ type: "message_end", message: { ...assistant(""), stopReason: "aborted" } });
  session.emit({ type: "agent_settled", aborted: true });
  session.release.resolve();
  expect(await run.done).toMatchObject({ status: "cancelled", activity: "thinking", activityStartedAt: expect.any(Number),
    interruptedAt: expect.any(Number), usage: { turns: 2, totalTokens: 10 } });
});

test("abort drains final usage without progress or changing cancellation", async () => {
  await using h = harness();
  const progress: ChildResult[] = [];
  const run = h.manager.start({ ...fresh, prompt: "hold" }, undefined, { onProgress: result => progress.push(result) });
  await h.manager.steer(run.handle, "wait");
  const { session } = h.calls[0]!;
  const before = progress.length;
  const stopping = h.manager.stop(run.handle);
  const message = assistant("final");
  session.emit({ type: "message_end", message });
  session.emit({ type: "compaction_end", result: { usage: message.usage } } as any);
  session.emit({ type: "entry_appended", entry: { type: "usage", usage: message.usage } } as any);
  expect(await stopping).toMatchObject({ status: "cancelled", usage: { turns: 2, totalTokens: 20 } });
  expect(progress).toHaveLength(before);
  expect(h.usage.map(r => r.usage?.totalTokens)).toEqual([20]);
});

test("steer waits for readiness; stop joins disposal and claims the report", async () => {
  await using h = harness();
  const run = h.manager.start({ ...background, prompt: "hold" });
  await h.manager.steer(run.handle, "change");
  const { session } = h.calls[0]!;
  expect(session.corrections).toEqual(["change"]);
  expect((await h.manager.stop(run.handle)).status).toBe("cancelled");
  expect(session.aborted && session.disposed).toBe(true);
  expect(await h.manager.stop(run.handle)).toEqual(await run.done);
  expect(h.manager.takeReports()).toEqual([]);
  await expect(h.manager.steer(run.handle, "late")).rejects.toThrow("finished");
});

test("cancelBackground clears pending, cancels active background only and preserves inspection", async () => {
  await using h = harness();
  h.manager.setBusy(true);
  const prior = await h.manager.start(background).done;
  const bg = h.manager.start({ ...background, prompt: "hold" });
  const fg = h.manager.start({ ...fresh, prompt: "hold" });
  await h.manager.steer(fg.handle, "continue");
  h.manager.cancelBackground();
  expect((await bg.done).status).toBe("cancelled");
  expect(h.manager.inspect(fg.handle).status).toBe("running");
  expect(h.manager.inspect(prior.id)).toEqual(prior);
  expect(h.manager.takeReports()).toEqual([]);
});

test("idle delivery that throws is requeued for the next boundary", async () => {
  const attempted = Promise.withResolvers<ChildResult[]>();
  await using h = harness(batch => { attempted.resolve(batch); throw new Error("busy"); });
  const result = await h.manager.start(background).done;
  expect(await attempted.promise).toEqual([result]);
  expect(h.manager.takeReports()).toEqual([result]);
  expect(h.manager.takeReports()).toEqual([]);
});

test("close joins sessions and records usage even when suppressing reports", async () => {
  const h = harness();
  const run = h.manager.start({ ...background, prompt: "hold" });
  await h.manager.steer(run.handle, "wait");
  await h.manager.close();
  expect((await run.done).status).toBe("cancelled");
  expect(h.calls[0]!.session.disposed).toBe(true);
  expect(h.usage).toHaveLength(1);
  expect(h.usage[0]!.usage).toMatchObject({ turns: 1, totalTokens: 5 });
  expect(h.manager.takeReports()).toEqual([]);
  expect(h.manager.list()).toEqual([]);
  expect(() => h.manager.start(fresh)).toThrow("closing");
});

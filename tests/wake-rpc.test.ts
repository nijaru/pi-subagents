import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "bun:test";
import { realRpcFixture } from "./fixtures/real-rpc.ts";

const call = (id: string, args: object) => ({ tool_calls: [{ index: 0, id, type: "function", function: {
  name: "subagent", arguments: JSON.stringify(args),
} }] });

test.each((["normal", "disarm", "recovered error", "final error"] as const).map((scenario) => ({ scenario })))("real RPC parent handles late completion ($scenario)", async ({ scenario }) => {
  const disarm = scenario === "disarm";
  const finalError = scenario === "final error";
  const retry = scenario === "recovered error" || finalError;
  const beforeChild = retry ? 3 : 2;
  const expectWake = !disarm && !finalError;
  const release = Promise.withResolvers<void>();
  let parentCalls = 0;
  let notices = 0;
  using fixture = realRpcFixture(async (body) => {
    const text = JSON.stringify(body.messages);
    if (text.includes("CHILD_SENTINEL") && !text.includes("PARENT_SENTINEL")) {
      await release.promise;
      return { content: "CHILD_REPORT" };
    }
    const step = ++parentCalls;
    if (step === 1) return call("spawn_child", { command: "spawn", tools: [], persist: false, prompt: "CHILD_SENTINEL" });
    if (retry && (step === 2 || (finalError && step === 3))) {
      return new Response(JSON.stringify({ error: { message: "503 overloaded", type: "api_error" } }), { status: 503 });
    }
    if (step === beforeChild) return { content: "PARENT_IDLE" };
    if (step === beforeChild + 1) {
      const readyHandle = /Child results ready: (sa-\d+)/.exec(text)?.[1];
      if (readyHandle) notices++;
      const handle = !expectWake && text.includes("COLLECT_MANUALLY") && !readyHandle
        ? /Started child (sa-\d+)/.exec(text)?.[1]
        : readyHandle;
      if (!handle) return new Response("No completion handle", { status: 400 });
      return call("collect_child", { command: "wait", ids: [handle] });
    }
    return { content: text.includes("CHILD_REPORT") ? "PARENT_COLLECTED" : "MISSING_REPORT" };
  });
  writeFileSync(path.join(fixture.dir, "settings.json"), JSON.stringify({ retry: {
    enabled: true, maxRetries: 1, baseDelayMs: 30, provider: { maxRetries: 0 },
  } }));
  const cli = path.resolve(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  const extension = path.resolve(import.meta.dir, "../extensions/pi-subagents/index.ts");
  const proc = spawn("node", [cli, "--mode", "rpc", "--no-session", "--tools", "subagent", "--model", "fixture/model", "-e", extension], {
    cwd: fixture.dir, env: { ...process.env, HOME: fixture.dir, PI_SUBAGENT_DEPTH: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(proc, "close");
  const errors: Buffer[] = [];
  proc.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  proc.stdin.on("error", () => {});
  // This budget covers two real Pi processes booting on busy development hosts.
  const deadline = setTimeout(() => proc.kill(), 45_000);
  const events = createInterface({ input: proc.stdout });
  let settled = 0;
  let manualPrompted = false;
  let disarmConfirmed = false;
  let answers = "";
  const prompt = (message: string) => proc.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
  try {
    prompt("PARENT_SENTINEL");
    for await (const line of events) {
      const event = JSON.parse(line);
      if (event.type === "message_end" && event.message.role === "assistant") answers += JSON.stringify(event.message.content);
      if (disarm && event.type === "extension_ui_request" && event.method === "notify" && event.message.startsWith("Disarmed 1 child wake.")) {
        disarmConfirmed = true;
        release.resolve();
      }
      if ((disarmConfirmed || finalError) && !manualPrompted && event.type === "extension_ui_request" && event.statusKey === "subagents" && event.statusText === "1 unread child result") {
        // Give a wrongly armed wake a chance to dispatch before manual collection.
        await Bun.sleep(100);
        expect(parentCalls).toBe(beforeChild);
        manualPrompted = true;
        prompt("COLLECT_MANUALLY");
      }
      if (event.type !== "agent_settled") continue;
      if (++settled === 1) {
        expect(parentCalls).toBe(beforeChild);
        expect(answers.includes("PARENT_IDLE")).toBe(!finalError);
        if (disarm) prompt("/subagents disarm");
        else release.resolve();
      } else break;
    }
    expect({ settled, stderr: Buffer.concat(errors).toString() }).toEqual({ settled: 2, stderr: "" });
    expect(parentCalls).toBe(beforeChild + 2);
    expect(disarmConfirmed).toBe(disarm);
    expect(manualPrompted).toBe(!expectWake);
    expect(notices).toBe(expectWake ? 1 : 0);
    expect(answers).toContain("PARENT_COLLECTED");
  } finally {
    release.resolve();
    proc.stdin.end();
    await closed;
    clearTimeout(deadline);
  }
}, 60_000);

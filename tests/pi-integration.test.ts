import { VERSION } from "@earendil-works/pi-coding-agent";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { realRpcFixture } from "./fixtures/real-rpc.ts";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-real-"));
}

test("real Pi parent delegates synchronously to a real RPC child", async () => {
  const dir = tempDir();
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const bytes = Buffer.from(await request.arrayBuffer());
      const body = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString()) as any;
      requests.push(body);
      const messages = body.messages ?? body.input;
      const isToolResult = (message: any) => message.role === "tool" || message.type === "function_call_output";
      const text = JSON.stringify(messages);
      const isParent = text.includes("PARENT_SENTINEL");
      const isChild = text.includes("CHILD_SENTINEL");
      const returned = messages.some(isToolResult);
      const tool = body.tools?.map((candidate: any) => candidate.function ?? candidate).find((candidate: any) => candidate.name === "subagent");
      const args = (input: any) => JSON.stringify({
        ...Object.fromEntries(Object.keys(tool?.parameters.properties ?? {}).map((key) => [key, null])),
        ...input,
      });
      let delta: any;
      if (isParent && !returned) {
        delta = { tool_calls: [{ index: 0, id: "parent_subagent", type: "function", function: {
          name: "subagent",
          arguments: args({ prompt: "/capture CHILD_SENTINEL: read fixture.txt and report it.", tools: ["read"], label: "fixture review" }),
        } }] };
      } else if (isParent) {
        delta = { content: text.includes("CHILD_OK") ? "PARENT_OK" : "MISSING_CHILD" };
      } else if (isChild && !returned) {
        delta = { tool_calls: [{ index: 0, id: "child_read", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "fixture.txt" }) } }] };
      } else {
        delta = { content: "CHILD_OK" };
      }
      const chunk = (part: any, finishReason: string | null) => `data: ${JSON.stringify({
        id: "completion", object: "chat.completion.chunk", created: 0, model: "model",
        choices: [{ index: 0, delta: part, finish_reason: finishReason }],
        usage: finishReason ? { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } : undefined,
      })}\n\n`;
      return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, delta.tool_calls ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const saved = { ...process.env };
  try {
    fs.writeFileSync(path.join(dir, "fixture.txt"), "FILE_SENTINEL");
    fs.writeFileSync(path.join(dir, "capture.ts"), `import { writeFileSync } from "node:fs";
export default (pi: any) => {
  pi.registerCommand("capture", { handler: async () => { writeFileSync("command-ran", "yes"); } });
};`);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ extensions: [path.join(dir, "capture.ts")], transport: "sse", cacheWarming: "off" }));
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "test-only",
      models: [{ id: "model", contextWindow: 128000, maxTokens: 1024, compat: { supportsStrictMode: true } }],
    } } }));
    process.env.HOME = dir;
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_OFFLINE = "1";
    process.env.PI_SKIP_VERSION_CHECK = "1";
    delete process.env.PI_SUBAGENT_CLI;
    const cli = path.resolve(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
    const extension = path.resolve(import.meta.dir, "../extensions/pi-subagents/index.ts");
    proc = Bun.spawn([
      "node", cli, "--mode", "json", "-p", "--no-session", "--extension", extension,
      "--tools", "subagent,subagent_control,read", "--model", "fixture/model",
      "PARENT_SENTINEL: delegate the bounded task.",
    ], {
      cwd: dir,
      env: { ...process.env, PI_SUBAGENT_DEPTH: "0" },
      stdout: "pipe", stderr: "pipe",
    });
    const stdout = new Response(proc.stdout as ReadableStream).text();
    const stderr = new Response(proc.stderr as ReadableStream).text();
    const deadline = setTimeout(() => proc?.kill(), 25_000);
    const exit = await proc.exited;
    clearTimeout(deadline);
    const out = await stdout;
    const err = await stderr;
    expect({ exit, stderr: err }).toEqual({ exit: 0, stderr: "" });
    expect(out).toContain("PARENT_OK");
    expect(out).toContain("CHILD_OK");
    const events = out.trim().split("\n").map((line) => JSON.parse(line));
    const progress = events.filter((event) => event.type === "tool_execution_update" && event.toolName === "subagent")
      .map((event) => event.partialResult);
    expect(progress.some((update) => update.details.results[0].currentTool === "read")).toBe(true);
    expect(JSON.stringify(progress)).not.toMatch(/CHILD_SENTINEL|FILE_SENTINEL|CHILD_OK/);
    const delegated = events.find((event) => event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "subagent");
    expect(delegated.message.isError).toBe(false);
    expect(delegated.message.details.results[0]).toMatchObject({ label: "fixture review", status: "completed", model: "fixture/model" });
    expect(delegated.message.details.results[0].cwd).toBe(fs.realpathSync.native(dir));
    expect(JSON.stringify(delegated.message)).toContain("CHILD_OK");

    const declaration = requests[0].tools.map((candidate: any) => candidate.function ?? candidate).find((candidate: any) => candidate.name === "subagent");
    expect(declaration.description).toContain("Delegate a self-contained task");
    expect(declaration.strict).toBe(true);
    expect(declaration.parameters.additionalProperties).toBe(false);
    expect(declaration.parameters.required).toContain("prompt");
    expect(declaration.parameters.properties.prompt.type).toBe("string");
    expect(JSON.stringify(declaration.parameters)).not.toMatch(/"(?:minLength|maxLength|uniqueItems|pattern|minimum|maximum|minItems|maxItems)":/);

    const childRequests = requests.filter((request) => request.tools?.length === 1 && (request.tools[0].function ?? request.tools[0]).name === "read");
    expect(childRequests).toHaveLength(2);
    const firstChildInput = JSON.stringify(childRequests[0].messages ?? childRequests[0].input);
    expect(firstChildInput).not.toContain("PARENT_SENTINEL");
    expect(firstChildInput).toContain("/capture CHILD_SENTINEL");
    expect(JSON.stringify(childRequests[1].messages ?? childRequests[1].input)).toContain("FILE_SENTINEL");
    expect(fs.existsSync(path.join(dir, "command-ran"))).toBe(false);
  } finally {
    proc?.kill();
    server.stop(true);
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

for (const abort of [false, true]) test(abort
  ? "background completion does not restart an aborted real RPC parent"
  : "real RPC parent receives a background report in a new turn", async () => {
  const [major, minor] = VERSION.split(".").map(Number);
  const hasLedger = major! > 1 || minor! >= 8; // Pi added appendUsage in 1.8.
  const childResponded = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  let abortParent: (() => void) | undefined;
  const releaseChild = Promise.withResolvers<void>();
  let spawned = false;
  let idleReturned = false;
  let sawReportRequest = false;
  using fixture = realRpcFixture(async (body) => {
    const text = JSON.stringify(body.messages);
    if (text.includes("CHILD_SENTINEL") && !text.includes("PARENT_SENTINEL")) {
      await releaseChild.promise;
      childResponded.resolve();
      return { content: "CHILD_REPORT" };
    }
    if (!spawned) {
      spawned = true;
      return { tool_calls: [{ index: 0, id: "spawn_child", type: "function", function: {
        name: "subagent", arguments: JSON.stringify({ prompt: "CHILD_SENTINEL background task", tools: [], background: true, persist: false }),
      } }] };
    }
    if (text.includes("CHILD_REPORT")) {
      sawReportRequest = true;
      return { content: "PARENT_GOT_REPORT" };
    }
    if (!idleReturned) {
      idleReturned = true;
      if (abort) {
        abortParent?.();
        await releaseParent.promise;
      }
      return { content: "PARENT_IDLE" };
    }
    return { content: "UNEXPECTED" };
  });
  const cli = path.resolve(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
  const extension = path.resolve(import.meta.dir, "../extensions/pi-subagents/index.ts");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { createInterface } = await import("node:readline");
  const proc = spawn("node", [cli, "--mode", "rpc", "--no-session", "--tools", "subagent,subagent_control", "--model", "fixture/model", "-e", extension], {
    cwd: fixture.dir, env: { ...process.env, HOME: fixture.dir, PI_SUBAGENT_DEPTH: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(proc, "close");
  const errors: Buffer[] = [];
  proc.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  proc.stdin.on("error", () => {});
  const deadline = setTimeout(() => proc.kill(), 40_000);
  const events = createInterface({ input: proc.stdout });
  let settled = 0;
  let customReport = false;
  let usageEntry = false;
  abortParent = () => { proc.stdin.write('{"type":"abort"}\n'); };
  const prompt = (message: string) => proc.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
  try {
    prompt("PARENT_SENTINEL");
    for await (const line of events) {
      const event = JSON.parse(line);
      if (event.type === "message_end" && event.message.role === "custom" && event.message.customType === "subagent-result") {
        customReport = true;
      }
      if (event.type === "entry_appended" && event.entry?.type === "usage" && event.entry.kind === "subagent") {
        usageEntry = true;
        if (abort) {
          // The child's completion has now reached the parent. Leave the RPC
          // session open past the scheduled report flush to detect an unwanted turn.
          await Bun.sleep(250);
          break;
        }
      }
      if (event.type !== "agent_settled") continue;
      if (++settled === 1) {
        expect(event.aborted).toBe(abort);
        releaseParent.resolve();
        releaseChild.resolve();
        if (abort && !hasLedger) {
          await childResponded.promise;
          await Bun.sleep(500);
          break;
        }
      } else {
        break;
      }
    }
    expect({ settled, sawReportRequest, customReport, usageEntry, stderr: Buffer.concat(errors).toString() })
      .toEqual({ settled: abort ? 1 : 2, sawReportRequest: !abort, customReport: !abort, usageEntry: hasLedger, stderr: "" });
  } finally {
    releaseParent.resolve();
    releaseChild.resolve();
    proc.stdin.end();
    await closed;
    clearTimeout(deadline);
  }
}, 60_000);

test("real Pi parent inspects and stops a background child through subagent_control", async () => {
  const dir = tempDir();
  const releaseChild = Promise.withResolvers<void>();
  const requests: any[] = [];
  let parentDone = false;
  let extraRequest = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const bytes = Buffer.from(await request.arrayBuffer());
      const body = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString()) as any;
      requests.push(body);
      const messages = body.messages ?? body.input;
      const text = JSON.stringify(messages);
      const isParent = text.includes("PARENT_SENTINEL");
      const isChild = text.includes("CHILD_SENTINEL") && !isParent;
      if (isChild) {
        await releaseChild.promise;
        return stream({ content: "CHILD_NEVER_DONE" });
      }
      if (parentDone) {
        extraRequest = true;
        return stream({ content: "UNEXPECTED" });
      }
      const toolResults = messages.filter((message: any) => message.role === "tool");
      const lastTool = toolResults.length ? String(toolResults.at(-1).content ?? "") : "";
      const toolDecl = (name: string) => body.tools?.map((candidate: any) => candidate.function ?? candidate).find((candidate: any) => candidate.name === name);
      const args = (name: string, input: any) => JSON.stringify({
        ...Object.fromEntries(Object.keys(toolDecl(name)?.parameters.properties ?? {}).map((key) => [key, null])),
        ...input,
      });
      if (toolResults.length === 0) {
        return stream({ tool_calls: [{ index: 0, id: "spawn", type: "function", function: {
          name: "subagent", arguments: args("subagent", { prompt: "CHILD_SENTINEL wait", tools: [], background: true }),
        } }] });
      }
      const handle = /Started child (sa-\d+)/.exec(JSON.stringify(messages))?.[1];
      if (!handle) return stream({ content: "MISSING_HANDLE" });
      if (toolResults.length === 1) {
        return stream({ tool_calls: [{ index: 0, id: "status", type: "function", function: {
          name: "subagent_control", arguments: args("subagent_control", { action: "status", id: handle }),
        } }] });
      }
      if (toolResults.length === 2) {
        return stream({ tool_calls: [{ index: 0, id: "stop", type: "function", function: {
          name: "subagent_control", arguments: args("subagent_control", { action: "stop", id: handle }),
        } }] });
      }
      parentDone = true;
      return stream({ content: lastTool.includes("cancelled") ? "PARENT_DONE" : "STOP_FAILED" });
    },
  });
  function stream(delta: any) {
    const chunk = (part: any, finishReason: string | null) => `data: ${JSON.stringify({
      id: "completion", object: "chat.completion.chunk", created: 0, model: "model",
      choices: [{ index: 0, delta: part, finish_reason: finishReason }],
      usage: finishReason ? { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } : undefined,
    })}\n\n`;
    return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, delta.tool_calls ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  }
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const saved = { ...process.env };
  try {
    fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "test-only",
      models: [{ id: "model", contextWindow: 128000, maxTokens: 1024, compat: { supportsStrictMode: true } }],
    } } }));
    process.env.HOME = dir;
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_OFFLINE = "1";
    process.env.PI_SKIP_VERSION_CHECK = "1";
    delete process.env.PI_SUBAGENT_CLI;
    const cli = path.resolve(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
    const extension = path.resolve(import.meta.dir, "../extensions/pi-subagents/index.ts");
    proc = Bun.spawn([
      "node", cli, "--mode", "json", "-p", "--no-session", "--extension", extension,
      "--tools", "subagent,subagent_control", "--model", "fixture/model",
      "PARENT_SENTINEL: delegate then inspect and stop.",
    ], {
      cwd: dir, env: { ...process.env, PI_SUBAGENT_DEPTH: "0" }, stdout: "pipe", stderr: "pipe",
    });
    const stdout = new Response(proc.stdout as ReadableStream).text();
    const stderr = new Response(proc.stderr as ReadableStream).text();
    const deadline = setTimeout(() => proc?.kill(), 25_000);
    const exit = await proc.exited;
    clearTimeout(deadline);
    const out = await stdout;
    const err = await stderr;
    expect({ exit, stderr: err }).toEqual({ exit: 0, stderr: "" });
    expect(out).toContain("PARENT_DONE");
    expect(extraRequest).toBe(false);
    const events = out.trim().split("\n").map((line) => JSON.parse(line));
    const controlResults = events.filter((event) => event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName === "subagent_control");
    expect(controlResults).toHaveLength(2);
    expect(JSON.stringify(controlResults[0].message)).toContain("running");
    expect(controlResults[1].message.details.results[0].status).toBe("cancelled");
    const declaration = requests[0].tools.map((candidate: any) => candidate.function ?? candidate).find((candidate: any) => candidate.name === "subagent_control");
    expect(declaration.description).toContain("Control subagent children");
    expect(declaration.strict).toBe(true);
    expect(declaration.parameters.required).toContain("action");
  } finally {
    releaseChild.resolve();
    proc?.kill();
    server.stop(true);
    Object.assign(process.env, saved);
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

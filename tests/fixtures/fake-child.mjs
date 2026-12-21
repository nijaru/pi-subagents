import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const argValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const startupMode = process.env.FAKE_CHILD_STARTUP ?? "";
const sessionIndex = args.indexOf("--session");
if (sessionIndex >= 0 && args[sessionIndex + 1]) {
  const sessionFile = args[sessionIndex + 1];
  if (!fs.existsSync(sessionFile)) {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: "fake-session", timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\n");
  } else {
    fs.appendFileSync(sessionFile, JSON.stringify({ type: "message", role: "user", content: "follow-up" }) + "\n");
  }
}
fs.writeFileSync(path.join(process.cwd(), `.fake-child-${process.pid}.json`), JSON.stringify({
  args,
  cwd: process.cwd(),
  toolsEnv: process.env.PI_SUBAGENT_TOOLS ?? null,
  depth: process.env.PI_SUBAGENT_DEPTH ?? null,
  runId: process.env.PI_SUBAGENT_RUN_ID ?? null,
  sessionId: process.env.PI_SESSION_ID ?? null,
}));

const usage = {
  input: 4, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 7,
  cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0, total: 0.35 },
};
const toolUsage = {
  input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4,
  cost: { input: 0.03, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.05 },
};

const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const respond = (id, command, data) => send({ id, type: "response", command, success: true, data });
const responseError = (id, command, error) => send({ id, type: "response", command, success: false, error });
const assistant = (text, stopReason = "stop", extra = {}) => ({
  role: "assistant", content: text, api: "openai-completions", provider: "fixture", model: "model",
  timestamp: Date.now(), stopReason, usage, ...extra,
});
const settle = (aborted = false) => send({ type: "agent_settled", aborted });

let mode = "ok";
let message = "";
let steerHandler;

function emitAnswer(text, stopReason = "stop", extra = {}) {
  send({ type: "turn_start" });
  send({ type: "message_start", message: { role: "assistant", content: [] } });
  send({ type: "message_update", usage, assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  send({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(0, Math.max(0, Math.ceil(text.length / 2))) } });
  send({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(Math.ceil(text.length / 2)) } });
  send({ type: "message_update", usage, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } });
  send({ type: "message_end", message: assistant(text, stopReason, extra) });
}

function runScenario() {
  if (mode === "descendant") {
    const descendant = spawn(process.execPath, ["-e", `
      process.on("SIGTERM", () => {});
      process.stdout.write("ready");
      setTimeout(() => process.exit(0), 15000);
    `], { stdio: ["ignore", "pipe", "ignore"] });
    descendant.stdout.once("data", () => {
      emitAnswer(String(descendant.pid));
      settle();
    });
    return;
  }
  if (mode === "fail") {
    emitAnswer("", "error", { errorMessage: "Invalid API key" });
    settle();
    return;
  }
  if (mode === "length") {
    emitAnswer("PARTIAL", "length");
    settle();
    return;
  }
  if (mode === "stream-abort") {
    send({ type: "message_start", message: { role: "assistant", content: [] } });
    send({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "PARTIAL_STREAM" } });
    settle(true);
    return;
  }
  if (mode === "eof") {
    emitAnswer("VISIBLE_BEFORE_EOF");
    process.stdout.end();
    return;
  }
  if (mode === "exit") {
    process.exit(3);
  }
  if (mode === "malformed") {
    process.stdout.write("not json\n");
    return;
  }
  if (mode === "stall") return;
  if (mode === "steer") {
    emitAnswer("FIRST");
    steerHandler = (text) => {
      emitAnswer(`STEERED:${text}`);
      settle();
    };
    return;
  }
  if (mode === "tools") {
    send({ type: "turn_start" });
    send({ type: "message_end", message: assistant([], "toolUse", { content: [
      { type: "text", text: "TOOL_NARRATION" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "x" } },
    ] }) });
    send({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "x" } });
    send({ type: "tool_execution_end", toolCallId: "call-1", toolName: "read", result: { content: [{ type: "text", text: "SECRET_RESULT" }] }, isError: false });
    send({ type: "message_end", message: { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "SECRET_RESULT" }], isError: false, timestamp: Date.now(), usage: toolUsage } });
    emitAnswer("FINAL_ANSWER");
    settle();
    return;
  }
  if (mode === "slow") {
    setTimeout(() => { emitAnswer("SLOW_DONE"); settle(); }, 250);
    return;
  }
  if (mode === "alias") {
    emitAnswer("ALIAS_DONE", "stop", { model: "actual-model" });
    settle();
    return;
  }
  emitAnswer(`OK:${message}`);
  settle();
}

function startPrompt(command) {
  message = command.message ?? "";
  if (message.includes("SCENARIO_BATCH")) {
    const response = { type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } };
    const answer = { type: "message_end", message: assistant("ANSWER") };
    const settled = { type: "agent_settled", aborted: false };
    let records = [response, answer, settled];
    if (message.includes("REJECT")) {
      records = [answer, settled, { ...response, success: false, error: "preflight rejected" }];
    } else if (message.includes("HANDLED")) {
      response.data.disposition = "handled";
    } else if (message.includes("QUEUED")) {
      response.data.disposition = "queued";
    } else if (message.includes("UNRELATED")) {
      records.unshift({ type: "message_end", message: assistant("UNRELATED") }, settled);
    } else if (message.includes("NO_ACK")) {
      records.shift();
    }
    process.stdout.write(records.map(record => JSON.stringify(record)).join("\n") + "\n");
    if (message.includes("NO_ACK")) process.stdout.end();
    return;
  }
  if (message.includes("SCENARIO_ACCOUNT")) {
    send({ type: "entry_appended", entry: { type: "usage", usage: toolUsage } });
    respond(command.id, "prompt", { disposition: "started" });
    send({ type: "tool_execution_start", toolName: "read" });
    return;
  }
  if (message.includes("SCENARIO_PREFLIGHT")) {
    fs.writeFileSync("preflight", "");
    return;
  }
  if (message.includes("SCENARIO_DESCENDANT")) mode = "descendant";
  else if (message.includes("SCENARIO_FAIL")) mode = "fail";
  else if (message.includes("SCENARIO_LENGTH")) mode = "length";
  else if (message.includes("SCENARIO_STREAM_ABORT")) mode = "stream-abort";
  else if (message.includes("SCENARIO_EOF")) mode = "eof";
  else if (message.includes("SCENARIO_EXIT")) mode = "exit";
  else if (message.includes("SCENARIO_MALFORMED")) mode = "malformed";
  else if (message.includes("SCENARIO_STALL")) mode = "stall";
  else if (message.includes("SCENARIO_STEER")) mode = "steer";
  else if (message.includes("SCENARIO_TOOLS")) mode = "tools";
  else if (message.includes("SCENARIO_SLOW")) mode = "slow";
  else if (message.includes("SCENARIO_ALIAS_MODEL")) mode = "alias";
  else mode = "ok";
  respond(command.id, "prompt", { disposition: "started" });
  setImmediate(runScenario);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    if (command.type === "get_state") {
      if (startupMode === "hang") {
        // Deliberately never respond, simulating a wedged child startup.
      } else if (startupMode === "error") {
        responseError(command.id, "get_state", "startup exploded");
      } else {
        if (args.includes("--extension")) {
          send({ type: "extension_ui_request", id: "guard", method: "setStatus", statusKey: "pi-subagents:tools", statusText: "ready" });
        }
        const modelArg = argValue("--model") ?? "fixture/model";
        const separator = modelArg.indexOf("/");
        const provider = separator > 0 ? modelArg.slice(0, separator) : "fixture";
        const id = separator > 0 ? modelArg.slice(separator + 1) : modelArg;
        respond(command.id, "get_state", { model: { provider, id }, thinkingLevel: argValue("--thinking") ?? "medium" });
      }
    } else if (command.type === "prompt") {
      startPrompt(command);
    } else if (command.type === "steer") {
      respond(command.id, "steer", { disposition: "queued" });
      const text = String(command.message ?? "").replace(/^Steering instruction:\n\n/, "");
      if (steerHandler) steerHandler(text);
    } else {
      responseError(command.id, command.type, `Unsupported fake command: ${command.type}`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));

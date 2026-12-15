/** Local stdio MCP server. Delay discovery until after the child starts its prompt. */
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id == null) continue;
  let result;
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, serverInfo: { name: "demo", version: "1" }, capabilities: { tools: {} } };
  } else if (method === "tools/list") {
    await delay(250);
    result = { tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }] };
  } else if (method === "tools/call") {
    result = { content: [{ type: "text", text: "MCP_PONG" }] };
  } else {
    result = {};
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

#!/usr/bin/env node

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../bin/chatgpt-figma-mcp.mjs", import.meta.url));
const child = spawn(process.execPath, [serverPath], {
  env: process.env,
  stdio: ["pipe", "pipe", "pipe"],
});

const pending = new Map();
let stdout = "";
let stderr = "";

function finish(error) {
  for (const waiter of pending.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
  pending.clear();
  child.kill();
}

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  let lineEnd;
  while ((lineEnd = stdout.indexOf("\n")) !== -1) {
    const line = stdout.slice(0, lineEnd).trim();
    stdout = stdout.slice(lineEnd + 1);
    if (!line) continue;

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      finish(new Error(`MCP server returned invalid JSON: ${error.message}`));
      return;
    }

    const waiter = pending.get(message.id);
    if (!waiter) continue;
    clearTimeout(waiter.timer);
    pending.delete(message.id);
    if (message.error) {
      waiter.reject(new Error(message.error.message || "MCP error"));
    } else {
      waiter.resolve(message.result);
    }
  }
});

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr += chunk;
});

child.on("exit", (code) => {
  if (pending.size > 0) {
    finish(new Error(`MCP server exited early with code ${code}: ${stderr.trim()}`));
  }
});

function request(id, method, params = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}: ${stderr.trim()}`));
      child.kill();
    }, 60000);
    pending.set(id, { resolve, reject, timer });
  });
}

try {
  await request(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0.1.0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  const result = await request(2, "tools/list");
  const tools = result.tools || [];
  if (tools.length === 0) {
    throw new Error("No Figma tools returned");
  }

  console.log(JSON.stringify({
    ok: true,
    toolCount: tools.length,
    firstTools: tools.slice(0, 5).map((tool) => tool.name),
  }, null, 2));
  child.kill();
} catch (error) {
  console.error(error.message);
  child.kill();
  process.exitCode = 1;
}

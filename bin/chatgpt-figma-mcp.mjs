#!/usr/bin/env node

import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FIGMA_CONNECTOR_ID = "connector_68df038e0ba48191908c8434991bbac2";
const DEFAULT_AUTH_FILE = path.join(os.homedir(), ".codex", "auth.json");
const DEFAULT_MCP_URL = "https://chatgpt.com/backend-api/wham/apps";
const DEFAULT_REFRESH_URL = "https://auth.openai.com/oauth/token";
// Public OAuth client id used by Codex ChatGPT login. The proxy does not run
// Codex; it only keeps the shared ChatGPT auth file usable after token expiry.
const DEFAULT_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_REFRESH_WINDOW_SECONDS = 300;

const AUTH_FILE = process.env.CODEX_AUTH_FILE || DEFAULT_AUTH_FILE;
const MCP_URL = process.env.CHATGPT_CONNECTORS_MCP_URL || DEFAULT_MCP_URL;
const REFRESH_URL = process.env.CHATGPT_AUTH_TOKEN_URL || DEFAULT_REFRESH_URL;
const CODEX_CLIENT_ID = process.env.CODEX_CLIENT_ID || DEFAULT_CODEX_CLIENT_ID;

let nextRequestId = 1;
let cachedTools;
let exposedToUpstream = new Map();
let refreshPromise;

function log(message) {
  if (process.env.CHATGPT_FIGMA_MCP_DEBUG) {
    process.stderr.write(`[chatgpt-figma-mcp] ${message}\n`);
  }
}

function writeJson(message) {
  const response =
    message.id === undefined || message.jsonrpc
      ? message
      : { jsonrpc: "2.0", ...message };
  const body = JSON.stringify(response);
  process.stdout.write(`${body}\n`);
}

function readAuthFile() {
  const auth = JSON.parse(fs.readFileSync(AUTH_FILE, "utf8"));
  if (auth.auth_mode !== "chatgpt") {
    throw new Error(`${AUTH_FILE} is not a ChatGPT auth file`);
  }
  if (!auth.tokens?.access_token) {
    throw new Error(`${AUTH_FILE} is missing tokens.access_token`);
  }
  return auth;
}

function decodeJwtPayload(token) {
  const payload = token.split(".")[1];
  if (!payload) return {};
  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
}

function accessTokenExpiresSoon(accessToken) {
  const exp = Number(decodeJwtPayload(accessToken).exp || 0);
  if (!exp) return false;
  return exp - Math.floor(Date.now() / 1000) <= TOKEN_REFRESH_WINDOW_SECONDS;
}

async function refreshAuthTokens(auth) {
  if (!auth.tokens?.refresh_token) {
    throw new Error("ChatGPT access token expired and refresh_token is missing");
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: auth.tokens.refresh_token,
    client_id: CODEX_CLIENT_ID,
  });

  const response = await fetch(REFRESH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`ChatGPT token refresh failed with HTTP ${response.status}`);
  }

  const refreshed = JSON.parse(text);
  if (!refreshed.access_token) {
    throw new Error("ChatGPT token refresh response did not include access_token");
  }

  const nextAuth = {
    ...auth,
    tokens: {
      ...auth.tokens,
      access_token: refreshed.access_token,
      id_token: refreshed.id_token || auth.tokens.id_token,
      refresh_token: refreshed.refresh_token || auth.tokens.refresh_token,
    },
    last_refresh: new Date().toISOString(),
  };

  const tempFile = `${AUTH_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tempFile, `${JSON.stringify(nextAuth, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(tempFile, AUTH_FILE);
  return nextAuth;
}

async function getAccessToken() {
  let auth = readAuthFile();
  if (!accessTokenExpiresSoon(auth.tokens.access_token)) {
    return auth.tokens.access_token;
  }

  refreshPromise ||= refreshAuthTokens(auth).finally(() => {
    refreshPromise = undefined;
  });
  auth = await refreshPromise;
  return auth.tokens.access_token;
}

async function remoteRequest(method, params = {}, retryAfterAuthFailure = true) {
  const token = await getAccessToken();
  const id = nextRequestId++;
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  const text = await response.text();
  if ((response.status === 401 || response.status === 403) && retryAfterAuthFailure) {
    log(`auth failure from upstream (${response.status}); forcing token refresh`);
    await refreshAuthTokens(readAuthFile());
    return remoteRequest(method, params, false);
  }

  if (!response.ok) {
    throw new Error(`ChatGPT connectors MCP returned HTTP ${response.status}`);
  }

  let message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    throw new Error(`ChatGPT connectors MCP returned invalid JSON: ${error.message}`);
  }

  if (message.error) {
    throw new Error(message.error.message || "ChatGPT connectors MCP error");
  }

  return message.result;
}

function isFigmaTool(tool) {
  return (
    tool?.name?.startsWith("figma_") ||
    tool?._meta?.connector_id === FIGMA_CONNECTOR_ID
  );
}

function exposeTool(upstreamTool) {
  const upstreamName = upstreamTool.name;
  const exposedName = upstreamName.replace(/^figma_/, "");
  exposedToUpstream.set(exposedName, upstreamName);
  exposedToUpstream.set(upstreamName, upstreamName);

  return {
    name: exposedName,
    title: upstreamTool.title?.replace(/^Figma_/, "") || exposedName,
    description: upstreamTool.description || "",
    inputSchema: upstreamTool.inputSchema || { type: "object", properties: {} },
    outputSchema: upstreamTool.outputSchema,
    annotations: upstreamTool.annotations,
  };
}

async function listFigmaTools() {
  if (!cachedTools) {
    const result = await remoteRequest("tools/list");
    exposedToUpstream = new Map();
    cachedTools = (result.tools || [])
      .filter(isFigmaTool)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(exposeTool);

    if (cachedTools.length === 0) {
      throw new Error("ChatGPT connectors MCP did not return any Figma tools");
    }
  }
  return cachedTools;
}

async function callTool(name, args) {
  await listFigmaTools();
  const upstreamName = exposedToUpstream.get(name) || `figma_${name}`;
  return remoteRequest("tools/call", {
    name: upstreamName,
    arguments: args || {},
  });
}

function filterFigmaResources(resources) {
  return (resources || []).filter((resource) => {
    return (
      typeof resource.uri === "string" &&
      (resource.uri.includes("figma") || resource.uri.includes(FIGMA_CONNECTOR_ID))
    );
  });
}

async function handleRequest(message) {
  const { id, method, params = {} } = message;
  if (id === undefined) return;
  log(`request ${method}`);

  try {
    if (method === "initialize") {
      writeJson({
        id,
        result: {
          protocolVersion: params.protocolVersion || "2025-03-26",
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: false, listChanged: true },
          },
          serverInfo: {
            name: "chatgpt-figma",
            title: "ChatGPT Figma",
            version: "0.1.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      writeJson({ id, result: {} });
      return;
    }

    if (method === "tools/list") {
      writeJson({ id, result: { tools: await listFigmaTools() } });
      return;
    }

    if (method === "tools/call") {
      writeJson({
        id,
        result: await callTool(params.name, params.arguments),
      });
      return;
    }

    if (method === "resources/list") {
      const result = await remoteRequest("resources/list", params);
      writeJson({ id, result: { resources: filterFigmaResources(result.resources) } });
      return;
    }

    if (method === "resources/templates/list") {
      const result = await remoteRequest("resources/templates/list", params);
      writeJson({ id, result });
      return;
    }

    if (method === "resources/read") {
      writeJson({ id, result: await remoteRequest("resources/read", params) });
      return;
    }

    writeJson({
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (error) {
    writeJson({
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

let inputBuffer = Buffer.alloc(0);

function findHeaderEnd(buffer) {
  const crlf = buffer.indexOf("\r\n\r\n");
  const lf = buffer.indexOf("\n\n");
  if (crlf === -1) return lf === -1 ? null : { index: lf, length: 2 };
  if (lf === -1) return { index: crlf, length: 4 };
  return crlf < lf ? { index: crlf, length: 4 } : { index: lf, length: 2 };
}

function parseMessages() {
  for (;;) {
    const headerEnd = findHeaderEnd(inputBuffer);
    const newline = inputBuffer.indexOf("\n");

    if (
      inputBuffer.slice(0, Math.min(inputBuffer.length, 32)).toString().startsWith("Content-Length:")
    ) {
      if (!headerEnd) return;

      const header = inputBuffer.slice(0, headerEnd.index).toString();
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        inputBuffer = inputBuffer.slice(headerEnd.index + headerEnd.length);
        continue;
      }

      const contentLength = Number(match[1]);
      const messageStart = headerEnd.index + headerEnd.length;
      const messageEnd = messageStart + contentLength;
      if (inputBuffer.length < messageEnd) return;

      const raw = inputBuffer.slice(messageStart, messageEnd).toString();
      inputBuffer = inputBuffer.slice(messageEnd);
      try {
        handleRequest(JSON.parse(raw));
      } catch (error) {
        log(`failed to parse framed JSON: ${error.message}`);
      }
      continue;
    }

    if (newline === -1) return;

    const raw = inputBuffer.slice(0, newline).toString().trim();
    inputBuffer = inputBuffer.slice(newline + 1);
    if (!raw) continue;
    try {
      handleRequest(JSON.parse(raw));
    } catch (error) {
      log(`failed to parse line JSON: ${error.message}`);
    }
  }
}

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  parseMessages();
});

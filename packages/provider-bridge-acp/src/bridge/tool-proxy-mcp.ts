import { dynamicToolSchema } from "@bb/domain";
import type { DynamicTool } from "@bb/domain";
import {
  buildBridgeToolCallContent as experimental_buildBridgeToolCallContent,
  providerToolCallCancellationSchema,
  PROVIDER_TOOL_CALL_CANCELLED_METHOD,
  readBoundedLines,
} from "@bb/provider-bridge-protocol/bridge-kit";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  BRIDGE_CALL_TOOL_NAME,
  BRIDGE_SEARCH_TOOL_NAME,
  planBridgeToolListing,
  readProxiedToolCall,
  searchDeferredTools,
  type BridgeToolListing,
} from "./deferred-tools.js";

export const ACP_BRIDGE_MCP_SERVER_NAME = "bb-bridge";

const ENV_HOST = "BB_ACP_DYNAMIC_TOOL_HOST";
const ENV_PORT = "BB_ACP_DYNAMIC_TOOL_PORT";
const ENV_TOKEN = "BB_ACP_DYNAMIC_TOOL_TOKEN";
const ENV_THREAD_ID = "BB_ACP_DYNAMIC_TOOL_THREAD_ID";
const ENV_TOOLS_FILE = "BB_ACP_DYNAMIC_TOOLS_FILE";
const ENV_PROGRESS_INTERVAL_MS = "BB_ACP_DYNAMIC_TOOL_PROGRESS_INTERVAL_MS";
const ENV_DEFER_TOOLS = "BB_ACP_DYNAMIC_TOOLS_DEFERRED";

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export interface AcpHttpMcpServerConfig {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

interface BuildAcpMcpServerConfigArgs {
  bridgeArgs: string[];
  command: string;
  deferTools: boolean;
  dynamicTools: readonly DynamicTool[];
  host: string;
  port: number;
  runtimeEnv: { name: string; value: string }[];
  threadId: string;
  token: string;
}

export const dynamicToolBridgeRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("initialized"),
    threadId: z.string().min(1),
    token: z.string().min(1),
    toolCount: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("toolCall"),
    arguments: z.record(z.string(), z.unknown()).default({}),
    callId: z.string().min(1),
    threadId: z.string().min(1),
    token: z.string().min(1),
    tool: z.string().min(1),
  }),
]);

type BridgeRequest = z.input<typeof dynamicToolBridgeRequestSchema>;

type BridgeRequestPayload = BridgeRequest extends infer R
  ? R extends unknown
    ? Omit<R, "threadId" | "token">
    : never
  : never;

const bridgeToolCallResponseSchema = z.union([
  z.object({
    ok: z.literal(true),
    content: z.string(),
    contentBlocks: z
      .array(
        z.discriminatedUnion("type", [
          z.object({ type: z.literal("text"), text: z.string() }),
          z.object({
            type: z.literal("image"),
            data: z.string(),
            mimeType: z.string(),
          }),
        ]),
      )
      .optional(),
    images: z
      .array(z.object({ data: z.string(), mimeType: z.string() }))
      .default([]),
    isError: z.boolean().optional(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
type BridgeToolCallResponse = z.infer<typeof bridgeToolCallResponseSchema>;

const jsonRpcMessageSchema = z.object({
  id: z.union([z.string(), z.number().int()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
});
type JsonRpcMessage = z.infer<typeof jsonRpcMessageSchema>;

interface McpServerEnvironment {
  host: string;
  listing: BridgeToolListing;
  port: number;
  progressIntervalMs: number | undefined;
  threadId: string;
  token: string;
  tools: DynamicTool[];
}

let nextMcpToolCallId = 0;

const TOOL_CALL_PROGRESS_INTERVAL_MS = 15_000;

let toolsDirectory: string | undefined;

function writeToolsFile(tools: readonly DynamicTool[]): string {
  if (toolsDirectory === undefined) {
    toolsDirectory = mkdtempSync(join(tmpdir(), "bb-acp-tools-"));
    process.once("exit", () => {
      if (toolsDirectory !== undefined) {
        rmSync(toolsDirectory, { recursive: true, force: true });
      }
    });
  }
  const json = JSON.stringify(tools);
  const hash = createHash("sha256").update(json).digest("hex");
  const path = join(toolsDirectory, `${hash}.json`);
  if (!existsSync(path)) {
    writeFileSync(path, json, { mode: 0o600, flag: "wx" });
  }
  return path;
}

export function buildAcpMcpServerConfig(
  args: BuildAcpMcpServerConfigArgs,
): AcpMcpServerConfig {
  return {
    name: ACP_BRIDGE_MCP_SERVER_NAME,
    command: args.command,
    args: args.bridgeArgs,
    env: [
      ...args.runtimeEnv,
      { name: ENV_HOST, value: args.host },
      { name: ENV_PORT, value: String(args.port) },
      { name: ENV_TOKEN, value: args.token },
      { name: ENV_THREAD_ID, value: args.threadId },
      { name: ENV_TOOLS_FILE, value: writeToolsFile(args.dynamicTools) },
      ...(args.deferTools ? [{ name: ENV_DEFER_TOOLS, value: "1" }] : []),
    ],
  };
}

function readEnvironment(): McpServerEnvironment {
  const port = Number(process.env[ENV_PORT]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${ENV_PORT} must be a positive integer`);
  }
  const host = process.env[ENV_HOST];
  const token = process.env[ENV_TOKEN];
  const threadId = process.env[ENV_THREAD_ID];
  const toolsFile = process.env[ENV_TOOLS_FILE];
  if (!host || !token || !threadId || !toolsFile) {
    throw new Error("Missing ACP dynamic tool MCP server environment");
  }
  const parsedTools = JSON.parse(readFileSync(toolsFile, "utf8")) as unknown;
  const tools = dynamicToolSchema.array().parse(parsedTools);
  const rawProgressInterval = process.env[ENV_PROGRESS_INTERVAL_MS];
  const progressIntervalMs =
    rawProgressInterval !== undefined && Number(rawProgressInterval) > 0
      ? Number(rawProgressInterval)
      : undefined;
  return {
    host,
    listing: planBridgeToolListing(tools, process.env[ENV_DEFER_TOOLS] === "1"),
    port,
    progressIntervalMs,
    threadId,
    token,
    tools,
  };
}

function writeJson(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function mcpToolCallId(toolName: string): string {
  nextMcpToolCallId += 1;
  return `acp-mcp-${toolName}-${Date.now()}-${nextMcpToolCallId}`;
}

function callBridge(
  env: McpServerEnvironment,
  request: BridgeRequestPayload,
  signal?: AbortSignal,
): Promise<BridgeToolCallResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: env.host, port: env.port });
    const abort = () => {
      socket.destroy();
      reject(new Error("ACP dynamic tool call cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    socket.once("close", () => signal?.removeEventListener("abort", abort));
    if (signal?.aborted) abort();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const payload: BridgeRequest = {
        ...request,
        threadId: env.threadId,
        token: env.token,
      };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = buffer.slice(0, newlineIndex);
      socket.end();
      try {
        resolve(bridgeToolCallResponseSchema.parse(JSON.parse(line)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on("error", reject);
    socket.on("end", () => {
      if (!buffer.includes("\n")) {
        reject(new Error("ACP dynamic tool bridge closed without a response"));
      }
    });
  });
}

function objectParams(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

function readProgressToken(params: unknown): string | number | null {
  const meta = objectParams(objectParams(params)._meta).progressToken;
  return typeof meta === "string" || typeof meta === "number" ? meta : null;
}

function startProgressHeartbeat(args: {
  intervalMs?: number;
  progressToken: string | number;
  write: (message: unknown) => void;
}): () => void {
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    args.write({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: args.progressToken, progress },
    });
  }, args.intervalMs ?? TOOL_CALL_PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

async function handleRequest(
  env: McpServerEnvironment,
  message: JsonRpcMessage,
  pending: Map<string | number, AbortController>,
  write: (message: unknown) => void,
  disconnectSignal?: AbortSignal,
): Promise<void> {
  const writeResult = (id: string | number, result: unknown): void =>
    write({ jsonrpc: "2.0", id, result });
  const writeError = (id: string | number, code: number, error: string): void =>
    write({ jsonrpc: "2.0", id, error: { code, message: error } });
  if (message.method === PROVIDER_TOOL_CALL_CANCELLED_METHOD) {
    const cancellation = providerToolCallCancellationSchema.safeParse(
      message.params,
    );
    if (cancellation.success) pending.get(cancellation.data.requestId)?.abort();
    return;
  }
  if (message.id === undefined || message.method === undefined) {
    return;
  }

  switch (message.method) {
    case "initialize":
      writeResult(message.id, {
        protocolVersion:
          typeof objectParams(message.params).protocolVersion === "string"
            ? objectParams(message.params).protocolVersion
            : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: ACP_BRIDGE_MCP_SERVER_NAME, version: "1.0.0" },
      });
      void callBridge(env, {
        kind: "initialized",
        toolCount: env.tools.length,
      }).catch((error) => {
        process.stderr.write(
          `bb-bridge MCP: failed to report initialize: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      });
      return;

    case "tools/list":
      writeResult(message.id, {
        tools: env.listing.listed.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
      return;

    case "tools/call": {
      if (pending.has(message.id)) return;
      const params = objectParams(message.params);
      const name = typeof params.name === "string" ? params.name : "";
      const rawArguments = params.arguments;
      const deferring = env.listing.deferred.length > 0;
      if (deferring && name === BRIDGE_SEARCH_TOOL_NAME) {
        const found = searchDeferredTools(env.listing, rawArguments ?? {});
        writeResult(message.id, {
          content: [{ type: "text", text: found.text }],
          ...(found.isError ? { isError: true } : {}),
        });
        return;
      }
      let toolName = name;
      let toolArguments: Record<string, unknown> =
        rawArguments &&
        typeof rawArguments === "object" &&
        !Array.isArray(rawArguments)
          ? (rawArguments as Record<string, unknown>)
          : {};
      if (deferring && name === BRIDGE_CALL_TOOL_NAME) {
        const proxied = readProxiedToolCall(rawArguments);
        const known =
          proxied.ok &&
          env.tools.some((candidate) => candidate.name === proxied.name);
        if (!known) {
          writeResult(message.id, {
            content: [
              {
                type: "text",
                text: proxied.ok
                  ? `No bb tool is named "${proxied.name}". Find tools with ${BRIDGE_SEARCH_TOOL_NAME}.`
                  : proxied.error,
              },
            ],
            isError: true,
          });
          return;
        }
        toolName = proxied.name;
        toolArguments = proxied.arguments;
      }
      const tool = env.tools.find((candidate) => candidate.name === toolName);
      if (!tool) {
        writeError(message.id, -32602, `Unknown tool: ${name}`);
        return;
      }
      const controller = new AbortController();
      pending.set(message.id, controller);
      const signal = disconnectSignal
        ? AbortSignal.any([controller.signal, disconnectSignal])
        : controller.signal;
      const progressToken = disconnectSignal
        ? null
        : readProgressToken(message.params);
      const stopHeartbeat =
        progressToken === null
          ? () => {}
          : startProgressHeartbeat({
              intervalMs: env.progressIntervalMs,
              progressToken,
              write,
            });
      signal.addEventListener("abort", stopHeartbeat, {
        once: true,
      });
      try {
        const result = await callBridge(
          env,
          {
            kind: "toolCall",
            arguments: toolArguments,
            callId: mcpToolCallId(tool.name),
            tool: tool.name,
          },
          signal,
        );
        if (signal.aborted) return;
        if (!result.ok) {
          writeResult(message.id, {
            content: [{ type: "text", text: result.error }],
            isError: true,
          });
          return;
        }
        writeResult(message.id, {
          content: experimental_buildBridgeToolCallContent(result),
          ...(result.isError ? { isError: true } : {}),
        });
      } catch (error) {
        if (signal.aborted) return;
        writeResult(message.id, {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        });
      } finally {
        stopHeartbeat();
        signal.removeEventListener("abort", stopHeartbeat);
        pending.delete(message.id);
      }
      return;
    }

    default:
      writeError(
        message.id,
        -32601,
        `Unsupported MCP method: ${message.method}`,
      );
  }
}

export function runAcpDynamicToolMcpServer(): void {
  const env = readEnvironment();
  const pending = new Map<string | number, AbortController>();
  readBoundedLines({
    input: process.stdin,
    onLine(line) {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      let message: JsonRpcMessage;
      try {
        message = jsonRpcMessageSchema.parse(JSON.parse(trimmed));
      } catch {
        return;
      }
      void handleRequest(env, message, pending, writeJson);
    },
    onOverflow(bytes) {
      process.stderr.write(
        `bb-bridge MCP: dropped a ${bytes}-byte stdin line\n`,
      );
    },
    onClose() {
      for (const controller of pending.values()) controller.abort();
    },
  });
}

export async function openAcpHttpToolServer(
  env: Omit<McpServerEnvironment, "progressIntervalMs" | "listing"> & {
    deferTools?: boolean;
  },
): Promise<{ config: AcpHttpMcpServerConfig; close: () => void }> {
  const listing = planBridgeToolListing(env.tools, env.deferTools ?? false);
  const pending = new Map<string | number, AbortController>();
  const authorization = `Bearer ${randomBytes(32).toString("hex")}`;
  const maxRequestBytes = 2 * 1024 * 1024;
  const server = createServer(async (request, response) => {
    const address = server.address();
    const authority =
      typeof address === "object" && address !== null
        ? `127.0.0.1:${address.port}`
        : undefined;
    if (request.url !== "/mcp") {
      response.writeHead(404).end();
      return;
    }
    if (
      request.headers.host !== authority ||
      (request.headers.origin !== undefined &&
        request.headers.origin !== `http://${authority}`) ||
      request.headers.authorization !== authorization
    ) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }

    const controller = new AbortController();
    response.once("close", () => controller.abort());
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxRequestBytes) {
          response.writeHead(413, { Connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      const message = jsonRpcMessageSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );
      await handleRequest(
        { ...env, listing, progressIntervalMs: undefined },
        message,
        pending,
        (result) =>
          response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify(result)),
        controller.signal,
      );
      if (!response.writableEnded) response.writeHead(202).end();
    } catch {
      if (!response.headersSent && !response.destroyed)
        response.writeHead(400).end();
    }
  });
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectPort);
      const address = server.address();
      if (typeof address === "object" && address !== null) {
        resolvePort(address.port);
      } else {
        server.close();
        rejectPort(new Error("ACP HTTP MCP server has no loopback port"));
      }
    });
  });
  server.unref();
  return {
    config: {
      type: "http",
      name: ACP_BRIDGE_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp`,
      headers: [{ name: "Authorization", value: authorization }],
    },
    close: () => {
      for (const controller of pending.values()) controller.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}

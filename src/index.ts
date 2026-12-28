import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  fromJsonSchema,
  type ReadResourceCallback,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Server as HttpListener } from "node:http";

// Import modularized functionality
import {
  WEB_SEARCH_TOOL,
  REVERSE_IMAGE_TOOL,
  LITE_REVERSE_IMAGE_TOOL,
  parseReverseImageArgs,
  SUGGESTIONS_TOOL,
  INSTANCE_INFO_TOOL,
  READ_URL_TOOL,
  LITE_WEB_SEARCH_TOOL,
  LITE_SUGGESTIONS_TOOL,
  LITE_INSTANCE_INFO_TOOL,
  LITE_READ_URL_TOOL,
  isSearXNGWebSearchArgs,
  isSearXNGSearchSuggestionsArgs,
  isSearXNGInstanceInfoArgs,
} from "./types.js";
import { logMessage, markModernServer, runWithModernLog, setLogLevel } from "./logging.js";
import { getDefaultResponseFormat, performReverseImageSearch, performWebSearch } from "./search.js";
import { performSearchSuggestions } from "./suggestions.js";
import { checkStartupCapabilities, fetchInstanceInfo } from "./instance-info.js";
import { fetchAndConvertToMarkdown } from "./url-reader.js";
import { createConfigResource, createHelpResource } from "./resources.js";
import { createHttpServer, resolveBindHost } from "./http-server.js";
import {
  getSearxngInstances,
  getUpstreamKey,
  redactSearxngInstanceUrl,
} from "./searxng-instances.js";
import {
  initializeDiagnosticSanitizer,
  sanitizeDiagnosticText,
  sanitizeErrorForTransport,
} from "./diagnostic-sanitizer.js";
import { writeDiagnostic } from "./diagnostic-output.js";
import { parseBoundedInteger, parseStrictInteger } from "./env-int.js";
import { validateBrowserSolverEnvironment } from "./browser-solver-config.js";
import { MCPSearXNGError } from "./error-handler.js";
import { assertSafeOutput } from "./credential-output.js";

import { packageVersion } from "./version.js";

export const TOOL_ADMISSION_REJECTION_MESSAGE = "Server busy. Retry later with backoff.";

export interface ToolAdmissionConfig {
  rateWindowMs: number;
  rateMax: number;
  maxInFlight: number;
}

export interface ToolAdmissionResult {
  reason?: "rate" | "concurrency";
  release?: () => void;
}

/** SDK-neutral, process-local admission state shared by every MCP transport. */
export class ToolAdmissionController {
  private windowStartedAt: number | undefined;
  private rateCount = 0;
  private inFlight = 0;

  constructor(
    private readonly config: ToolAdmissionConfig,
    private readonly now: () => number = () => performance.now(),
  ) {}

  admit(): ToolAdmissionResult {
    const now = this.now();
    if (this.windowStartedAt === undefined || now - this.windowStartedAt >= this.config.rateWindowMs) {
      this.windowStartedAt = now;
      this.rateCount = 0;
    }

    if (this.rateCount >= this.config.rateMax) {
      return { reason: "rate" };
    }
    this.rateCount += 1;

    if (this.inFlight >= this.config.maxInFlight) {
      return { reason: "concurrency" };
    }
    this.inFlight += 1;

    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.inFlight -= 1;
      },
    };
  }
}

const TOOL_ADMISSION_ENV = [
  ["MCP_TOOL_RATE_WINDOW_MS", "rateWindowMs", 60000, 1000, 2147483647],
  ["MCP_TOOL_RATE_MAX", "rateMax", 300, 1, 10000],
  ["MCP_TOOL_MAX_IN_FLIGHT", "maxInFlight", 16, 1, 256],
] as const;

export function createToolAdmissionController(): ToolAdmissionController {
  const values: Record<string, number> = {};
  for (const [name, property, fallback, minimum, maximum] of TOOL_ADMISSION_ENV) {
    const parsed = parseBoundedInteger(process.env[name], fallback, minimum, maximum);
    if (parsed.invalid) {
      writeDiagnostic("warn", `Ignoring invalid ${name}. Using default ${fallback}.`);
    }
    values[property] = parsed.value;
  }
  return new ToolAdmissionController({
    rateWindowMs: values.rateWindowMs,
    rateMax: values.rateMax,
    maxInFlight: values.maxInFlight,
  });
}

// Type guard for URL reading args
export function isWebUrlReadArgs(args: unknown): args is {
  url: string;
  startChar?: number;
  maxLength?: number;
  section?: string;
  paragraphRange?: string;
  readHeadings?: boolean;
  mainContent?: boolean;
  response_format?: "markdown" | "json";
} {
  if (
    typeof args !== "object" ||
    args === null ||
    !("url" in args) ||
    typeof (args as { url: string }).url !== "string"
  ) {
    return false;
  }

  const urlArgs = args as any;

  // Convert empty strings to undefined for optional string parameters
  if (urlArgs.section === "") urlArgs.section = undefined;
  if (urlArgs.paragraphRange === "") urlArgs.paragraphRange = undefined;

  // Validate optional parameters
  if (urlArgs.startChar !== undefined && (typeof urlArgs.startChar !== "number" || urlArgs.startChar < 0)) {
    return false;
  }
  if (urlArgs.maxLength !== undefined && (typeof urlArgs.maxLength !== "number" || urlArgs.maxLength < 1)) {
    return false;
  }
  if (urlArgs.section !== undefined && typeof urlArgs.section !== "string") {
    return false;
  }
  if (urlArgs.paragraphRange !== undefined && typeof urlArgs.paragraphRange !== "string") {
    return false;
  }
  if (urlArgs.response_format !== undefined && urlArgs.response_format !== "markdown" && urlArgs.response_format !== "json") {
    return false;
  }
  if (urlArgs.readHeadings !== undefined && typeof urlArgs.readHeadings !== "boolean") {
    return false;
  }
  if (urlArgs.mainContent !== undefined && typeof urlArgs.mainContent !== "boolean") {
    return false;
  }

  return true;
}

function getFetchTimeoutMs(mcpServer: McpServer): number {
  const rawValue = process.env.FETCH_TIMEOUT_MS;
  if (rawValue === undefined || rawValue.trim() === "") {
    return 10000;
  }

  const parsed = parseStrictInteger(rawValue);
  if (parsed === undefined || parsed <= 0) {
    logMessage(
      mcpServer,
      "warning",
      `Ignoring invalid FETCH_TIMEOUT_MS="${rawValue}". Expected a positive integer. Using default 10000.`,
    );
    return 10000;
  }

  return parsed;
}

function getDefaultUrlReadMaxChars(mcpServer: McpServer): number | undefined {
  const rawValue = process.env.URL_READ_MAX_CHARS;
  if (rawValue === undefined || rawValue.trim() === "") {
    return undefined;
  }

  const parsed = parseStrictInteger(rawValue);
  if (parsed === undefined || parsed <= 0) {
    logMessage(
      mcpServer,
      "warning",
      `Ignoring invalid URL_READ_MAX_CHARS="${rawValue}". Expected a positive integer.`,
    );
    return undefined;
  }

  return parsed;
}

type ToolCallResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

function textToolResult(text: string): ToolCallResult {
  assertSafeOutput(text);
  return { content: [{ type: "text", text }] };
}

function errorToolResult(text: string): ToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

type ToolDefinition = {
  validate: (args: unknown) => boolean;
  invalidArguments: string;
  execute: (
    mcpServer: McpServer,
    args: unknown,
    signal?: AbortSignal,
  ) => Promise<ToolCallResult>;
};

function invalidToolArguments(name: string, args: unknown): string | undefined {
  const definition = TOOL_DEFINITIONS[name];
  if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, sanitizeDiagnosticText(`Unknown tool: ${name}`));
  return definition.validate(args) ? undefined : definition.invalidArguments;
}

async function executeWebSearch(mcpServer: McpServer, args: unknown): Promise<ToolCallResult> {
  if (!isSearXNGWebSearchArgs(args)) throw new Error("Invalid arguments for web search");
  const format = args.response_format ?? getDefaultResponseFormat(mcpServer);
  const text = await performWebSearch(
    mcpServer,
    args.query,
    args.pageno,
    args.time_range,
    args.language,
    args.safesearch === undefined ? undefined : Number(args.safesearch),
    args.min_score,
    args.num_results,
    args.categories,
    args.engines,
    format,
    args.result_detail,
    args.pages,
    args.include_domains,
    args.exclude_domains,
  );
  const result = textToolResult(text);
  result.structuredContent = format === "json" ? { format, data: JSON.parse(text) } : { format, text };
  return result;
}

async function executeSuggestions(mcpServer: McpServer, args: unknown): Promise<ToolCallResult> {
  if (!isSearXNGSearchSuggestionsArgs(args)) throw new Error("Invalid arguments for search suggestions");
  const suggestions = await performSearchSuggestions(mcpServer, args.query, args.language);
  const structuredContent = { query: args.query, suggestions };
  return { ...textToolResult(JSON.stringify(structuredContent, null, 2)), structuredContent };
}

async function executeInstanceInfo(mcpServer: McpServer, args: unknown): Promise<ToolCallResult> {
  if (!isSearXNGInstanceInfoArgs(args)) throw new Error("Invalid arguments for instance info");
  const text = await fetchInstanceInfo(
    mcpServer,
    args.includeEngines,
    args.includeDisabled,
    args.category,
    args.refresh,
  );
  return { ...textToolResult(text), structuredContent: JSON.parse(text) };
}

async function executeUrlRead(
  mcpServer: McpServer,
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (!isWebUrlReadArgs(args)) throw new Error("Invalid arguments for URL reading");
  const defaultMaxLength = getDefaultUrlReadMaxChars(mcpServer);
  return textToolResult(await fetchAndConvertToMarkdown(
    mcpServer,
    args.url,
    getFetchTimeoutMs(mcpServer),
    {
      startChar: args.startChar,
      maxLength: args.maxLength ?? defaultMaxLength,
      section: args.section,
      paragraphRange: args.paragraphRange,
      readHeadings: args.readHeadings,
      mainContent: args.mainContent,
      responseFormat: args.response_format,
    },
    signal,
  ));
}

const TOOL_DEFINITIONS: Record<string, ToolDefinition> = {
  reverse_image_search: {
    validate: args => Boolean(parseReverseImageArgs(args)),
    invalidArguments: "Supply an absolute HTTP(S) image_url without credentials and valid search filters.",
    execute: async (server, args) => textToolResult(await performReverseImageSearch(server, args)),
  },
  searxng_web_search: {
    validate: isSearXNGWebSearchArgs,
    invalidArguments: "Invalid arguments for web search",
    execute: executeWebSearch,
  },
  searxng_search_suggestions: {
    validate: isSearXNGSearchSuggestionsArgs,
    invalidArguments: "Invalid arguments for search suggestions",
    execute: executeSuggestions,
  },
  searxng_instance_info: {
    validate: isSearXNGInstanceInfoArgs,
    invalidArguments: "Invalid arguments for instance info",
    execute: executeInstanceInfo,
  },
  web_url_read: {
    validate: isWebUrlReadArgs,
    invalidArguments: "Invalid arguments for URL reading",
    execute: executeUrlRead,
  },
};

async function executeTool(
  mcpServer: McpServer,
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  const definition = TOOL_DEFINITIONS[name];
  if (!definition) throw new ProtocolError(ProtocolErrorCode.InvalidParams, sanitizeDiagnosticText(`Unknown tool: ${name}`));
  return definition.execute(mcpServer, args, signal);
}

type CallTool = (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolCallResult>;

function registerMcpTools(mcpServer: McpServer, modern: boolean, callTool: CallTool): void {
  const useLiteTools = process.env.SEARXNG_LITE_TOOLS === "true";
  const outputSchemas = new Map<string, ReturnType<typeof fromJsonSchema>>();
  const registerTool = (tool: typeof WEB_SEARCH_TOOL) => {
    const outputSchema = tool.outputSchema && fromJsonSchema(tool.outputSchema);
    if (outputSchema) outputSchemas.set(tool.name, outputSchema);
    mcpServer.registerTool(
      tool.name,
      {
        description: tool.description,
        annotations: tool.annotations,
        ...(outputSchema ? { outputSchema } : {}),
        inputSchema: fromJsonSchema(tool.inputSchema as Record<string, unknown>),
      },
      async (args, context) => {
        if (modern) {
          // eslint-disable-next-line @typescript-eslint/no-deprecated -- required compatibility log bridge
          return runWithModernLog(context.mcpReq.log, () => callTool(tool.name, args, context.mcpReq.signal));
        }
        return callTool(tool.name, args, context.mcpReq.signal);
      },
    );
  };
  registerTool(useLiteTools ? LITE_WEB_SEARCH_TOOL : WEB_SEARCH_TOOL);
  registerTool(useLiteTools ? LITE_SUGGESTIONS_TOOL : SUGGESTIONS_TOOL);
  registerTool(useLiteTools ? LITE_INSTANCE_INFO_TOOL : INSTANCE_INFO_TOOL);
  registerTool(useLiteTools ? LITE_READ_URL_TOOL : READ_URL_TOOL);
  registerTool(useLiteTools ? LITE_REVERSE_IMAGE_TOOL : REVERSE_IMAGE_TOOL);
  // Keep one wire-level classification boundary for every protocol era. The
  // SDK still validates the request envelope before invoking this handler;
  // these guards preserve legacy-compatible argument forms such as numeric
  // safesearch while returning validation failures as MCP tool results.
  mcpServer.server.setRequestHandler("tools/call", async (request, context) => {
    const callback = async () => {
      const invalidArguments = invalidToolArguments(request.params.name, request.params.arguments);
      if (invalidArguments) return errorToolResult(invalidArguments);
      const result = await callTool(request.params.name, request.params.arguments, context.mcpReq.signal);
      const schema = outputSchemas.get(request.params.name);
      if (schema && !result.isError) {
        const validation = await schema["~standard"].validate(result.structuredContent);
        if (validation.issues) throw new ProtocolError(ProtocolErrorCode.InternalError, "Invalid tool output");
      }
      return result;
    };
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- required compatibility log bridge
    return modern ? runWithModernLog(context.mcpReq.log, callback) : callback();
  });
}

// Only metadata that is identical for all users and tool modes can be shared.
const sharedMetadata = { ttlMs: 300_000, cacheScope: "public" } as const;
const privateMetadata = { ttlMs: 0, cacheScope: "private" } as const;

function registerMcpResources(mcpServer: McpServer, modern: boolean): void {
  const readConfigResource: ReadResourceCallback = async (uri, context) => {
    const callback = async () => {
      logMessage(mcpServer, "debug", `Handling read_resource request for: ${uri.href}`);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: createConfigResource() }] };
    };
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- required compatibility log bridge
    return modern ? runWithModernLog(context.mcpReq.log, callback) : callback();
  };
  const readHelpResource: ReadResourceCallback = async (uri, context) => {
    const callback = async () => {
      logMessage(mcpServer, "debug", `Handling read_resource request for: ${uri.href}`);
      // Our explicit resources/read handler calls this callback directly.
      return {
        ...(modern ? sharedMetadata : {}),
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: createHelpResource() }],
      };
    };
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- required compatibility log bridge
    return modern ? runWithModernLog(context.mcpReq.log, callback) : callback();
  };

  mcpServer.registerResource(
    "Server Configuration",
    "config://server-config",
    { mimeType: "application/json", description: "Current server configuration and environment variables" },
    readConfigResource,
  );
  mcpServer.registerResource(
    "Usage Guide",
    "help://usage-guide",
    { mimeType: "text/markdown", description: "How to use the MCP SearXNG server effectively" },
    readHelpResource,
  );
  // Keep the credential-safe unknown-resource contract while delegating known
  // resources to the same request-scoped callbacks registered with the SDK.
  mcpServer.server.setRequestHandler("resources/read", async (request, context) => {
    if (request.params.uri === "config://server-config") {
      return readConfigResource(new URL(request.params.uri), context);
    }
    if (request.params.uri === "help://usage-guide") {
      return readHelpResource(new URL(request.params.uri), context);
    }
    let safeUri: string;
    try {
      const parsed = new URL(request.params.uri);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      safeUri = sanitizeDiagnosticText(parsed.href);
    } catch {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid resource URI");
    }
    throw new ResourceNotFoundError(safeUri);
  });
  if (modern) {
    // The SDK needs the logging capability for mcpReq.log, but also installs
    // a mutable legacy handler with it. Modern requests set their own level.
    mcpServer.server.removeRequestHandler("logging/setLevel");
  } else {
    mcpServer.server.setRequestHandler("logging/setLevel", async (request) => {
      setLogLevel(mcpServer, request.params.level);
      return {};
    });
  }
}

/**
 * Creates and configures a new McpServer with all handlers registered.
 * Called once per HTTP session, or once for STDIO mode.
 */
export function createMcpServer(admissionController: ToolAdmissionController, modern = false): McpServer {
  if (!admissionController) {
    throw new TypeError("Tool admission controller is required");
  }

  const mcpServer = new McpServer(
    {
      name: "ihor-sokoliuk/mcp-searxng",
      version: packageVersion,
    },
    {
      cacheHints: {
        "server/discover": sharedMetadata,
        "resources/list": sharedMetadata,
        "resources/templates/list": sharedMetadata,
        "resources/read": privateMetadata,
        // Lite and full schemas share an endpoint and can change between deployments.
        "tools/list": privateMetadata,
      },
      capabilities: {
        logging: {},
        resources: {},
        tools: {},
      },
    }
  );
  if (modern) markModernServer(mcpServer);

  const callTool = async (name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallResult> => {
    try {
      const admission = admissionController.admit();
      if (!admission.release) return errorToolResult(TOOL_ADMISSION_REJECTION_MESSAGE);

      try {
        logMessage(mcpServer, "debug", `Handling call_tool request: ${name}`);
        return await executeTool(mcpServer, name, args, signal);
      } finally {
        admission.release();
      }
    } catch (error) {
      if (
        signal?.aborted
        && (error === signal.reason || (error instanceof Error && error.name === "AbortError"))
      ) {
        throw error;
      }
      if (error instanceof ProtocolError) throw error;
      const safeError = sanitizeErrorForTransport(error);
      // Neither exception text nor the tool arguments are safe log payloads.
      const diagnostic = safeError.message.includes("Invalid proxy URL")
        ? "Invalid proxy URL"
        : "Tool execution failed";
      logMessage(mcpServer, "error", diagnostic);
      if (error instanceof MCPSearXNGError && error.expected) {
        return errorToolResult(safeError.message);
      }
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Internal server error");
    }
  };

  registerMcpTools(mcpServer, modern, callTool);
  registerMcpResources(mcpServer, modern);

  return mcpServer;
}

export function createHttpShutdown(
  app: { shutdownStateful: () => Promise<void> },
  listener: Pick<HttpListener, "close">,
  onClosed: () => void = () => process.exit(0),
): (signal: string) => Promise<void> {
  let pending: Promise<void> | undefined;
  return (signal: string): Promise<void> => {
    pending ??= (async () => {
      writeDiagnostic("log", `Received ${signal}. Shutting down HTTP server...`);
      await app.shutdownStateful();
      await new Promise<void>(resolve => listener.close(() => resolve()));
      writeDiagnostic("log", "HTTP server closed");
      onClosed();
    })();
    return pending;
  };
}

// Main function
export async function main() {
  getUpstreamKey(); // Validate before starting a listener or warming capabilities.
  initializeDiagnosticSanitizer();
  const toolAdmissionController = createToolAdmissionController();
  const browserSolverIssue = validateBrowserSolverEnvironment();
  if (browserSolverIssue) {
    throw new Error(browserSolverIssue);
  }

  const startupCheck = new AbortController();

  // Check for HTTP transport mode
  const httpPort = process.env.MCP_HTTP_PORT;
  if (httpPort) {
    const port = parseStrictInteger(httpPort);
    if (port === undefined || port < 1 || port > 65535) {
      writeDiagnostic("error", `Invalid HTTP port: ${httpPort}. Must be between 1-65535.`);
      process.exit(1);
    }

    const host = resolveBindHost(process.env.MCP_HTTP_HOST);
    writeDiagnostic("log", `Starting HTTP transport on ${host}:${port}`);
    const app = await createHttpServer((modern) => createMcpServer(toolAdmissionController, modern), port);

    const httpServer = app.listen(port, host, () => {
      // Capability warming must not delay either transport or tool registration.
      void checkStartupCapabilities(startupCheck.signal);
      writeDiagnostic("log", `HTTP server listening on ${host}:${port}`);
      // Health/MCP URLs shown as localhost for developer convenience
      writeDiagnostic("log", `Health check: http://localhost:${port}/health`);
      writeDiagnostic("log", `MCP endpoint: http://localhost:${port}/mcp`);
    });

    // Handle graceful shutdown
    const shutdown = createHttpShutdown(app, httpServer);

    httpServer.once('close', () => startupCheck.abort());
    process.on('SIGINT', () => { startupCheck.abort(); void shutdown('SIGINT'); });
    process.on('SIGTERM', () => { startupCheck.abort(); void shutdown('SIGTERM'); });
  } else {
    // Keep connection setup diagnostics on stderr, including non-TTY clients.
    if (process.stdin.isTTY) {
      writeDiagnostic("error", `🔍 MCP SearXNG Server v${packageVersion} - Ready`);
      const searxngInstances = getSearxngInstances();
      if (searxngInstances.length > 0) {
        writeDiagnostic(
          "error",
          `🌐 SearXNG URLs: ${searxngInstances.map(redactSearxngInstanceUrl).join("; ")}`,
        );
      } else {
        writeDiagnostic("error", "⚠️  SEARXNG_URL not set — configure it before using search tools");
      }
      writeDiagnostic("error", "📡 Waiting for MCP client connection via STDIO...\n");
    } else {
      const searxngInstances = getSearxngInstances();
      if (searxngInstances.length > 0) {
        writeDiagnostic(
          "error",
          `SearXNG URLs: ${searxngInstances.map(redactSearxngInstanceUrl).join("; ")}`,
        );
      } else {
        writeDiagnostic("error", "SEARXNG_URL not set");
      }
    }

    const cancelStartupCheck = () => startupCheck.abort();
    process.stdin.once('end', cancelStartupCheck);
    process.stdin.once('close', cancelStartupCheck);
    process.stdin.once('error', cancelStartupCheck);
    serveStdio((context) => createMcpServer(toolAdmissionController, context.era === "modern"), {
      onerror: (error) => writeDiagnostic("error", sanitizeErrorForTransport(error)),
    });
    void checkStartupCapabilities(startupCheck.signal);
  }
}

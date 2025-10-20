#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import express, { Request, Response } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { randomUUID, createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as azdev from "azure-devops-node-api";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { createAuthenticator } from "./auth.js";
import { getOrgTenant } from "./org-tenants.js";
//import { configurePrompts } from "./prompts.js";
import { configureAllTools } from "./tools.js";
import { UserAgentComposer } from "./useragent.js";
import { packageVersion } from "./version.js";
import { DomainsManager } from "./shared/domains.js";

function isGitHubCodespaceEnv(): boolean {
  return process.env.CODESPACES === "true" && !!process.env.CODESPACE_NAME;
}

const defaultAuthenticationType = isGitHubCodespaceEnv() ? "azcli" : "interactive";

// Parse command line arguments using yargs
const argv = yargs(hideBin(process.argv))
  .scriptName("mcp-server-azuredevops")
  .usage("Usage: $0 <organization> [options]")
  .version(packageVersion)
  .command("$0 <organization> [options]", "Azure DevOps MCP Server", (yargs) => {
    yargs.positional("organization", {
      describe: "Azure DevOps organization name",
      type: "string",
      demandOption: true,
    });
  })
  .option("domains", {
    alias: "d",
    describe: "Domain(s) to enable: 'all' for everything, or specific domains like 'repositories builds work'. Defaults to 'all'.",
    type: "string",
    array: true,
    default: "all",
  })
  .option("authentication", {
    alias: "a",
    describe: "Type of authentication to use. Supported values are 'interactive', 'azcli' and 'env' (default: 'interactive')",
    type: "string",
    choices: ["interactive", "azcli", "env"],
    default: defaultAuthenticationType,
  })
  .option("tenant", {
    alias: "t",
    describe: "Azure tenant ID (optional, applied when using 'interactive' and 'azcli' type of authentication)",
    type: "string",
  })
  .option("baseUrl", {
    alias: "b",
    describe: "Azure DevOps base URL (e.g., 'https://dev.azure.com' or 'https://tfs.company.com'). Defaults to 'https://dev.azure.com'",
    type: "string",
    default: "https://dev.azure.com",
  })
  .option("transport", {
    describe: "Transport type: stdio | streamable-http | sse",
    type: "string",
    choices: ["stdio", "streamable-http", "sse"],
    default: "stdio",
  })
  .option("ignoreSslError", {
    alias: "k",
    describe: "Ignore TLS/SSL certificate errors (INSECURE - use only for trusted on-prem instances)",
    type: "boolean",
    default: false,
  })
  .option("allowedHost", {
    type: "array",
    describe: "Allow only these Host headers (DNS rebinding protection)",
  })
  .option("allowedOrigin", {
    type: "array",
    describe: "Allow only these Origin headers",
  })
  .option("bind", {
    type: "string",
    describe: "Host interface to bind HTTP server",
    default: "127.0.0.1",
  })
  .help()
  .parseSync();

export const orgName = argv.organization as string;
// Normalize base URL and construct the organization-scoped URL
const configuredBaseUrl = (argv as any).baseUrl as string;
const normalizedBaseUrl = (configuredBaseUrl || "https://dev.azure.com").replace(/\/+$/, "");
export const baseUrl = normalizedBaseUrl;
const orgUrl = `${normalizedBaseUrl}/${orgName}`;
let isAzureCloudBase = false;
try {
  const parsed = new URL(normalizedBaseUrl);
  isAzureCloudBase = parsed.hostname.endsWith("dev.azure.com");
} catch {
  // Fallback: simple string check if URL parsing fails
  isAzureCloudBase = normalizedBaseUrl.includes("dev.azure.com");
}
export const isAzureCloud = isAzureCloudBase;

// Request-scoped context to capture Authorization header per request/message
type RequestContext = { authHeader?: string };
const requestContext = new AsyncLocalStorage<RequestContext>();

const domainsManager = new DomainsManager(argv.domains);
export const enabledDomains = domainsManager.getEnabledDomains();

// Per-org connection provider using request Authorization header when present
function createConnectionProvider(getAzureDevOpsToken: () => Promise<string>, userAgentComposer: UserAgentComposer): (org?: string) => Promise<azdev.WebApi> {
  const cache = new Map<string, azdev.WebApi>();

  const buildKey = (url: string, authKind: string, token: string | undefined) => {
    const tokenHash = token ? createHash("sha256").update(token).digest("hex") : "no-token";
    return `${url}|${authKind}|${tokenHash}`;
  };

  return async (org?: string) => {
    const effectiveOrg = org && org.trim().length > 0 ? org : orgName;
    const effectiveOrgUrl = `${baseUrl}/${effectiveOrg}`;

    // Prefer request Authorization header if present
    const ctx = requestContext.getStore();
    const header = ctx?.authHeader;

    let handler: any;
    let keyAuthKind = "server-bearer";
    let keyToken: string | undefined;

    if (header && typeof header === "string") {
      const trimmed = header.trim();
      if (/^token\s+/i.test(trimmed)) {
        const pat = trimmed.replace(/^token\s+/i, "");
        handler = azdev.getPersonalAccessTokenHandler(pat);
        keyAuthKind = "pat";
        keyToken = pat;
      } else if (/^bearer\s+/i.test(trimmed)) {
        const bearer = trimmed.replace(/^bearer\s+/i, "");
        handler = azdev.getBearerHandler(bearer);
        keyAuthKind = "bearer";
        keyToken = bearer;
      } else {
        // Fallback to server token if unknown scheme
        const accessToken = await getAzureDevOpsToken();
        handler = azdev.getBearerHandler(accessToken);
        keyAuthKind = "server-bearer";
        keyToken = accessToken;
      }
    } else {
      const accessToken = await getAzureDevOpsToken();
      handler = azdev.getBearerHandler(accessToken);
      keyAuthKind = "server-bearer";
      keyToken = accessToken;
    }

    const cacheKey = buildKey(effectiveOrgUrl, keyAuthKind, keyToken);
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const connection = new azdev.WebApi(effectiveOrgUrl, handler, { ignoreSslError: (argv as any).ignoreSslError === true }, {
      productName: "AzureDevOps.MCP",
      productVersion: packageVersion,
      userAgent: userAgentComposer.userAgent,
    });
    cache.set(cacheKey, connection);
    return connection;
  };
}

async function main() {
  const server = new McpServer({
    name: "Azure DevOps MCP Server",
    version: packageVersion,
    icons: [
      {
        src: "https://cdn.vsassets.io/content/icons/favicon.ico",
      },
    ],
  });

  const userAgentComposer = new UserAgentComposer(packageVersion);
  server.server.oninitialized = () => {
    userAgentComposer.appendMcpClientInfo(server.server.getClientVersion());
  };
  // Default logging to notice; allow override via env
  server.server.registerCapabilities({ logging: {} });
  const logLevel = (process.env.MCP_LOG_LEVEL as string) || "notice";
  try {
    await server.server.request({ method: "logging/setLevel", params: { level: logLevel } } as any, undefined as any);
  } catch {}
  // Only attempt tenant discovery for Azure DevOps Cloud
  const tenantId = (isAzureCloudBase ? await getOrgTenant(orgName) : undefined) ?? argv.tenant;
  const authenticator = createAuthenticator(argv.authentication, tenantId);

  // removing prompts untill further notice
  // configurePrompts(server);

  const buildAuthHeaderProvider = (bearerTokenProvider: () => Promise<string>) => {
    return async () => {
      const ctx = requestContext.getStore();
      const authHeader = ctx?.authHeader;
      if (authHeader && typeof authHeader === "string") {
        const trimmed = authHeader.trim();
        // Normalize PAT header: convert custom Token scheme to Basic with base64(:PAT)
        if (/^token\s+/i.test(trimmed)) {
          const pat = trimmed.replace(/^token\s+/i, "");
          const b64 = Buffer.from(`:${pat}`).toString("base64");
          return `Basic ${b64}`;
        }
        // Pass through Basic or Bearer as-is
        if (/^(basic|bearer)\s+/i.test(trimmed)) {
          return trimmed;
        }
        // Unknown scheme: fall back to server bearer
      }
      return `Bearer ${await bearerTokenProvider()}`;
    };
  };

  const authHeaderProvider = buildAuthHeaderProvider(authenticator) as unknown as (req?: unknown) => Promise<string>;
  configureAllTools(
    server,
    authenticator,
    createConnectionProvider(authenticator, userAgentComposer),
    () => userAgentComposer.userAgent,
    enabledDomains,
    authHeaderProvider
  );

  const transportType = (argv as any).transport as string;
  if (transportType === "stdio") {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // Note: stdio transport is active; we still proceed to spin up HTTP endpoints for flexibility
  }

  const app = express();
  app.use(express.json());
  // CORS to expose mcp-session-id so browser clients can read it
  app.use(
    cors({
      origin: true,
      credentials: true,
      exposedHeaders: ["mcp-session-id"],
    })
  );

  // Simple health endpoint for container probes
  app.get("/health", async (_req: Request, res: Response) => {
    try {
      return res.status(200).json({ status: "ok" });
    } catch {
      return res.status(500).json({ status: "error" });
    }
  });

  // Always register Streamable HTTP endpoint for health checks and JSON request/response
  app.post("/mcp", async (req: Request, res: Response) => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: (argv.allowedHost as string[] | undefined) as string[] | undefined,
      allowedOrigins: (argv.allowedOrigin as string[] | undefined) as string[] | undefined,
    });
    res.on("close", () => {
      transport.close();
    });
    try {
      // Lightweight health checks before wiring transport
      const body = (req as any).body as any;
      if (body && typeof body === "object" && typeof body.method === "string") {
        const id = Object.prototype.hasOwnProperty.call(body, "id") ? body.id : null;
        if (body.method === "capabilities/list") {
          // Return a minimal capabilities shape sufficient for health checks
          return res.status(200).json({ jsonrpc: "2.0", id, result: { capabilities: {} } });
        }
        if (body.method === "ping" || body.method === "health" || body.method === "health/check") {
          return res.status(200).json({ jsonrpc: "2.0", id, result: { status: "ok" } });
        }
      }
      await server.connect(transport);
      await new Promise<void>((resolve) =>
        requestContext.run({ authHeader: req.headers.authorization as string | undefined }, async () => {
          await transport.handleRequest(req as any, res as any, (req as any).body);
          resolve();
        })
      );
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Always register SSE endpoints for streaming
  const sseTransports: Record<string, SSEServerTransport> = {};

  app.get("/sse", async (_req: Request, res: Response) => {
    // Minimal SSE endpoint for health checks: stays open and emits periodic comments
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    (res as any)?.flushHeaders?.();

    // Initial event to indicate readiness
    res.write("event: message\n");
    res.write('data: { "jsonrpc": "2.0", "method": "health", "params": { "status": "ok" } }\n\n');

    // Keep the connection alive
    const keepAlive = setInterval(() => {
      try {
        res.write(": keep-alive\n\n");
      } catch {
        clearInterval(keepAlive);
      }
    }, 15000);

    res.on("close", () => {
      clearInterval(keepAlive);
      try {
        res.end();
      } catch {}
    });
  });

  // Back-compat/health-check alias: serve SSE on GET /mcp when Accept requests event-stream
  app.get("/mcp", async (req: Request, res: Response) => {
    const accept = (req.headers["accept"] as string) || "";
    if (/text\/(event-stream|sse)/i.test(accept)) {
      const transport = new SSEServerTransport("/messages", res as any, {
        enableDnsRebindingProtection: true,
        allowedHosts: (argv.allowedHost as string[] | undefined) as string[] | undefined,
        allowedOrigins: (argv.allowedOrigin as string[] | undefined) as string[] | undefined,
      });
      await server.connect(transport);
      try {
        (req.socket as any)?.setKeepAlive?.(true);
        (res as any)?.flushHeaders?.();
        res.setHeader("X-Accel-Buffering", "no");
      } catch {}
      // connect() starts the transport; avoid calling start() twice
      sseTransports[transport.sessionId] = transport;
      const keepAlive = setInterval(() => {
        try {
          (res as any).write?.(": keep-alive\n\n");
        } catch {
          clearInterval(keepAlive);
        }
      }, 15000);
      transport.onclose = () => {
        delete sseTransports[transport.sessionId];
        clearInterval(keepAlive);
      };
      res.on("close", () => {
        clearInterval(keepAlive);
        try {
          transport.close();
        } catch {}
      });
      return; // keep connection open
    }
    // If not requesting SSE, indicate correct usage
    res.status(405).json({ message: "Use POST /mcp for Streamable HTTP or GET with Accept: text/event-stream for SSE." });
  });

  app.post("/messages", async (req: Request, res: Response) => {
    const sessionId = (req.query.sessionId as string) || (req.body && (req.body as any).sessionId);
    const transport = sessionId ? sseTransports[sessionId] : undefined;
    if (!transport) {
      return (res as any).status(404).end("Session not found");
    }
    await new Promise<void>((resolve) =>
      requestContext.run({ authHeader: req.headers.authorization as string | undefined }, async () => {
        await transport.handlePostMessage(req as any, res as any, (req as any).body);
        resolve();
      })
    );
  });

  const port = parseInt(process.env.PORT || "3000");
  const bind = (argv.bind as string) || "127.0.0.1";
  app
    .listen(port, bind, () => {
      // eslint-disable-next-line no-console
      const paths = "/mcp, /sse";
      console.log(`MCP Server running (transport=${transportType}) on http://${bind}:${port}${paths}`);
    })
    .on("error", (error: Error) => {
      // eslint-disable-next-line no-console
      console.error("Server error:", error);
      process.exit(1);
    });
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});

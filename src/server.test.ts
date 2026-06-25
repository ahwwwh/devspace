import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const root = await mkdtemp(join(tmpdir(), "devspace-server-test-"));

try {
  const workspaceRoot = join(root, "workspace");
  const stateDir = join(root, "state");
  const publicBaseUrl = "http://127.0.0.1:7676";
  const resourceUrl = `${publicBaseUrl}/mcp`;
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, "empty-config"),
    DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    DEVSPACE_PUBLIC_BASE_URL: publicBaseUrl,
    DEVSPACE_STATE_DIR: stateDir,
    DEVSPACE_AGENT_DIR: join(root, "agent"),
    DEVSPACE_SKILLS: "0",
    PORT: "1",
  });
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "AGENTS.md"), "workspace instructions\n");

  const { app, close } = createServer(config);
  const httpServer = await listen(app);
  try {
    const baseUrl = `http://127.0.0.1:${addressPort(httpServer)}`;
    const token = await authorize(baseUrl, resourceUrl);
    const { sessionId } = await initialize(baseUrl, token);
    const result = await callTool(baseUrl, token, sessionId, {
      name: "open_workspace",
      arguments: { path: workspaceRoot },
    });

    assert.equal(result.contentType.startsWith("application/json"), true);
    assert.equal(result.body.result.structuredContent.root, workspaceRoot);
  } finally {
    await closeServer(httpServer);
    close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

function listen(app: ReturnType<typeof createServer>["app"]): Promise<Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function addressPort(server: Server): number {
  const address = server.address();
  assert(address && typeof address === "object");
  return address.port;
}

async function authorize(baseUrl: string, resourceUrl: string): Promise<string> {
  const redirectUri = "http://127.0.0.1/callback";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const client = await expectJson(
    await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "DevSpace test",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
    "register",
  );
  const params = form({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "devspace",
    resource: resourceUrl,
    state: "test-state",
  });

  const authorization = await fetch(`${baseUrl}/authorize?${params}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "devspace",
      resource: resourceUrl,
      state: "test-state",
      owner_token: "test-owner-token-that-is-long-enough",
    }),
  });
  assert.equal(authorization.status, 302);
  const location = authorization.headers.get("location");
  assert.ok(location);
  const code = new URL(location).searchParams.get("code");
  assert.ok(code);

  const token = await expectJson(
    await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: resourceUrl,
      }),
    }),
    "token",
  );
  return token.access_token;
}

async function initialize(
  baseUrl: string,
  token: string,
): Promise<{ sessionId: string }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: mcpHeaders(token),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "DevSpace test", version: "0" },
      },
    }),
  });
  assert.equal(response.status, 200);
  const sessionId = response.headers.get("mcp-session-id");
  assert.ok(sessionId);
  await response.json();

  const initialized = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { ...mcpHeaders(token), "mcp-session-id": sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    }),
  });
  assert.equal(initialized.status, 202);

  return { sessionId };
}

async function callTool(
  baseUrl: string,
  token: string,
  sessionId: string,
  params: unknown,
): Promise<{ contentType: string; body: any }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { ...mcpHeaders(token), "mcp-session-id": sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params,
    }),
  });

  assert.equal(response.status, 200);
  const contentType = response.headers.get("content-type") ?? "";
  return {
    contentType,
    body: await response.json(),
  };
}

function mcpHeaders(token: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
}

function form(values: Record<string, string>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    params.set(key, value);
  }
  return params;
}

async function expectJson(response: Response, label: string): Promise<any> {
  const text = await response.text();
  assert.equal(response.ok, true, `${label} failed: ${text}`);
  return JSON.parse(text);
}

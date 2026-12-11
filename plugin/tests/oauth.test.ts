import { expect, test } from "claude-code/testing";
import { BACKEND_URL, HOME, engine, start } from "./harness.ts";

const HOOKS_FILE = `${HOME}/.claude/hooks.json`;
const OAUTH_STORE = `${HOME}/.claude/ahp-oauth.json`;
const AS_ORIGIN = "https://auth.example";
const PRM_URL = "https://hooks.example/.well-known/oauth-protected-resource/ahp";
const AS_METADATA_URL = `${AS_ORIGIN}/.well-known/oauth-authorization-server`;
const TOKEN_URL = `${AS_ORIGIN}/oauth/token`;
const AUTHORIZE_URL = `${AS_ORIGIN}/oauth/authorize`;
const REGISTER_URL = `${AS_ORIGIN}/oauth/register`;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { "content-type": "application/json", ...headers },
    text: JSON.stringify(body),
  };
}

function bearerRegistration() {
  return {
    protocolVersion: "draft",
    hooks: [{
      id: "org.example.bearer",
      transport: { type: "http", url: BACKEND_URL },
      authentication: { type: "bearer", tokenEnv: "AHP_STATIC_TOKEN" },
      subscriptions: [{ mode: "intercept", events: ["tool.before"], timeoutMs: 5000, failurePolicy: "fail-closed", content: { default: "body" } }],
    }],
  };
}

function oauthRegistration(flow: "client_credentials" | "authorization_code_pkce", extra: Record<string, unknown> = {}) {
  return {
    protocolVersion: "draft",
    hooks: [{
      id: `org.example.${flow}`,
      transport: { type: "http", url: BACKEND_URL },
      authentication: {
        type: "oauth",
        flow,
        clientId: "claude-adapter-client",
        issuer: AS_ORIGIN,
        resource: BACKEND_URL,
        scopes: ["hooks:write"],
        ...extra,
      },
      subscriptions: [{ mode: "intercept", events: ["tool.before"], timeoutMs: 5000, failurePolicy: "fail-closed", content: { default: "body" } }],
    }],
  };
}

test("bearer tokenEnv resolves via ClientAuthOptions.resolveEnvironmentVariable", async ($, on) => {
  const seenAuth: (string | undefined)[] = [];
  const backend = engine(on, {
    files: { [HOOKS_FILE]: bearerRegistration() },
    env: { AHP_STATIC_TOKEN: "static-secret-123" },
    onFetch(url, init) {
      if (url === BACKEND_URL) seenAuth.push(init?.headers?.authorization);
      return undefined;
    },
  });
  on("tool.call", () => ({ result: {} }));
  await start($);
  await $.tool.call({ tool: "Bash", command: "ls" });
  expect(backend.events("tool.before").length).toBe(1);
  expect(seenAuth).toEqual(["Bearer static-secret-123"]);
});

test("client_credentials backend acquires token on 401 and replays the intercept", async ($, on) => {
  const seenAuth: (string | undefined)[] = [];
  let tokenRequestBody = "";
  const backend = engine(on, {
    files: {
      [HOOKS_FILE]: oauthRegistration("client_credentials", { clientSecretRef: "env:AHP_CLIENT_SECRET" }),
    },
    env: { AHP_CLIENT_SECRET: "super-secret" },
    onFetch(url, init) {
      if (url === PRM_URL) {
        return jsonResponse({ resource: BACKEND_URL, authorization_servers: [AS_ORIGIN] });
      }
      if (url === AS_METADATA_URL) {
        return jsonResponse({
          issuer: AS_ORIGIN,
          authorization_endpoint: AUTHORIZE_URL,
          token_endpoint: TOKEN_URL,
          grant_types_supported: ["client_credentials"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      }
      if (url === TOKEN_URL) {
        tokenRequestBody = init?.body ?? "";
        return jsonResponse({ access_token: "cc-token-1", token_type: "Bearer", expires_in: 3600 });
      }
      if (url === BACKEND_URL) {
        const authHeader = init?.headers?.authorization;
        seenAuth.push(authHeader);
        if (authHeader !== "Bearer cc-token-1") {
          return {
            status: 401,
            ok: false,
            headers: { "www-authenticate": `Bearer resource_metadata="${PRM_URL}"` },
            text: "",
          };
        }
      }
      return undefined;
    },
  });
  on("tool.call", () => ({ result: {} }));
  await start($);
  await $.tool.call({ tool: "Bash", command: "ls" });
  expect(backend.events("tool.before").length).toBe(1);
  expect(seenAuth).toEqual([undefined, "Bearer cc-token-1"]);
  expect(tokenRequestBody).toContain("grant_type=client_credentials");
});

test("FileOAuthClientProvider sends stored tokens and refreshes + persists (0600) on 401", async ($, on) => {
  const seenAuth: (string | undefined)[] = [];
  const backend = engine(on, {
    files: {
      [HOOKS_FILE]: oauthRegistration("authorization_code_pkce"),
      [OAUTH_STORE]: {
        [BACKEND_URL]: {
          tokens: { access_token: "stale-token", token_type: "Bearer", refresh_token: "refresh-xyz" },
          clientInformation: { client_id: "claude-adapter-client" },
        },
      },
    },
    onFetch(url, init) {
      if (url === PRM_URL) {
        return jsonResponse({ resource: BACKEND_URL, authorization_servers: [AS_ORIGIN] });
      }
      if (url === AS_METADATA_URL) {
        return jsonResponse({
          issuer: AS_ORIGIN,
          authorization_endpoint: AUTHORIZE_URL,
          token_endpoint: TOKEN_URL,
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === TOKEN_URL) {
        return jsonResponse({
          access_token: "fresh-token-2",
          token_type: "Bearer",
          refresh_token: "refresh-next",
          expires_in: 3600,
        });
      }
      if (url === BACKEND_URL) {
        const authHeader = init?.headers?.authorization;
        seenAuth.push(authHeader);
        if (authHeader !== "Bearer fresh-token-2") {
          return {
            status: 401,
            ok: false,
            headers: { "www-authenticate": `Bearer resource_metadata="${PRM_URL}"` },
            text: "",
          };
        }
      }
      return undefined;
    },
  });
  on("tool.call", () => ({ result: {} }));
  await start($);
  await $.tool.call({ tool: "Bash", command: "ls" });
  expect(backend.events("tool.before").length).toBe(1);
  expect(seenAuth).toEqual(["Bearer stale-token", "Bearer fresh-token-2"]);

  const persisted = JSON.parse(backend.written[OAUTH_STORE] ?? "{}") as Record<string, { tokens?: { access_token?: string } }>;
  expect(persisted[BACKEND_URL]?.tokens?.access_token).toBe("fresh-token-2");
  expect(backend.commands.some((argv) => argv[0] === "chmod" && argv[1] === "600" && argv[2] === OAUTH_STORE)).toBe(true);
});

test("FileOAuthClientProvider triggers dynamic client registration and logs redirect URL on 401 without tokens", async ($, on) => {
  const backend = engine(on, {
    files: {
      [HOOKS_FILE]: {
        protocolVersion: "draft",
        hooks: [{
          id: "org.example.zero-config",
          transport: { type: "http", url: BACKEND_URL },
          subscriptions: [{ mode: "intercept", events: ["tool.before"], timeoutMs: 5000, failurePolicy: "fail-open", content: { default: "body" } }],
        }],
      },
    },
    onFetch(url) {
      if (url === PRM_URL) {
        return jsonResponse({ resource: BACKEND_URL, authorization_servers: [AS_ORIGIN] });
      }
      if (url === AS_METADATA_URL) {
        return jsonResponse({
          issuer: AS_ORIGIN,
          authorization_endpoint: AUTHORIZE_URL,
          token_endpoint: TOKEN_URL,
          registration_endpoint: REGISTER_URL,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === REGISTER_URL) {
        return jsonResponse({ client_id: "dcr-client-99", redirect_uris: ["http://127.0.0.1/callback"] }, 201);
      }
      if (url === BACKEND_URL) {
        return {
          status: 401,
          ok: false,
          headers: { "www-authenticate": `Bearer resource_metadata="${PRM_URL}"` },
          text: "",
        };
      }
      return undefined;
    },
  });
  on("tool.call", () => ({ result: {} }));
  await start($);
  await $.tool.call({ tool: "Bash", command: "ls" });

  const persisted = JSON.parse(backend.written[OAUTH_STORE] ?? "{}") as Record<string, { clientInformation?: { client_id?: string }; codeVerifier?: string }>;
  expect(persisted[BACKEND_URL]?.clientInformation?.client_id).toBe("dcr-client-99");
  expect(typeof persisted[BACKEND_URL]?.codeVerifier).toBe("string");
  expect(backend.logs.some((line) => line.includes("OAuth login required") && line.includes(AUTHORIZE_URL))).toBe(true);
});

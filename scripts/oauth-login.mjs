#!/usr/bin/env node
// Interactive MCP-aligned OAuth 2.1 login helper for adapter-claude:
// starts an ephemeral 127.0.0.1 loopback callback server, opens the user's
// browser for PKCE authorization, exchanges the authorization code via
// `agenthooksprotocol/oauth`, and persists tokens + client registration to a
// `0600` JSON file shared with the Claude Code plugin (`~/.claude/ahp-oauth.json`).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auth } from "agenthooksprotocol/oauth";

/** Default JSON store path shared with `src/oauth.ts`. */
export function defaultOAuthStorePath(home = homedir()) {
  return join(home, ".claude", "ahp-oauth.json");
}

/**
 * Node-side `OAuthClientProvider` persisting per-endpoint tokens, client
 * registration, and PKCE verifiers to a `0600` JSON file.
 */
export class NodeFileOAuthClientProvider {
  #storePath;
  #key;
  #staticClientInfo;
  #onRedirect;
  #lastState;

  constructor(options) {
    this.#storePath = options.storePath ?? defaultOAuthStorePath();
    this.#key = options.key;
    this.#staticClientInfo = options.clientInformation;
    this.#onRedirect = options.onRedirect;
    this.redirectUrl = options.redirectUrl;
    this.clientMetadataUrl = options.clientMetadataUrl;
    this.clientMetadata = options.clientMetadata ?? {
      client_name: "Claude Code AHP Adapter",
      redirect_uris: this.redirectUrl ? [String(this.redirectUrl)] : [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  get lastState() {
    return this.#lastState;
  }

  state() {
    this.#lastState = randomBytes(24).toString("base64url");
    return this.#lastState;
  }

  async clientInformation() {
    const store = await this.#readStore();
    return store[this.#key]?.clientInformation ?? this.#staticClientInfo;
  }

  async saveClientInformation(clientInformation) {
    await this.#update((entry) => ({ ...entry, clientInformation }));
  }

  async tokens() {
    const store = await this.#readStore();
    return store[this.#key]?.tokens;
  }

  async saveTokens(tokens) {
    await this.#update((entry) => ({ ...entry, tokens }));
  }

  async saveCodeVerifier(codeVerifier) {
    await this.#update((entry) => ({ ...entry, codeVerifier }));
  }

  async codeVerifier() {
    const store = await this.#readStore();
    const verifier = store[this.#key]?.codeVerifier;
    if (!verifier) throw new Error(`No PKCE code verifier stored for ${this.#key}`);
    return verifier;
  }

  async invalidateCredentials(scope) {
    const store = await this.#readStore();
    const entry = store[this.#key];
    if (!entry) return;
    if (scope === "all") {
      delete store[this.#key];
    } else {
      const next = { ...entry };
      if (scope === "client") delete next.clientInformation;
      if (scope === "tokens") delete next.tokens;
      if (scope === "verifier") delete next.codeVerifier;
      if (Object.keys(next).length === 0) delete store[this.#key];
      else store[this.#key] = next;
    }
    await this.#writeStore(store);
  }

  async redirectToAuthorization(authorizationUrl) {
    await this.#onRedirect?.(authorizationUrl);
  }

  async #readStore() {
    try {
      const parsed = JSON.parse(await readFile(this.#storePath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  async #writeStore(store) {
    await mkdir(dirname(this.#storePath), { recursive: true, mode: 0o700 });
    await writeFile(this.#storePath, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
    await chmod(this.#storePath, 0o600).catch(() => {});
  }

  async #update(mutate) {
    const store = await this.#readStore();
    store[this.#key] = mutate(store[this.#key] ?? {});
    await this.#writeStore(store);
  }
}

/**
 * Start an ephemeral loopback HTTP server on `127.0.0.1:0` to receive a single
 * OAuth 2.1 authorization callback.
 */
export async function startLoopbackCallbackServer(options = {}) {
  const callbackPath = options.path ?? "/callback";
  let pendingResolve;
  let pendingReject;
  let pendingExpectedState;
  let bufferedResult;
  let bufferedError;
  let settled = false;

  const deliver = (result, err) => {
    if (settled) return;
    settled = true;
    if (err) {
      if (pendingReject) pendingReject(err);
      else bufferedError = err;
      return;
    }
    if (pendingResolve) pendingResolve(result);
    else bufferedResult = result;
  };

  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (requestUrl.pathname !== callbackPath) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    const error = requestUrl.searchParams.get("error");
    const errorDescription = requestUrl.searchParams.get("error_description");
    const code = requestUrl.searchParams.get("code");
    const state = requestUrl.searchParams.get("state") ?? undefined;

    if (error) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>OAuth Error</title><p>Authorization failed. You may close this window.</p>");
      deliver(undefined, new Error(errorDescription ? `${error}: ${errorDescription}` : error));
      return;
    }

    if (!code) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>OAuth Error</title><p>Missing authorization code.</p>");
      deliver(undefined, new Error("OAuth callback did not include an authorization code"));
      return;
    }

    if (pendingExpectedState !== undefined && state !== pendingExpectedState) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>OAuth Error</title><p>OAuth state mismatch.</p>");
      deliver(undefined, new Error("OAuth callback state mismatch"));
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Authorized</title><p>Authorization complete. You may close this window.</p>");
    deliver({ code, state }, undefined);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to bind ephemeral loopback port");
  }
  const redirectUrl = `http://127.0.0.1:${address.port}${callbackPath}`;

  return {
    redirectUrl,
    waitForCallback({ expectedState, timeoutMs = 120_000 } = {}) {
      if (bufferedError) return Promise.reject(bufferedError);
      if (bufferedResult) {
        if (expectedState !== undefined && bufferedResult.state !== expectedState) {
          return Promise.reject(new Error("OAuth callback state mismatch"));
        }
        return Promise.resolve(bufferedResult);
      }
      pendingExpectedState = expectedState;
      return new Promise((resolveCallback, rejectCallback) => {
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          rejectCallback(new Error("Timed out waiting for OAuth callback"));
        }, timeoutMs);
        timer.unref?.();
        pendingResolve = (value) => {
          clearTimeout(timer);
          resolveCallback(value);
        };
        pendingReject = (err) => {
          clearTimeout(timer);
          rejectCallback(err);
        };
      });
    },
    close() {
      return new Promise((resolveClose) => {
        server.close(() => resolveClose());
      });
    },
  };
}

/** Open a URL in the system's default browser (best-effort). */
export function openSystemBrowser(url) {
  const href = String(url);
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [href]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", href]]
        : ["xdg-open", [href]];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

/**
 * Run a complete interactive OAuth 2.1 PKCE login flow for an AHP backend URL
 * and persist the resulting tokens to the `0600` JSON store.
 */
export async function runInteractiveLogin(options) {
  const {
    serverUrl,
    storePath = defaultOAuthStorePath(),
    clientId,
    scope,
    fetchFn,
    timeoutMs = 120_000,
    openBrowser = true,
    onRedirect,
  } = options;

  const callbackServer = await startLoopbackCallbackServer();
  try {
    const provider = new NodeFileOAuthClientProvider({
      storePath,
      key: serverUrl,
      redirectUrl: callbackServer.redirectUrl,
      ...(clientId ? { clientInformation: { client_id: clientId } } : {}),
      async onRedirect(authorizationUrl) {
        if (onRedirect) {
          await onRedirect(authorizationUrl);
        } else {
          console.log(`Open the following URL to authorize ${serverUrl}:\n${authorizationUrl.href}`);
          if (openBrowser) openSystemBrowser(authorizationUrl);
        }
      },
    });

    const first = await auth(provider, { serverUrl, scope, fetchFn });
    if (first === "AUTHORIZED") {
      return { result: "AUTHORIZED", tokens: await provider.tokens(), storePath };
    }

    const { code } = await callbackServer.waitForCallback({
      expectedState: provider.lastState,
      timeoutMs,
    });
    const completed = await auth(provider, {
      serverUrl,
      authorizationCode: code,
      scope,
      fetchFn,
    });
    if (completed !== "AUTHORIZED") {
      throw new Error(`Expected AUTHORIZED after token exchange, got ${completed}`);
    }
    return { result: "AUTHORIZED", tokens: await provider.tokens(), storePath };
  } finally {
    await callbackServer.close();
  }
}

function parseCliArgs(argv) {
  const parsed = { openBrowser: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--scope") parsed.scope = argv[++i];
    else if (arg === "--client-id") parsed.clientId = argv[++i];
    else if (arg === "--store") parsed.storePath = argv[++i];
    else if (arg === "--no-browser") parsed.openBrowser = false;
    else if (arg && !arg.startsWith("-") && !parsed.serverUrl) parsed.serverUrl = arg;
  }
  return parsed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.serverUrl) {
    console.error("Usage: node scripts/oauth-login.mjs <server-url> [--scope <scopes>] [--client-id <id>] [--store <path>] [--no-browser]");
    process.exit(1);
  }
  runInteractiveLogin(args)
    .then(({ storePath }) => {
      console.log(`Authorized ${args.serverUrl}. Tokens saved to ${storePath} (0600).`);
    })
    .catch((error) => {
      console.error(`OAuth login failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}

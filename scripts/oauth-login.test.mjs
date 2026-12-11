import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  NodeFileOAuthClientProvider,
  runInteractiveLogin,
  startLoopbackCallbackServer,
} from "./oauth-login.mjs";

describe("NodeFileOAuthClientProvider", () => {
  it("persists tokens, client info, and code verifier with 0600 permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ahp-oauth-test-"));
    const storePath = join(dir, "nested", "ahp-oauth.json");
    try {
      const provider = new NodeFileOAuthClientProvider({
        storePath,
        key: "https://hooks.example/ahp",
        redirectUrl: "http://127.0.0.1:9999/callback",
      });

      assert.equal(await provider.tokens(), undefined);
      assert.equal(await provider.clientInformation(), undefined);

      await provider.saveClientInformation({
        client_id: "client-1",
        redirect_uris: ["http://127.0.0.1:9999/callback"],
      });
      await provider.saveTokens({ access_token: "tok-1", token_type: "Bearer", refresh_token: "ref-1" });
      await provider.saveCodeVerifier("verifier-1");

      const fileStat = await stat(storePath);
      assert.equal(fileStat.mode & 0o777, 0o600);

      assert.deepEqual(await provider.clientInformation(), {
        client_id: "client-1",
        redirect_uris: ["http://127.0.0.1:9999/callback"],
      });
      assert.deepEqual(await provider.tokens(), {
        access_token: "tok-1",
        token_type: "Bearer",
        refresh_token: "ref-1",
      });
      assert.equal(await provider.codeVerifier(), "verifier-1");

      await provider.invalidateCredentials("tokens");
      assert.equal(await provider.tokens(), undefined);
      assert.equal((await provider.clientInformation())?.client_id, "client-1");

      await provider.invalidateCredentials("all");
      const raw = JSON.parse(await readFile(storePath, "utf8"));
      assert.deepEqual(raw, {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("startLoopbackCallbackServer", () => {
  it("binds an ephemeral port, verifies state, and returns the authorization code", async () => {
    const server = await startLoopbackCallbackServer();
    try {
      assert.match(server.redirectUrl, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const pending = server.waitForCallback({ expectedState: "state-abc", timeoutMs: 5000 });

      const callbackUrl = new URL(server.redirectUrl);
      callbackUrl.searchParams.set("code", "auth-code-42");
      callbackUrl.searchParams.set("state", "state-abc");
      const res = await fetch(callbackUrl);
      assert.equal(res.status, 200);

      const result = await pending;
      assert.deepEqual(result, { code: "auth-code-42", state: "state-abc" });
    } finally {
      await server.close();
    }
  });

  it("rejects on state mismatch", async () => {
    const server = await startLoopbackCallbackServer();
    try {
      const assertion = assert.rejects(
        server.waitForCallback({ expectedState: "expected-state", timeoutMs: 5000 }),
        /state mismatch/i,
      );
      const callbackUrl = new URL(server.redirectUrl);
      callbackUrl.searchParams.set("code", "auth-code-42");
      callbackUrl.searchParams.set("state", "wrong-state");
      const res = await fetch(callbackUrl);
      assert.equal(res.status, 400);
      await assertion;
    } finally {
      await server.close();
    }
  });
});

describe("runInteractiveLogin", () => {
  it("completes discovery, DCR, PKCE redirect via loopback, and persists tokens (0600)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ahp-login-test-"));
    const storePath = join(dir, "ahp-oauth.json");
    const serverUrl = "https://hooks.example/ahp";
    const asOrigin = "https://auth.example";
    let exchangedCode;
    let exchangedVerifier;

    const mockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://hooks.example/.well-known/oauth-protected-resource/ahp") {
        return new Response(
          JSON.stringify({ resource: serverUrl, authorization_servers: [asOrigin] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${asOrigin}/.well-known/oauth-authorization-server`) {
        return new Response(
          JSON.stringify({
            issuer: asOrigin,
            authorization_endpoint: `${asOrigin}/authorize`,
            token_endpoint: `${asOrigin}/token`,
            registration_endpoint: `${asOrigin}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${asOrigin}/register`) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({ client_id: "registered-client-1", redirect_uris: body.redirect_uris }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `${asOrigin}/token`) {
        const params = new URLSearchParams(String(init?.body ?? ""));
        exchangedCode = params.get("code");
        exchangedVerifier = params.get("code_verifier");
        return new Response(
          JSON.stringify({
            access_token: "interactive-access-token",
            token_type: "Bearer",
            refresh_token: "interactive-refresh-token",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    try {
      const outcome = await runInteractiveLogin({
        serverUrl,
        storePath,
        scope: "hooks:write",
        openBrowser: false,
        fetchFn: mockFetch,
        timeoutMs: 5000,
        async onRedirect(authorizationUrl) {
          const redirectUri = authorizationUrl.searchParams.get("redirect_uri");
          const state = authorizationUrl.searchParams.get("state");
          assert.ok(redirectUri, "authorization URL must include redirect_uri");
          assert.ok(state, "authorization URL must include state");
          assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");

          // Simulate the user's browser completing authorization and hitting our loopback server.
          const callback = new URL(redirectUri);
          callback.searchParams.set("code", "pkce-code-777");
          callback.searchParams.set("state", state);
          const res = await fetch(callback);
          assert.equal(res.status, 200);
        },
      });

      assert.equal(outcome.result, "AUTHORIZED");
      assert.equal(outcome.tokens?.access_token, "interactive-access-token");
      assert.equal(exchangedCode, "pkce-code-777");
      assert.ok(exchangedVerifier && exchangedVerifier.length >= 43);

      const fileStat = await stat(storePath);
      assert.equal(fileStat.mode & 0o777, 0o600);
      const saved = JSON.parse(await readFile(storePath, "utf8"));
      assert.equal(saved[serverUrl]?.tokens?.access_token, "interactive-access-token");
      assert.equal(saved[serverUrl]?.clientInformation?.client_id, "registered-client-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

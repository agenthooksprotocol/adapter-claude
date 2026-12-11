// MCP-aligned OAuth 2.1 client support for the Claude Code adapter:
// - `FileOAuthClientProvider`: persists tokens, client registration, and PKCE
//   verifiers per endpoint in a `0600` JSON file via the adapter's `Host`.
// - `createAuthProviderResolver`: selects `ClientCredentialsProvider` for
//   unattended `client_credentials` backends and `FileOAuthClientProvider` for
//   interactive / server-advertised OAuth backends.
import type { AuthContext, AuthProviderResolver } from "agenthooksprotocol/client";
import {
  ClientCredentialsProvider,
  type OAuthClientInformation,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from "agenthooksprotocol/oauth";
import { type Host, readEnvironmentVariable } from "./runtime/host.js";

export interface OAuthStoreEntry {
  tokens?: OAuthTokens;
  clientInformation?: OAuthClientInformationFull;
  codeVerifier?: string;
}

export type OAuthStoreData = Record<string, OAuthStoreEntry>;

export interface OAuthStorage {
  read(): Promise<OAuthStoreData>;
  write(data: OAuthStoreData): Promise<void>;
}

export interface FileOAuthClientProviderOptions {
  storage: OAuthStorage;
  key: string;
  redirectUrl?: string | URL;
  clientMetadata?: OAuthClientMetadata;
  clientMetadataUrl?: string;
  clientInformation?: OAuthClientInformation;
  onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
}

const DEFAULT_REDIRECT_URL = "http://127.0.0.1/callback";

/** Default JSON store path for persisted OAuth tokens and client registrations. */
export function defaultOAuthStorePath(home: string | undefined): string | undefined {
  if (!home) return undefined;
  return home.endsWith("/") ? `${home}.claude/ahp-oauth.json` : `${home}/.claude/ahp-oauth.json`;
}

/** `OAuthStorage` backed by a `0600` JSON file accessed through `Host`. */
export function hostOAuthStorage(host: Host, path: string): OAuthStorage {
  return {
    async read(): Promise<OAuthStoreData> {
      try {
        if (!(await host.exists(path))) return {};
        const parsed: unknown = JSON.parse(await host.read(path));
        return isRecord(parsed) ? (parsed as OAuthStoreData) : {};
      } catch {
        return {};
      }
    },
    async write(data: OAuthStoreData): Promise<void> {
      await host.write(path, `${JSON.stringify(data, null, 2)}\n`);
      // Enforce owner-only (0600) permissions on platforms that support chmod.
      await host.run(["chmod", "600", path], { timeoutMs: 5000 }).catch(() => {});
    },
  };
}

/** In-memory fallback `OAuthStorage` when no HOME directory is available. */
export function memoryOAuthStorage(): OAuthStorage {
  let store: OAuthStoreData = {};
  return {
    async read(): Promise<OAuthStoreData> {
      return structuredClone(store);
    },
    async write(data: OAuthStoreData): Promise<void> {
      store = structuredClone(data);
    },
  };
}

/**
 * MCP-compatible `OAuthClientProvider` persisting per-endpoint tokens,
 * dynamic client registration info, and PKCE verifiers to a `0600` JSON file.
 */
export class FileOAuthClientProvider implements OAuthClientProvider {
  readonly #storage: OAuthStorage;
  readonly #key: string;
  readonly #staticClientInfo: OAuthClientInformation | undefined;
  readonly #onRedirect: ((authorizationUrl: URL) => void | Promise<void>) | undefined;
  readonly redirectUrl: string | URL;
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl: string | undefined;

  constructor(options: FileOAuthClientProviderOptions) {
    this.#storage = options.storage;
    this.#key = options.key;
    this.#staticClientInfo = options.clientInformation;
    this.#onRedirect = options.onRedirect;
    this.redirectUrl = options.redirectUrl ?? DEFAULT_REDIRECT_URL;
    this.clientMetadataUrl = options.clientMetadataUrl;
    this.clientMetadata = options.clientMetadata ?? {
      client_name: "Claude Code AHP Adapter",
      redirect_uris: [String(this.redirectUrl)],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return crypto.randomUUID();
  }

  async clientInformation(): Promise<OAuthClientInformation | undefined> {
    const store = await this.#storage.read();
    return store[this.#key]?.clientInformation ?? this.#staticClientInfo;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationFull): Promise<void> {
    await this.#update((entry) => ({ ...entry, clientInformation }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const store = await this.#storage.read();
    return store[this.#key]?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.#update((entry) => ({ ...entry, tokens }));
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.#update((entry) => ({ ...entry, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const store = await this.#storage.read();
    const verifier = store[this.#key]?.codeVerifier;
    if (!verifier) throw new Error(`No PKCE code verifier stored for ${this.#key}`);
    return verifier;
  }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier"): Promise<void> {
    const store = await this.#storage.read();
    const entry = store[this.#key];
    if (!entry) return;
    if (scope === "all") {
      delete store[this.#key];
    } else {
      const next: OAuthStoreEntry = { ...entry };
      if (scope === "client") delete next.clientInformation;
      if (scope === "tokens") delete next.tokens;
      if (scope === "verifier") delete next.codeVerifier;
      if (Object.keys(next).length === 0) delete store[this.#key];
      else store[this.#key] = next;
    }
    await this.#storage.write(store);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.#onRedirect?.(authorizationUrl);
  }

  async #update(mutate: (current: OAuthStoreEntry) => OAuthStoreEntry): Promise<void> {
    const store = await this.#storage.read();
    store[this.#key] = mutate(store[this.#key] ?? {});
    await this.#storage.write(store);
  }
}

export interface AuthProviderResolverOptions {
  storePath?: string;
  storage?: OAuthStorage;
  onRedirect?: (authorizationUrl: URL, context: AuthContext) => void | Promise<void>;
  log?: (text: string, debug?: boolean) => void;
}

interface BackendAuthConfig {
  type?: unknown;
  flow?: unknown;
  clientId?: unknown;
  clientSecretEnv?: unknown;
  clientSecretRef?: unknown;
  scopes?: unknown;
}

/**
 * Build a per-endpoint `AuthProviderResolver` for `Hooks`:
 * - Static `bearer` backends return `undefined` (handled by `resolveBearerToken`).
 * - `oauth` backends with `flow: "client_credentials"` use `ClientCredentialsProvider`.
 * - `oauth` backends with `authorization_code_pkce` (or HTTP backends without
 *   static bearer auth, supporting MCP-style 401 discovery) use `FileOAuthClientProvider`.
 */
export function createAuthProviderResolver(
  host: Host,
  registration: { hooks: readonly Record<string, unknown>[] },
  options: AuthProviderResolverOptions = {},
): AuthProviderResolver {
  const byId = new Map<string, BackendAuthConfig>();
  const byUrl = new Map<string, BackendAuthConfig>();
  for (const hook of registration.hooks) {
    const auth = isRecord(hook.authentication) ? (hook.authentication as BackendAuthConfig) : undefined;
    if (!auth) continue;
    if (typeof hook.id === "string") byId.set(hook.id, auth);
    if (isRecord(hook.transport) && typeof hook.transport.url === "string") byUrl.set(hook.transport.url, auth);
  }

  const storePath = options.storePath ?? defaultOAuthStorePath(host.environment.HOME);
  const storage = options.storage ?? (storePath ? hostOAuthStorage(host, storePath) : memoryOAuthStorage());
  const providers = new Map<string, OAuthClientProvider>();

  return async (context: AuthContext): Promise<OAuthClientProvider | undefined> => {
    const auth = (context.backendId ? byId.get(context.backendId) : undefined) ?? byUrl.get(context.url);
    if (auth?.type === "bearer") return undefined;

    const cacheKey = `${context.backendId ?? ""}\0${context.url}`;
    const cached = providers.get(cacheKey);
    if (cached) return cached;

    if (auth?.type === "oauth" && auth.flow === "client_credentials") {
      const clientId = typeof auth.clientId === "string" ? auth.clientId : undefined;
      const clientSecret = await resolveClientSecret(host, auth);
      if (!clientId || !clientSecret) {
        options.log?.(`OAuth client_credentials for ${context.backendId ?? context.url} is missing clientId or clientSecret`, true);
        return undefined;
      }
      const scopes = Array.isArray(auth.scopes) ? auth.scopes.filter((s): s is string => typeof s === "string") : [];
      const provider = new ClientCredentialsProvider({
        clientId,
        clientSecret,
        ...(scopes.length ? { scope: scopes.join(" ") } : {}),
        clientName: "Claude Code AHP Adapter",
      });
      providers.set(cacheKey, provider);
      return provider;
    }

    const clientId = auth?.type === "oauth" && typeof auth.clientId === "string" ? auth.clientId : undefined;
    const provider = new FileOAuthClientProvider({
      storage,
      key: context.url,
      ...(clientId ? { clientInformation: { client_id: clientId } } : {}),
      onRedirect: async (authorizationUrl) => {
        if (options.onRedirect) {
          await options.onRedirect(authorizationUrl, context);
          return;
        }
        options.log?.(
          `OAuth login required for ${context.backendId ?? context.url}. Run: npm run oauth:login -- ${context.url} (or open ${authorizationUrl.href})`,
        );
      },
    });
    providers.set(cacheKey, provider);
    return provider;
  };
}

async function resolveClientSecret(host: Host, auth: BackendAuthConfig): Promise<string | undefined> {
  if (typeof auth.clientSecretEnv === "string" && auth.clientSecretEnv.length > 0) {
    return readEnvironmentVariable(host, auth.clientSecretEnv);
  }
  if (typeof auth.clientSecretRef === "string" && auth.clientSecretRef.length > 0) {
    const envName = auth.clientSecretRef.startsWith("env:") ? auth.clientSecretRef.slice(4) : auth.clientSecretRef;
    return readEnvironmentVariable(host, envName);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

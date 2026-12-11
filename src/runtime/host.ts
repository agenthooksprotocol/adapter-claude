// The engine as the adapter uses it. Claude Code reads a hooks module's source
// and admits `$` only as `$.noun.event(...)` at a call site inside a hook, so
// the one hook that starts the adapter spells each call there (lifecycle.ts)
// and hands the rest of the adapter these closures instead of `$`.
import type { HttpInit, HttpResponse, ProcessRunInit, ProcessRunResult, ProcessSpawnRequest, SessionVersion, UiLogOptions } from "claude-code";

export type SpawnStream = AsyncIterable<{ stream: "stdout" | "stderr"; text: string }>;

export type ApiRow = { role: string; content: readonly Record<string, unknown>[] };

export interface Host {
  fetch(url: string, init: HttpInit): Promise<HttpResponse>;
  run(argv: readonly string[], init?: ProcessRunInit): Promise<ProcessRunResult>;
  spawn(request: ProcessSpawnRequest): SpawnStream;
  after(ms: number, callback: () => void): { cancel(): void };
  log(text: string, options?: UiLogOptions): void;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  /** The conversation as the next request is built from it, in API form. */
  messages(agentId?: string): Promise<readonly ApiRow[]>;
  version(): Promise<SessionVersion>;
  sessionId(): Promise<string>;
  /** The environment variables `$.env.get` read by literal name. */
  environment: Readonly<Record<string, string | undefined>>;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One environment variable of Claude Code's process, by a run-time name
 * (a registration's `tokenEnv` or `valueEnv`): the literal reads first, then
 * `printenv`, as `$.env.get` takes only names spelled in the source. */
export async function readEnvironmentVariable(host: Host, name: string): Promise<string | undefined> {
  if (Object.hasOwn(host.environment, name)) return host.environment[name];
  if (!NAME.test(name)) return undefined;
  const { exitCode, stdout } = await host.run(["printenv", name], { timeoutMs: 5000 });
  if (exitCode !== 0) return undefined;
  return stdout.replace(/\n$/, "");
}

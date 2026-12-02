import { sanitizeSubprocessEnv } from "./runtime-primitives.ts";
import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";
import type { ProviderUsageResult } from "@get-bb/plugin-sdk/provider-bridge";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAntigravityCommand, resolveAntigravityProfileArgs } from "./cli.ts";

const USAGE_TIMEOUT_MS = 15_000;
const ACP_QUOTA_TIMEOUT_MS = 30_000;
// bb aborts a `provider/usage` host request after 30 s and keeps the previous numbers, so the
// whole collection (print mode plus the agy acp fallback) has to finish well inside that.
const USAGE_TOTAL_BUDGET_MS = 25_000;
// Below this, starting agy acp cannot finish, so the fallback is skipped.
const ACP_QUOTA_MIN_BUDGET_MS = 3_000;
// How long a print-mode eligibility rejection sends usage straight to agy acp.
const PRINT_MODE_INELIGIBLE_TTL_MS = 30 * 60_000;
// bb can ask again right after a slow collection (another pane, a retry); a fresh result is reused
// for this long instead of starting another agy process on an already busy host.
const USAGE_RESULT_REUSE_MS = 20_000;
const ACP_QUOTA_KILL_GRACE_MS = 2_000;
const ACP_QUOTA_LOG_POLL_MS = 200;
const LANGUAGE_SERVER_QUOTA_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const LANGUAGE_SERVER_HTTP_PORT_PATTERN = /Language server listening on random port at (\d+) for HTTP\s*$/mu;
const USAGE_CACHE_TTL_MS = 60_000;
const PROVIDER_ID = "antigravity-plus";
const PLUGIN_ID = "antigravity-plus";

const agyBucketSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  window: z.string().optional(),
  remaining_fraction: z.number().optional(),
  remaining_amount: z.number().optional(),
  disabled: z.boolean().optional(),
  reset_time: z.string().nullable().optional(),
}).passthrough();

const agyGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  buckets: z.array(agyBucketSchema).default([]),
}).passthrough();

const agyUsageCommandSchema = z.object({
  status: z.string().optional(),
  error: z.unknown().optional(),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      description: z.string().optional(),
      groups: z.array(agyGroupSchema).default([]),
      buckets: z.array(agyBucketSchema).optional(),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

type AgyBucket = z.infer<typeof agyBucketSchema>;

// `RetrieveUserQuotaSummary` from the language server embedded in `agy acp` returns the same
// groups and buckets as `agy -p /usage`, but with proto3 JSON (camelCase) field names.
const languageServerBucketSchema = z.object({
  bucketId: z.string().min(1).optional(),
  displayName: z.string().min(1),
  window: z.string().optional(),
  remainingFraction: z.number().optional(),
  remainingAmount: z.number().optional(),
  disabled: z.boolean().optional(),
  resetTime: z.string().nullable().optional(),
}).passthrough();

const languageServerQuotaSchema = z.object({
  response: z.object({
    description: z.string().optional(),
    groups: z.array(z.object({
      displayName: z.string().min(1),
      description: z.string().optional(),
      buckets: z.array(languageServerBucketSchema).default([]),
    }).passthrough()).default([]),
  }).passthrough(),
}).passthrough();

function clampUsedPercent(remainingFraction: number): number {
  if (!Number.isFinite(remainingFraction)) return 0;
  const used = (1 - remainingFraction) * 100;
  return Math.min(100, Math.max(0, Math.round(used)));
}

function normalizeResetIso(resetTime: string | null | undefined): string | null {
  if (!resetTime) return null;
  const parsed = new Date(resetTime);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function collapseWhitespace(text: string): string {
  return text.trim().split(/\s+/u).join(" ");
}

function stripTrailingToken(text: string, tokenLower: string): string {
  const suffix = ` ${tokenLower}`;
  if (text.toLowerCase().endsWith(suffix)) {
    return text.slice(0, -suffix.length);
  }
  return text;
}

function shortenGroupName(groupName: string): string {
  const normalized = collapseWhitespace(groupName);
  const lower = normalized.toLowerCase();
  if (lower === "gemini models") return "Gemini";
  if (lower === "claude and gpt models") return "Claude/GPT";
  if (lower === "gemini 4 argon") return "Argon";
  return stripTrailingToken(normalized, "models");
}

function formatWindowSuffix(bucket: AgyBucket): string {
  const win = bucket.window?.trim().toLowerCase();
  const normalizedName = collapseWhitespace(bucket.name);
  const lowerName = normalizedName.toLowerCase();
  if (win === "5h" || win === "five-hour" || lowerName.startsWith("five hour")) return "5h";
  if (win === "weekly" || lowerName.includes("weekly")) return "7d";
  if (win === "daily" || lowerName.includes("daily")) return "1d";
  if (win) return win;
  const withoutRemaining = stripTrailingToken(normalizedName, "remaining");
  const withoutLimit = stripTrailingToken(withoutRemaining, "limit");
  return withoutLimit.toLowerCase() === "limit" ? "" : withoutLimit;
}

function orderedUsageBuckets(buckets: AgyBucket[]): AgyBucket[] {
  const visible = buckets.filter(bucket =>
    !bucket.disabled && (bucket.remaining_fraction !== undefined || bucket.remaining_amount === undefined)
  );
  const slots: number[] = [];
  const fiveHour: AgyBucket[] = [];
  const weekly: AgyBucket[] = [];
  for (const [index, bucket] of visible.entries()) {
    const period = formatWindowSuffix(bucket);
    if (period !== "5h" && period !== "7d") continue;
    slots.push(index);
    const samePeriod = period === "5h" ? fiveHour : weekly;
    samePeriod.push(bucket);
  }
  // Other limits keep their positions in the group.
  const ordered = fiveHour.concat(weekly);
  slots.forEach((slot, index) => { visible[slot] = ordered[index]; });
  return visible;
}

export function formatBucketWindowLabel(groupName: string | null, bucket: AgyBucket): string {
  const suffix = formatWindowSuffix(bucket);
  if (!groupName) return suffix || bucket.name;
  const shortGroup = shortenGroupName(groupName);
  if (!suffix || shortGroup.toLowerCase() === suffix.toLowerCase()) return shortGroup;
  return `${shortGroup} ${suffix}`;
}

export function normalizeAntigravityUsageOutput(stdout: string): ProviderUsageResult {
  const trimmed = stdout.trim();
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    if (isUnauthenticatedFailure(trimmed)) return { supported: true, usage: { status: "unauthenticated" } };
    if (isExpiredFailure(trimmed)) return { supported: true, usage: { status: "expired" } };
    return {
      supported: true,
      usage: {
        status: "error",
        message: "Antigravity CLI returned malformed usage JSON.",
        planLabel: null,
        accountEmail: null,
      },
    };
  }

  const parsed = agyUsageCommandSchema.safeParse(raw);
  if (!parsed.success) {
    if (isUnauthenticatedFailure(trimmed)) return { supported: true, usage: { status: "unauthenticated" } };
    if (isExpiredFailure(trimmed)) return { supported: true, usage: { status: "expired" } };
    return {
      supported: true,
      usage: {
        status: "error",
        message: "Antigravity CLI usage response was malformed.",
        planLabel: null,
        accountEmail: null,
      },
    };
  }

  const data = parsed.data.command.data;
  const groups = data.groups.length ? data.groups : [{ name: null, buckets: data.buckets ?? [] }];
  return usageResultFromGroups(groups);
}

/** Normalizes the `RetrieveUserQuotaSummary` response of the language server inside `agy acp`. */
export function normalizeLanguageServerQuota(raw: unknown): ProviderUsageResult | null {
  const parsed = languageServerQuotaSchema.safeParse(raw);
  if (!parsed.success) return null;
  return usageResultFromGroups(parsed.data.response.groups.map(group => ({
    name: group.displayName,
    buckets: group.buckets.map((bucket): AgyBucket => ({
      ...(bucket.bucketId !== undefined ? { id: bucket.bucketId } : {}),
      name: bucket.displayName,
      ...(bucket.window !== undefined ? { window: bucket.window } : {}),
      ...(bucket.remainingFraction !== undefined ? { remaining_fraction: bucket.remainingFraction } : {}),
      ...(bucket.remainingAmount !== undefined ? { remaining_amount: bucket.remainingAmount } : {}),
      ...(bucket.disabled !== undefined ? { disabled: bucket.disabled } : {}),
      ...(bucket.resetTime !== undefined ? { reset_time: bucket.resetTime } : {}),
    })),
  })));
}

function usageResultFromGroups(groups: Array<{ name: string | null; buckets: AgyBucket[] }>): ProviderUsageResult {
  const windows: Array<{
    label: string;
    usedPercent: number;
    resetsAt: string | null;
    kind: "custom";
    model: null;
  }> = [];

  for (const group of groups) {
    for (const bucket of orderedUsageBuckets(group.buckets)) {
      windows.push({
        label: formatBucketWindowLabel(group.name, bucket),
        usedPercent: clampUsedPercent(bucket.remaining_fraction ?? 0),
        resetsAt: normalizeResetIso(bucket.reset_time),
        kind: "custom",
        model: null,
      });
    }
  }

  return {
    supported: true,
    usage: {
      status: "ok",
      accountEmail: null,
      planLabel: null,
      windows,
    },
  };
}

function isUnauthenticatedFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("not signed in") ||
    lower.includes("authentication required") ||
    lower.includes("login") && lower.includes("required") ||
    lower.includes("unauthenticated")
  );
}

function isExpiredFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("token expired") ||
    lower.includes("session expired") ||
    lower.includes("invalid_grant") ||
    lower.includes("reauthenticate")
  );
}

function isApiKeyQuotaFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return lower.includes("gemini_api_key") || lower.includes("no account quota");
}

function apiKeyQuotaResult(): ProviderUsageResult {
  return {
    supported: true,
    usage: {
      status: "error",
      message: "GEMINI_API_KEY sign-in has no Antigravity subscription quota.",
      planLabel: "GEMINI_API_KEY",
      accountEmail: null,
    },
  };
}

function isIneligibleFailure(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("eligibility check failed") ||
    lower.includes("not eligible for antigravity") ||
    lower.includes("not currently available in your location")
  );
}

function ineligibleResult(): ProviderUsageResult {
  return {
    supported: true,
    usage: {
      status: "error",
      message: "Antigravity CLI print mode rejected this account as not eligible in this machine's region, so usage could not be read. Threads may still work.",
      planLabel: null,
      accountEmail: null,
    },
  };
}

export interface AcpQuotaReaderOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawn?: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
  fetch?: typeof globalThis.fetch;
}

/**
 * Reads quota from the language server that `agy acp` starts on localhost.
 *
 * `agy -p` runs an account eligibility check that ACP sessions do not, so this keeps usage
 * working where threads work but `agy -p /usage` is rejected. `session/list` starts the
 * language server without creating a conversation; `--log-file` reveals its HTTP port.
 * Returns null when the quota cannot be read this way.
 */
export async function readAntigravityUsageViaAcp(options: AcpQuotaReaderOptions): Promise<ProviderUsageResult | null> {
  const timeoutMs = options.timeoutMs ?? ACP_QUOTA_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const spawn = options.spawn ?? ((command, args, spawnOptions) =>
    nodeSpawn(command, args, { ...spawnOptions, stdio: ["pipe", "pipe", "pipe"], shell: false }));
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const logDir = await mkdtemp(join(tmpdir(), "agy-usage-"));
  const logFile = join(logDir, "acp.log");
  let child: ChildProcessWithoutNullStreams | null = null;
  try {
    child = spawn(
      options.command,
      ["acp", "--disable-telemetry", "--log-file", logFile, ...resolveAntigravityProfileArgs(options.env)],
      { cwd: options.cwd, env: options.env },
    );
    const exited = new Promise<null>(resolve => {
      child?.once("exit", () => resolve(null));
      child?.once("error", () => resolve(null));
    });
    child.stdin.on("error", () => {});
    child.stderr.resume();
    const responses = new Map<number, (message: Record<string, unknown>) => void>();
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          if (typeof message.id === "number") responses.get(message.id)?.(message);
        } catch {
          // Ignore non-JSON output.
        }
      }
    });
    const remaining = () => Math.max(0, deadline - Date.now());
    const timeout = (ms: number) => new Promise<null>(resolve => {
      const timer = setTimeout(() => resolve(null), ms);
      timer.unref?.();
    });
    const request = async (id: number, method: string, params: Record<string, unknown>) => {
      const response = new Promise<Record<string, unknown>>(resolve => responses.set(id, resolve));
      child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const message = await Promise.race([response, exited, timeout(remaining())]);
      responses.delete(id);
      return message && "result" in message ? message : null;
    };

    if (!await request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} })) return null;
    if (!await request(2, "session/list", {})) return null;

    let port: number | null = null;
    while (port === null && remaining() > 0) {
      const log = await readFile(logFile, "utf8").catch(() => "");
      const match = LANGUAGE_SERVER_HTTP_PORT_PATTERN.exec(log);
      if (match) {
        port = Number(match[1]);
        break;
      }
      if (await Promise.race([exited.then(() => true), timeout(ACP_QUOTA_LOG_POLL_MS).then(() => false)])) return null;
    }
    if (port === null || !Number.isInteger(port) || port <= 0 || port > 65_535) return null;

    const response = await fetchImpl(`http://127.0.0.1:${port}${LANGUAGE_SERVER_QUOTA_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(1, remaining())),
    });
    if (!response.ok) return null;
    return normalizeLanguageServerQuota(await response.json());
  } catch {
    return null;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const running = child;
      running.kill("SIGTERM");
      const killTimer = setTimeout(() => running.kill("SIGKILL"), ACP_QUOTA_KILL_GRACE_MS);
      killTimer.unref?.();
      running.once("exit", () => clearTimeout(killTimer));
    }
    await rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Hosts (agy binary + profile) whose print mode last failed the eligibility check, with the time it did. */
const printModeIneligibleAt = new Map<string, number>();

/** Collections in progress and the last successful result, per host (agy binary + profile). */
const usageInflight = new Map<string, Promise<ProviderUsageResult>>();
const usageLastOk = new Map<string, { at: number; result: ProviderUsageResult }>();

/** Forgets remembered print-mode rejections and reusable results (tests, account switches). */
export function resetAntigravityUsageProbeState(): void {
  printModeIneligibleAt.clear();
  usageInflight.clear();
  usageLastOk.clear();
}

const isOkUsage = (result: ProviderUsageResult | null): result is ProviderUsageResult =>
  (result?.usage as { status?: string } | undefined)?.status === "ok";

export async function readAntigravityProviderUsage(options?: {
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  execFile?: (...args: Parameters<typeof experimental_execHostFile>) => Promise<Awaited<ReturnType<typeof experimental_execHostFile>>>;
  resolveCommand?: (command: string, opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => string | null;
  readViaAcp?: (options: AcpQuotaReaderOptions) => Promise<ProviderUsageResult | null>;
  /** Total time for print mode plus the agy acp fallback (default 25 s, inside bb's 30 s limit). */
  budgetMs?: number;
  now?: () => number;
}): Promise<ProviderUsageResult> {
  const now = options?.now ?? Date.now;
  const deadline = now() + (options?.budgetMs ?? USAGE_TOTAL_BUDGET_MS);
  const remaining = () => Math.max(0, deadline - now());
  const command = options?.command ?? "agy";
  const cwd = options?.cwd ?? process.cwd();
  const env = sanitizeSubprocessEnv(options?.env);
  const resolveCommand = options?.resolveCommand ?? resolveAntigravityCommand;

  let resolvedCommand: string | null;
  try {
    resolvedCommand = command ? await resolveCommand(command, { cwd, env }) : null;
  } catch {
    return {
      supported: true,
      usage: {
        status: "error",
        message: "Antigravity CLI usage could not be collected.",
        planLabel: null,
        accountEmail: null,
      },
    };
  }
  if (!resolvedCommand) {
    return { supported: true, usage: { status: "not_installed" } };
  }

  const probeKey = JSON.stringify([resolvedCommand, resolveAntigravityProfileArgs(env)]);
  const reusable = usageLastOk.get(probeKey);
  if (reusable && now() - reusable.at < USAGE_RESULT_REUSE_MS) return reusable.result;
  const running = usageInflight.get(probeKey);
  if (running) return running;
  const collection = collectAntigravityUsage(resolvedCommand, probeKey, cwd, env, options, now, remaining)
    .then(result => {
      if (isOkUsage(result)) usageLastOk.set(probeKey, { at: now(), result });
      return result;
    })
    .finally(() => {
      if (usageInflight.get(probeKey) === collection) usageInflight.delete(probeKey);
    });
  usageInflight.set(probeKey, collection);
  return collection;
}

async function collectAntigravityUsage(
  resolvedCommand: string,
  probeKey: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: Parameters<typeof readAntigravityProviderUsage>[0],
  now: () => number,
  remaining: () => number,
): Promise<ProviderUsageResult> {
  const readViaAcp = options?.readViaAcp ?? readAntigravityUsageViaAcp;
  const tryAcp = async (): Promise<ProviderUsageResult | null> => {
    const budget = remaining();
    if (budget < ACP_QUOTA_MIN_BUDGET_MS) return null;
    return readViaAcp({ command: resolvedCommand, cwd, env, timeoutMs: budget }).catch(() => null);
  };

  // A host whose print mode was just rejected for its region keeps being rejected, so skip the
  // ~3 s rejection and go straight to agy acp. Print mode still runs when agy acp fails, which
  // reports sign-in problems and notices when the rejection is gone.
  const ineligibleAt = printModeIneligibleAt.get(probeKey);
  const skipPrintMode = ineligibleAt !== undefined && now() - ineligibleAt < PRINT_MODE_INELIGIBLE_TTL_MS;
  if (!skipPrintMode) printModeIneligibleAt.delete(probeKey);
  if (skipPrintMode) {
    const early = await tryAcp();
    if (isOkUsage(early)) return early;
  }

  const { result, diagnostics, retryable } = await readUsageViaPrintMode(
    resolvedCommand, cwd, env, options?.execFile, Math.min(USAGE_TIMEOUT_MS, Math.max(1, remaining())),
  );
  const ineligible = retryable && isIneligibleFailure(diagnostics);
  if (ineligible) printModeIneligibleAt.set(probeKey, now());
  else printModeIneligibleAt.delete(probeKey);
  if (!retryable) return result;
  if (skipPrintMode) return ineligible ? ineligibleResult() : result;

  // Print mode can fail (for example on its eligibility check) while ACP sessions keep working.
  const fallback = await tryAcp();
  if (isOkUsage(fallback)) return fallback;
  if (ineligible) return ineligibleResult();
  return result;
}

async function readUsageViaPrintMode(
  resolvedCommand: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  execFileOverride?: (...args: Parameters<typeof experimental_execHostFile>) => Promise<Awaited<ReturnType<typeof experimental_execHostFile>>>,
  timeoutMs = USAGE_TIMEOUT_MS,
): Promise<{ result: ProviderUsageResult; diagnostics: string; retryable: boolean }> {
  const execFile = execFileOverride ?? experimental_execHostFile;
  const final = (result: ProviderUsageResult, diagnostics = "") => ({ result, diagnostics, retryable: false });
  const genericError = (diagnostics: string) => ({
    result: {
      supported: true,
      usage: {
        status: "error",
        message: "Antigravity CLI usage could not be collected.",
        planLabel: null,
        accountEmail: null,
      },
    } as ProviderUsageResult,
    diagnostics,
    retryable: true,
  });

  try {
    const usageArgs = ["-p", "/usage", "--output-format", "json", ...resolveAntigravityProfileArgs(env)];
    const { stdout, stderr } = await execFile(
      resolvedCommand,
      usageArgs,
      {
        cwd,
        env,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
    );
    const combined = `${stdout}\n${stderr}`;
    const normalized = normalizeAntigravityUsageOutput(stdout);
    const usage = normalized.usage as { status: string };
    if (usage.status !== "error") return final(normalized);
    if (isApiKeyQuotaFailure(combined)) return final(apiKeyQuotaResult());
    if (isUnauthenticatedFailure(combined)) return final({ supported: true, usage: { status: "unauthenticated" } });
    if (isExpiredFailure(combined)) return final({ supported: true, usage: { status: "expired" } });
    return { result: normalized, diagnostics: combined, retryable: true };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return final({ supported: true, usage: { status: "not_installed" } });
    }
    const stdout = error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
    const stderr = error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
    const message = error instanceof Error ? error.message : String(error);
    const combined = `${message}\n${stdout}\n${stderr}`;
    if (isApiKeyQuotaFailure(combined)) return final(apiKeyQuotaResult());
    if (isUnauthenticatedFailure(combined)) return final({ supported: true, usage: { status: "unauthenticated" } });
    if (isExpiredFailure(combined)) return final({ supported: true, usage: { status: "expired" } });
    return genericError(combined);
  }
}

const baseUsageFields = {
  plan: z.object({ id: z.string().min(1), multiplier: z.number().int().positive().nullable() }).nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

const windowKindSchema = z.enum(["five-hour", "daily", "weekly", "custom"]);

const usageResourceWindowSchema = z.object({
  kind: windowKindSchema.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z.object({
    usedUsdCents: z.number().nonnegative(),
    limitUsdCents: z.number().positive(),
  }).nullable(),
});

const usageStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), ...baseUsageFields, windows: z.array(usageResourceWindowSchema) }),
  z.object({ status: z.literal("not_installed"), ...baseUsageFields }),
  z.object({ status: z.literal("unauthenticated"), ...baseUsageFields }),
  z.object({ status: z.literal("expired"), ...baseUsageFields }),
  z.object({ status: z.literal("error"), ...baseUsageFields, message: z.string() }),
]);

const accountKeySchema = z.string().min(1).nullable().default(null);

const usageResourceSchema = z.object({
  accountKey: accountKeySchema,
  id: z.string().min(1),
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({ kind: z.literal("host"), hostId: z.string().min(1), hostName: z.string().min(1) }),
  ]),
});

const listResourcesOutputSchema = z.object({
  label: z.string().min(1).optional(),
  resources: z.array(usageResourceSchema),
});

const getResourceOutputSchema = z.object({
  accountKey: accountKeySchema,
  observedAt: z.number().int().nonnegative().nullable(),
  usage: usageStateSchema,
});

const LIST_RESOURCES_METHOD = "provider-usage.v1.listResources";
const GET_RESOURCE_METHOD = "provider-usage.v1.getResource";

const providerUsageSourceContract = defineRpcContract({
  [LIST_RESOURCES_METHOD]: {
    input: z.object({}),
    output: listResourcesOutputSchema,
    experimental_description: "Host-local usage inventory owned by the antigravity-plus provider plugin.",
  },
  [GET_RESOURCE_METHOD]: {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: getResourceOutputSchema,
    experimental_description: "Returns actual usage for one listed antigravity-plus host resource.",
  },
});

const resourceIdTupleSchema = z.tuple([z.string().min(1), z.string().min(1)]);

export interface AntigravityUsageSourceOptions {
  /** Optional host-side non-secret auth metadata reader to auto-invalidate usage cache on login switches. */
  readHostAuthStamp?: (hostId: string) => Promise<string | null>;
}

export function registerAntigravityUsageSource(
  bb: BbPluginApi,
  options?: AntigravityUsageSourceOptions,
): { clearCache(hostId?: string): void; cachedResourceCount(): number } {
  if (!bb.rpc || !bb.sdk) return { clearCache() {}, cachedResourceCount: () => 0 };

  type CachedObservation = z.infer<typeof getResourceOutputSchema>;
  interface ResourceCacheEntry {
    observation: CachedObservation;
    authStamp: string | null;
    lastFreshGeneration: number;
  }
  const cache = new Map<string, ResourceCacheEntry>();
  const inflight = new Map<string, {
    refresh: boolean;
    generation: number;
    authStamp: string | null;
    promise: Promise<CachedObservation>;
  }>();
  let globalGeneration = 0;
  const hostGenerations = new Map<string, number>();
  let disposed = false;

  const generationForHost = (hostId: string): number => globalGeneration + (hostGenerations.get(hostId) ?? 0);

  const readAuthStamp = async (hostId: string): Promise<string | null> => {
    if (!options?.readHostAuthStamp) return null;
    try {
      const value = await options.readHostAuthStamp(hostId);
      return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
    } catch {
      return null;
    }
  };

  const evictResource = (resourceId: string): void => {
    cache.delete(resourceId);
  };

  type HostLookupResult =
    | { kind: "connected" }
    | { kind: "disconnected" }
    | { kind: "not_found" }
    | { kind: "error" };

  const lookupHost = async (hostId: string): Promise<HostLookupResult> => {
    try {
      const host = await bb.sdk.hosts.get({ hostId });
      return host.status === "disconnected" ? { kind: "disconnected" } : { kind: "connected" };
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 404) {
        return { kind: "not_found" };
      }
      return { kind: "error" };
    }
  };

  const loadResource = async (
    resourceId: string,
    refresh: boolean,
    expectedGeneration: number,
    observedAuthStamp: string | null,
    hostState: HostLookupResult,
  ): Promise<CachedObservation> => {
    const [hostId, providerId] = resourceIdTupleSchema.parse(JSON.parse(resourceId));
    const entry = cache.get(resourceId);
    const previous = entry?.observation;
    const unavailable = (message: string): CachedObservation =>
      getResourceOutputSchema.parse({
        accountKey: previous?.accountKey ?? null,
        observedAt: previous?.observedAt ?? null,
        usage: {
          status: "error",
          accountEmail: null,
          planLabel: null,
          message,
        },
      });

    if (hostState.kind === "not_found") {
      evictResource(resourceId);
      throw new Error("Usage resource no longer exists.");
    }
    if (hostState.kind === "disconnected") return unavailable("Machine is disconnected.");
    if (hostState.kind === "error") return unavailable("Usage could not be collected from this machine.");

    let providers;
    try {
      providers = await bb.sdk.providers.list({ hostId, capability: "usage" });
    } catch {
      return unavailable("Usage could not be collected from this machine.");
    }
    if (!providers.some(p => p.id === providerId && p.pluginId === (bb.pluginId ?? PLUGIN_ID) && p.id === PROVIDER_ID)) {
      evictResource(resourceId);
      throw new Error("Usage resource no longer exists.");
    }

    const needsGenerationRefresh =
      expectedGeneration > 0 && (entry?.lastFreshGeneration ?? 0) < expectedGeneration;
    const previousAuthStamp = entry?.authStamp ?? null;
    const authStampChanged = observedAuthStamp !== null && observedAuthStamp !== previousAuthStamp;
    if (
      !refresh &&
      !needsGenerationRefresh &&
      !authStampChanged &&
      previous?.usage.status === "ok" &&
      previous.observedAt !== null &&
      Date.now() - previous.observedAt < USAGE_CACHE_TTL_MS
    ) {
      return previous;
    }

    try {
      const limits = await bb.sdk.system.usageLimits({
        hostId,
        providerId,
        refresh: refresh || needsGenerationRefresh || authStampChanged,
      });
      const rawUsage = limits[providerId];
      if (!rawUsage) {
        throw new Error("Provider returned no usage information.");
      }
      const rawRecord = rawUsage as Record<string, unknown>;
      const result = getResourceOutputSchema.parse({
        accountKey: null,
        observedAt: rawUsage.status === "ok" ? Date.now() : previous?.observedAt ?? null,
        usage: {
          ...rawUsage,
          accountEmail: typeof rawRecord.accountEmail === "string" ? rawRecord.accountEmail : null,
          planLabel: typeof rawRecord.planLabel === "string" ? rawRecord.planLabel : null,
          plan: null,
          ...(rawUsage.status === "ok"
            ? {
                windows: rawUsage.windows.map((win, index) => ({
                  ...win,
                  id: `${index}:${win.label}`,
                  cost: win.cost ?? null,
                })),
              }
            : {}),
        },
      });
      const postFetchAuthStamp = observedAuthStamp !== null ? await readAuthStamp(hostId) : null;
      const stampMovedMidFetch =
        postFetchAuthStamp !== null && observedAuthStamp !== null && postFetchAuthStamp !== observedAuthStamp;
      if (!disposed && generationForHost(hostId) === expectedGeneration && !stampMovedMidFetch) {
        cache.set(resourceId, {
          observation: result,
          authStamp: observedAuthStamp ?? entry?.authStamp ?? null,
          lastFreshGeneration: rawUsage.status === "ok" ? expectedGeneration : entry?.lastFreshGeneration ?? 0,
        });
      }
      return result;
    } catch {
      return unavailable("Usage could not be collected from this machine.");
    }
  };

  const collectResource = async (resourceId: string, refresh: boolean): Promise<CachedObservation> => {
    const [hostId] = resourceIdTupleSchema.parse(JSON.parse(resourceId));
    const hostState = await lookupHost(hostId);
    const currentAuthStamp = hostState.kind === "connected" ? await readAuthStamp(hostId) : null;
    if (disposed) throw new Error("Usage source is disposed.");
    // Read generation after async host/stamp lookups so a concurrent clearCache() is never missed.
    const currentGeneration = generationForHost(hostId);
    const existing = inflight.get(resourceId);
    if (existing) {
      const stampChanged = currentAuthStamp !== null && currentAuthStamp !== existing.authStamp;
      if (existing.generation === currentGeneration && !stampChanged && (!refresh || existing.refresh)) {
        return existing.promise;
      }
      await existing.promise.catch(() => {});
      return collectResource(resourceId, refresh);
    }
    const promise = loadResource(resourceId, refresh, currentGeneration, currentAuthStamp, hostState).finally(() => {
      if (inflight.get(resourceId)?.promise === promise) inflight.delete(resourceId);
    });
    inflight.set(resourceId, { refresh, generation: currentGeneration, authStamp: currentAuthStamp, promise });
    return promise;
  };

  bb.rpc.register(
    providerUsageSourceContract,
    {
      async [LIST_RESOURCES_METHOD]() {
        const hosts = await bb.sdk.hosts.list();
        const hostResults = await Promise.allSettled(
          hosts.map(async host => {
            const providers = await bb.sdk.providers.list({ hostId: host.id, capability: "usage" });
            return providers
              .filter(p => p.pluginId === (bb.pluginId ?? PLUGIN_ID) && p.id === PROVIDER_ID)
              .map(p => {
                const id = JSON.stringify([host.id, p.id]);
                return {
                  id,
                  accountKey: cache.get(id)?.observation.accountKey ?? null,
                  providerId: p.id,
                  label: p.displayName,
                  scope: {
                    kind: "host" as const,
                    hostId: host.id,
                    hostName: host.name,
                  },
                };
              });
          }),
        );

        const resources: Array<{
          id: string;
          accountKey: string | null;
          providerId: string;
          label: string;
          scope: { kind: "host"; hostId: string; hostName: string };
        }> = [];
        const failedHostIds = new Set<string>();
        hostResults.forEach((result, index) => {
          if (result.status === "fulfilled") {
            resources.push(...result.value);
          } else {
            failedHostIds.add(hosts[index].id);
          }
        });

        const validIds = new Set(resources.map(r => r.id));
        for (const cachedId of cache.keys()) {
          if (validIds.has(cachedId)) continue;
          try {
            const [cachedHostId] = resourceIdTupleSchema.parse(JSON.parse(cachedId));
            if (failedHostIds.has(cachedHostId)) continue;
          } catch {
            // Fall through and evict malformed cache keys.
          }
          evictResource(cachedId);
        }
        return { resources };
      },
      [GET_RESOURCE_METHOD]: ({ resourceId, refresh }) => collectResource(resourceId, refresh),
    },
    {
      experimental_discoverable: true,
      experimental_description: "Host-local usage owned by the antigravity-plus provider plugin. Inventory reads metadata only. Independent of display plugins.",
    },
  );

  bb.onDispose?.(() => {
    disposed = true;
    cache.clear();
    inflight.clear();
    hostGenerations.clear();
  });

  return {
    cachedResourceCount: () => cache.size,
    clearCache(hostId?: string) {
      if (disposed) return;
      if (!hostId) {
        globalGeneration += 1;
        cache.clear();
        return;
      }
      hostGenerations.set(hostId, (hostGenerations.get(hostId) ?? 0) + 1);
      for (const cachedId of [...cache.keys()]) {
        try {
          const [cachedHostId] = resourceIdTupleSchema.parse(JSON.parse(cachedId));
          if (cachedHostId === hostId) evictResource(cachedId);
        } catch {
          // Ignore malformed keys here.
        }
      }
    },
  };
}

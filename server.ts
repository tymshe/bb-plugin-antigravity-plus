import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BoundedMap } from "./runtime-primitives.ts";
import {
  BB_ANTIGRAVITY_CREATE_PROJECT_ENV,
  BB_ANTIGRAVITY_PROJECT_DIR_ENV,
  BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED_ENV,
} from "./agy-projects.ts";
import { registerAntigravityAuthReload, type ProviderEnvContext, type ProviderEnvEntry } from "./auth-reload.ts";
import {
  builtinProviderRpcContract,
  registerBuiltinProviderCoexistence,
} from "./builtin-provider.ts";
import { ANTIGRAVITY_ACP_DIALECT_ID } from "./dialect.ts";
import { emptySwarmBoardSnapshot, hostContract, swarmRpcContract } from "./swarm-contract.ts";
import { registerAntigravityUsageSource } from "./usage.ts";

export { builtinProviderRpcContract, swarmRpcContract };

const PROVIDER_ID = "antigravity-plus";
const MAX_THREAD_IDENTITY_CACHE = 256;
const MAX_PROJECT_DIR_CACHE = 256;
const AUTH_STAMP_RPC_TIMEOUT_MS = 1_500;

const launchSpec = {
  displayName: "Antigravity Provider +",
  command: "agy",
  args: ["acp", "--disable-telemetry"],
  env: {},
};

interface CachedThreadTarget {
  providerThreadId: string;
  hostId: string;
}

function formatProjectDirEntry(path: string | null): ProviderEnvEntry[] {
  return path === null ? [] : [{
    name: BB_ANTIGRAVITY_PROJECT_DIR_ENV,
    value: path,
    reason: "Apply the permission rules of the Antigravity project with the folder of this BB project",
    recordValue: true,
  }];
}

async function projectDirEnv(
  bb: BbPluginApi,
  { projectId, hostId }: ProviderEnvContext,
  cache: BoundedMap<string, string | null>,
): Promise<ProviderEnvEntry[]> {
  if (projectId === null) return [];
  const cacheKey = `${projectId}\0${hostId}`;
  try {
    const { sources } = await bb.sdk.projects.get({ projectId });
    const onHost = sources.filter(source => source.hostId === hostId);
    const path = (onHost.find(source => source.isDefault) ?? onHost[0])?.path ?? null;
    cache.set(cacheKey, path);
    return formatProjectDirEntry(path);
  } catch (error) {
    if (cache.has(cacheKey)) {
      const cached = cache.get(cacheKey) ?? null;
      cache.touch(cacheKey);
      bb.log?.debug?.(
        `projects.get failed for ${projectId} on ${hostId}; reusing last known folder: ${error instanceof Error ? error.message : String(error)}`,
      );
      return formatProjectDirEntry(cached);
    }
    return [{
      name: BB_ANTIGRAVITY_PROJECT_LOOKUP_FAILED_ENV,
      value: "1",
      reason: "Refuse to open the thread without the permission rules of its Antigravity project",
      recordValue: true,
    }];
  }
}

export default async function antigravity(bb: BbPluginApi) {
  const projectDirCache = new BoundedMap<string, string | null>(MAX_PROJECT_DIR_CACHE);
  const hostClient = bb.hosts?.experimental_client
    ? bb.hosts.experimental_client({ contract: hostContract })
    : null;
  const usageSource = registerAntigravityUsageSource(bb, {
    readHostAuthStamp: hostClient
      ? async hostId => {
          try {
            const response = await hostClient.call(
              "readAuthStateStamp",
              {},
              { hostId, signal: AbortSignal.timeout(AUTH_STAMP_RPC_TIMEOUT_MS) },
            );
            return response.stamp;
          } catch {
            return null;
          }
        }
      : undefined,
  });
  registerAntigravityAuthReload(bb, {
    providerId: PROVIDER_ID,
    onReload: usageSource.clearCache,
    contributeEnv: async context => {
      const entries = await projectDirEnv(bb, context, projectDirCache);
      if (!entries.some(entry => entry.name === BB_ANTIGRAVITY_PROJECT_DIR_ENV)) return entries;
      if ((await pluginSettings.get()).createProjects !== true) return entries;
      return [...entries, {
        name: BB_ANTIGRAVITY_CREATE_PROJECT_ENV,
        value: "1",
        reason: "Create the Antigravity project of this BB project's folder when there is none",
        recordValue: true,
      }];
    },
  });
  registerBuiltinProviderCoexistence(bb);
  bb.onDispose?.(() => {
    projectDirCache.clear();
  });

  if (hostClient && bb.rpc?.register) {
    const threadIdentityCache = new BoundedMap<string, CachedThreadTarget>(MAX_THREAD_IDENTITY_CACHE);
    let threadEventsRevision = 0;

    function invalidateThreadTarget(threadId: string): void {
      threadEventsRevision += 1;
      threadIdentityCache.delete(threadId);
    }

    function isNotFoundLookupError(error: unknown): boolean {
      if (!error || typeof error !== "object") return false;
      const candidate = error as { status?: unknown; code?: unknown };
      if (candidate.status === 404) return true;
      return typeof candidate.code === "string" &&
        (candidate.code === "not_found" || candidate.code.endsWith("_not_found"));
    }

    async function resolveThreadTarget(
      threadId: string,
      signal: AbortSignal,
    ): Promise<CachedThreadTarget | null> {
      const cached = threadIdentityCache.get(threadId);
      if (cached) {
        threadIdentityCache.touch(threadId);
        return cached;
      }

      const revision = threadEventsRevision;
      let detail: any;
      try {
        detail = await bb.sdk.threads.get({ threadId, include: "environment", signal });
      } catch (error) {
        if (isNotFoundLookupError(error)) return null;
        throw error;
      }

      const thread = detail?.thread ?? detail;
      if (!thread || thread.providerId !== PROVIDER_ID) {
        return null;
      }

      let hostId: string | null =
        typeof detail?.environment?.hostId === "string" && detail.environment.hostId.length > 0
          ? detail.environment.hostId
          : null;

      if (!hostId && typeof thread.environmentId === "string" && thread.environmentId.length > 0) {
        try {
          const envDetail: any = await bb.sdk.environments.get({
            environmentId: thread.environmentId,
            signal,
          });
          const envObj = envDetail?.environment ?? envDetail;
          if (typeof envObj?.hostId === "string" && envObj.hostId.length > 0) {
            hostId = envObj.hostId;
          }
        } catch (error) {
          if (isNotFoundLookupError(error)) return null;
          throw error;
        }
      }

      if (!hostId) return null;

      let providerThreadId: string | null = null;
      try {
        const identityEvents = await bb.sdk.threads.events.list({
          threadId,
          types: ["thread/identity"],
          order: "desc",
          limit: "1",
          signal,
        });
        const first = identityEvents[0] as { data?: { providerThreadId?: unknown } } | undefined;
        if (typeof first?.data?.providerThreadId === "string" && first.data.providerThreadId.length > 0) {
          providerThreadId = first.data.providerThreadId;
        }
      } catch (error) {
        if (isNotFoundLookupError(error)) return null;
        throw error;
      }

      if (!providerThreadId) return null;
      const target = { providerThreadId, hostId };
      if (revision === threadEventsRevision) threadIdentityCache.set(threadId, target);
      return target;
    }

    bb.rpc.register(swarmRpcContract, {
      async getSwarmBoard({ threadId }, context) {
        const target = await resolveThreadTarget(threadId, context.experimental_signal);
        if (!target) return emptySwarmBoardSnapshot(null);
        try {
          return await hostClient.call(
            "readSwarmBoard",
            { providerThreadId: target.providerThreadId },
            { hostId: target.hostId, signal: context.experimental_signal },
          );
        } catch (error) {
          bb.log?.debug?.(
            `readSwarmBoard failed for ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
          );
          throw error;
        }
      },
      async getSwarmScreenshot({ threadId, screenshotId }, context) {
        let target: CachedThreadTarget | null;
        try {
          target = await resolveThreadTarget(threadId, context.experimental_signal);
        } catch (error) {
          bb.log?.debug?.(
            `resolveThreadTarget failed for ${threadId} (${screenshotId}): ${error instanceof Error ? error.message : String(error)}`,
          );
          return { found: false, dataUrl: null, error: "Failed to load screenshot" };
        }
        if (!target) {
          return { found: false, dataUrl: null, error: "Swarm thread not found" };
        }
        try {
          return await hostClient.call(
            "readSwarmScreenshot",
            { providerThreadId: target.providerThreadId, screenshotId },
            { hostId: target.hostId, signal: context.experimental_signal },
          );
        } catch (error) {
          bb.log?.debug?.(
            `readSwarmScreenshot failed for ${threadId} (${screenshotId}): ${error instanceof Error ? error.message : String(error)}`,
          );
          return { found: false, dataUrl: null, error: "Failed to load screenshot" };
        }
      },
    });

    bb.events?.on?.("experimental_thread.events", ({ thread }) => {
      if (thread.providerId === PROVIDER_ID) {
        // The SDK event carries a sequence counter, not the individual event types.
        invalidateThreadTarget(thread.id);
        bb.rpc.experimental_invalidate([`swarm:${thread.id}`]);
      }
    });
    bb.events?.on?.("thread.deleted", ({ thread }) => {
      invalidateThreadTarget(thread.id);
    });
    bb.onDispose?.(() => {
      threadEventsRevision += 1;
      threadIdentityCache.clear();
    });
  }

  const pluginSettings = bb.settings.define({
    autoOpenSwarmBoard: {
      type: "boolean",
      label: "Auto-open the Swarm tab when a swarm starts",
      description: "Open the Swarm side-panel tab once when /swarm starts on a thread. Does not reopen if you close it or revisit older threads.",
      default: true,
    },
    commandDescriptionsEnabled: {
      type: "boolean",
      label: "Show plain-English command summaries",
      description: "Use Antigravity's short description as each command card's title and show the raw shell command underneath.",
      default: true,
    },
    subagentsDisabled: {
      type: "boolean",
      label: "Use BB child threads instead of CLI subagents",
      description: "Disable Antigravity's built-in subagent tools so agents delegate through visible BB child threads instead. Does not affect /swarm.",
      default: false,
    },
    acceptEditsApproval: {
      type: "select",
      label: "Accept edits approval policy",
      description: "Choose how Antigravity tool and command prompts are handled on new turns in Accept edits mode. Full access always approves all requests.",
      options: ["ask", "auto-in-sandbox", "auto-all"],
      experimental_optionLabels: {
        ask: "Ask for each request",
        "auto-in-sandbox": "Auto-approve in sandbox, ask on escape",
        "auto-all": "Auto-approve all requests",
      },
      default: "ask",
    },
    sandbox: {
      type: "boolean",
      label: "Force CLI terminal sandbox on new threads",
      description: "Pass --sandbox to agy on new threads instead of inheriting your CLI default. Requires a supported OS; Full access can still approve commands outside the sandbox.",
      default: false,
    },
    createProjects: {
      type: "boolean",
      label: "Create Antigravity projects for BB projects",
      description: "Give each BB project folder its own Antigravity project on its next thread start or resume, with a copy of your default project's rules. When off, folders without a project share the default project's rules.",
      default: false,
    },
  });
  bb.providers.register({
    id: PROVIDER_ID,
    displayName: "Antigravity Provider +",
    icon: "./assets/provider.svg",
    family: "antigravity",
    strings: {
      signInHint: "Run `agy acp --login` on this machine, then retry.",
      expiredHint: "Run `agy acp --login` on this machine to refresh your sign-in.",
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      planModeCopy: "Antigravity will research and plan before editing files.",
    },
    experimental_bridgeOptions: {
      acpLaunchSpec: launchSpec,
      acpDialect: ANTIGRAVITY_ACP_DIALECT_ID,
    },
    deriveProviderOptions({ settings }) {
      const approval = settings.acceptEditsApproval;
      const autoApprove = approval === "auto-in-sandbox" || approval === "auto-all";
      const promptOnSandboxEscape = approval !== "auto-all";
      return {
        autoApprove,
        promptOnSandboxEscape,
        providerSubagentsEnabled: settings.subagentsDisabled !== true,
        commandDescriptionsEnabled: settings.commandDescriptionsEnabled !== false,
        acpDialect: ANTIGRAVITY_ACP_DIALECT_ID,
        acpLaunchSpec: {
          ...launchSpec,
          args: [
            ...launchSpec.args,
            "--process-per-session",
            ...(settings.sandbox === true ? ["--sandbox"] : []),
          ],
        },
      };
    },
    experimental_nativeSkillRoots: {
      user: [
        ".gemini/antigravity-cli/skills",
        ".gemini/skills",
        ".gemini/config/skills",
        ".agents/skills",
      ],
      project: [
        { path: ".agents/skills", ancestors: true },
        { path: ".agent/skills", ancestors: true },
      ],
    },
    // Installed agy plugins: host-only paths and per-plugin enablement, answered by host.ts.
    experimental_resolvesNativeRoots: true,
    experimental_visibility: "always",
    maintenance: { health: true, usage: true, installation: true },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "tip",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    composerActions: ["plan"],
    completedTurnDisplay: "flat",
    models: { fallback: [], scope: "host" },
    env: {
      passthrough: [
        "BB_ANTIGRAVITY_GEMINI_DIR",
        "BB_ANTIGRAVITY_APP_DATA_DIR",
        "BB_AGY_ACP_PROXY",
        "AGY_CLI_AUTO_COMPACT_OVERRIDE",
      ],
    },
  });
}

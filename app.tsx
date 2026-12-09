import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  definePluginApp,
  experimental_ImageLightbox,
  experimental_useAppPanel,
  experimental_useProviders,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  experimental_useTabVisible,
  useRpc,
  useSettings,
  type ExperimentalPanelController,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  BUILTIN_ANTIGRAVITY_PROVIDER_ID,
  builtinProviderNoticeMode,
  builtinProviderRpcContract,
  shouldShowBuiltinProviderNotice,
} from "./builtin-provider.ts";
import {
  swarmRpcContract,
  swarmMentionPattern,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmMessage,
  type SwarmScreenshot,
  type SwarmScreenshotData,
} from "./swarm-contract.ts";
import {
  buildBoardTickets,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computeSwarmProgress,
  extractMessageDateKey,
  formatBoardTime,
  formatDateDividerLabel,
  formatMemberStatusLabel,
  isSwarmLive,
  resolveSwarmMemberState,
  swarmSnapshotSignature,
  type SwarmBoardTicket,
  type SwarmMemberState,
  type SwarmMessageTagKind,
  type SwarmTicketStatus,
} from "./swarm-view.ts";
import {
  ANTIGRAVITY_PROVIDER_ID,
  createThreadErrorRowStatusController,
} from "./thread-error-status.ts";

const ImageLightbox = experimental_ImageLightbox;

const errorRowStatusController = createThreadErrorRowStatusController(ANTIGRAVITY_PROVIDER_ID);

const LIVE_POLL_MS = 1500;
const IDLE_POLL_MS = 4000;
const BOARD_RPC_TIMEOUT_MS = 15_000;
const BRIEF_COLLAPSED_MAX_PX = 116;
const MAX_SCREENSHOT_CACHE_ENTRIES = 48;
const MAX_CONCURRENT_SCREENSHOT_LOADS = 4;
const MAX_TRACKED_THREAD_SET = 256;
const RECENT_SWARM_AUTO_OPEN_WINDOW_MS = 2 * 60 * 1000;
const SWARM_TAB_TARGET = {
  tab: { id: "swarm", context: { kind: "thread" as const }, availability: "fixed" as const },
};

const autoOpenedSwarms = new Set<string>();
const manuallyOpenedSwarmThreads = new Set<string>();
const pendingSwarmOpenThreads = new Set<string>();
const knownOtherProviderThreads = new Set<string>();
const swarmVisibilityListeners = new Set<() => void>();

function addBoundedSetEntry(set: Set<string>, value: string, maxEntries = MAX_TRACKED_THREAD_SET): void {
  if (set.has(value)) return;
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function isAntigravityThreadEligible(threadId: string): boolean {
  return !knownOtherProviderThreads.has(threadId);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function notifySwarmVisibility(): void {
  for (const listener of swarmVisibilityListeners) listener();
}

function useSwarmVisibilityTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((value) => value + 1);
    swarmVisibilityListeners.add(listener);
    return () => {
      swarmVisibilityListeners.delete(listener);
    };
  }, []);
  return tick;
}

function openSwarmTabForThread(threadId: string, panel: ExperimentalPanelController): void {
  addBoundedSetEntry(manuallyOpenedSwarmThreads, threadId);
  try {
    const opened = panel.openTab(SWARM_TAB_TARGET);
    if (!opened) addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  } catch {
    addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  }
  notifySwarmVisibility();
}

function toggleSwarmTabForThread(threadId: string, panel: ExperimentalPanelController): void {
  addBoundedSetEntry(manuallyOpenedSwarmThreads, threadId);
  try {
    const toggled = panel.toggleTab(SWARM_TAB_TARGET);
    if (!toggled) addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  } catch {
    addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  }
  notifySwarmVisibility();
}

function SwarmGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="2" />
      <circle cx="3.5" cy="12" r="2" />
      <circle cx="12.5" cy="12" r="2" />
      <path d="M6.9 5.2 4.6 10.2M9.1 5.2l2.3 5M5.5 12h5" />
    </svg>
  );
}

function RefreshGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
      <path d="M13.5 3v2.8h-2.8" />
    </svg>
  );
}

function isRecentSwarm(createdAt: string | null): boolean {
  if (!createdAt) return false;
  const parsed = Date.parse(createdAt);
  if (!Number.isFinite(parsed)) return false;
  return Date.now() - parsed <= RECENT_SWARM_AUTO_OPEN_WINDOW_MS;
}

function useSwarmTabVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  const visibilityTick = useSwarmVisibilityTick();
  const { values } = useSettings();
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const hasData = query.data !== undefined;
  const exists = Boolean(query.data?.exists);
  const swarmId = query.data?.swarmId ?? query.data?.providerThreadId ?? null;
  const createdAt = query.data?.createdAt ?? null;
  const autoOpenEnabled = values?.autoOpenSwarmBoard !== false;
  const manuallyOpened = manuallyOpenedSwarmThreads.has(threadId);

  const prevStateRef = useRef<{ threadId: string; exists: boolean } | null>(null);

  useEffect(() => {
    if (pendingSwarmOpenThreads.has(threadId)) {
      try {
        const opened = panel.openTab(SWARM_TAB_TARGET);
        if (opened) pendingSwarmOpenThreads.delete(threadId);
      } catch {
        // Ignore surfaces without a side panel.
      }
    }

    if (!hasData) return;

    const prev = prevStateRef.current;
    const transitionedToLive = prev !== null && prev.threadId === threadId && !prev.exists && exists;
    prevStateRef.current = { threadId, exists };

    if (!exists || !autoOpenEnabled) return;
    const key = `${threadId}:${swarmId ?? "default"}`;
    if (autoOpenedSwarms.has(key)) return;

    if (!transitionedToLive && !isRecentSwarm(createdAt)) {
      return;
    }

    try {
      const opened = panel.openTab(SWARM_TAB_TARGET);
      if (opened) {
        addBoundedSetEntry(autoOpenedSwarms, key);
      }
    } catch {
      // Ignore surfaces without a side panel.
    }
  }, [autoOpenEnabled, createdAt, exists, hasData, panel, swarmId, threadId, visibilityTick]);

  return exists || manuallyOpened;
}

function memberStateDotClass(state: SwarmMemberState): string {
  switch (state) {
    case "working":
      return "bg-emerald-500 animate-pulse";
    case "thinking":
      return "bg-amber-400 animate-pulse";
    case "waiting":
      return "bg-amber-500/85";
    case "error":
      return "bg-destructive";
    case "stopped":
      return "bg-muted-foreground/40";
  }
}

function messageTagTone(kind: SwarmMessageTagKind): string {
  switch (kind) {
    case "brief":
      return "bg-accent text-accent-foreground border-border";
    case "done":
      return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
    case "stall":
      return "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30";
    case "blocked":
      return "bg-destructive/15 text-destructive border-destructive/30";
  }
}

function workstreamStateTone(state: string): string {
  const lower = state.toLowerCase();
  if (lower === "done" || lower === "completed") {
    return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
  }
  if (lower === "blocked" || lower === "error" || lower === "failed") {
    return "bg-destructive/15 text-destructive border-destructive/30";
  }
  return "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30";
}

function BoardMessageMeta({
  msg,
  selectedAgent,
  onSelectAgent,
  targetAgent = null,
  rightExtra = null,
}: {
  msg: SwarmMessage;
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  targetAgent?: string | null;
  rightExtra?: React.ReactNode;
}) {
  const tag = classifyMessageTag(msg);
  const shortTime = formatBoardTime(msg.time);

  return (
    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-[10px] text-muted-foreground">#{msg.seq}</span>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onSelectAgent(selectedAgent === msg.agent ? null : msg.agent);
          }}
          className="font-medium text-foreground hover:underline"
        >
          @{msg.agent}
        </button>
        {targetAgent && (
          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <span aria-hidden="true">-&gt;</span>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                onSelectAgent(selectedAgent === targetAgent ? null : targetAgent);
              }}
              className="font-medium text-foreground hover:underline"
            >
              @{targetAgent}
            </button>
          </span>
        )}
        {tag && (
          <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${messageTagTone(tag)}`}>
            {tag}
          </span>
        )}
        {msg.channel && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            #{msg.channel}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {shortTime && <span className="font-mono text-[10px] text-muted-foreground">{shortTime}</span>}
        {rightExtra}
      </div>
    </div>
  );
}

function SwarmBoardTicketCard({
  ticket,
  status,
  membersByName,
  selectedAgent,
  onSelectAgent,
}: {
  ticket: SwarmBoardTicket;
  status: SwarmTicketStatus;
  membersByName: ReadonlyMap<string, SwarmMember>;
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const briefRef = useRef<HTMLDivElement | null>(null);
  const taskText = ticket.task?.text ?? "";

  useLayoutEffect(() => {
    const el = briefRef.current;
    if (!el || !ticket.task) return;
    const measure = () => {
      setOverflows(el.scrollHeight > BRIEF_COLLAPSED_MAX_PX + 8);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [taskText, ticket.task]);

  if (!ticket.task) {
    const standalone = ticket.replies[0];
    if (!standalone) return null;
    return (
      <article className="rounded-md border border-border bg-card p-2.5 text-xs">
        <BoardMessageMeta
          msg={standalone}
          selectedAgent={selectedAgent}
          onSelectAgent={onSelectAgent}
        />
        <div className="prose-sm max-w-none break-words text-xs leading-relaxed text-foreground">
          <Markdown content={standalone.text} />
        </div>
      </article>
    );
  }

  const targetMember = ticket.targetAgent ? membersByName.get(ticket.targetAgent) : undefined;
  const targetState = targetMember ? resolveSwarmMemberState(targetMember) : null;
  const isClamped = overflows && !expanded;
  const cardBorder =
    targetState === "error"
      ? "border-destructive/45 bg-destructive/[0.03]"
      : status === "active" && (targetState === "working" || targetState === "thinking")
        ? "border-emerald-500/35 bg-card"
        : "border-border bg-card";

  return (
    <article className={`rounded-md border p-2.5 text-xs ${cardBorder}`}>
      <div className="rounded border border-border/75 bg-muted/30 px-2.5 py-2">
        <BoardMessageMeta
          msg={ticket.task}
          selectedAgent={selectedAgent}
          onSelectAgent={onSelectAgent}
          targetAgent={ticket.targetAgent}
          rightExtra={
            overflows ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
                className="rounded px-1 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {expanded ? "Collapse" : "Expand"}
              </button>
            ) : null
          }
        />
        <div
          ref={briefRef}
          onClick={overflows ? () => setExpanded((value) => !value) : undefined}
          style={isClamped ? { maxHeight: `${BRIEF_COLLAPSED_MAX_PX}px` } : undefined}
          className={`prose-sm max-w-none break-words text-xs leading-relaxed text-foreground/90 ${
            isClamped ? "relative overflow-hidden" : ""
          } ${overflows ? "cursor-pointer" : ""}`}
          title={overflows ? (expanded ? "Click to collapse brief" : "Click to expand brief") : undefined}
        >
          <Markdown content={ticket.task.text} />
          {isClamped && (
            <div
              className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-card via-card/70 to-transparent"
              aria-hidden="true"
            />
          )}
        </div>
      </div>

      {ticket.replies.length > 0 && (
        <div className="mt-2.5 space-y-2.5">
          {ticket.replies.map((reply, idx) => (
            <div
              key={`${reply.seq}-${reply.agent}-${idx}`}
              className={idx > 0 ? "border-t border-border/50 pt-2.5" : undefined}
            >
              <BoardMessageMeta
                msg={reply}
                selectedAgent={selectedAgent}
                onSelectAgent={onSelectAgent}
              />
              <div className="prose-sm max-w-none break-words text-xs leading-relaxed text-foreground">
                <Markdown content={reply.text} />
              </div>
            </div>
          ))}
        </div>
      )}

      {status === "active" && ticket.targetAgent && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                targetState ? memberStateDotClass(targetState) : "bg-amber-500/80"
              }`}
            />
            <span className="truncate">
              {targetMember?.lastError && !targetMember.killed
                ? `@${ticket.targetAgent} error (${targetMember.lastError})`
                : targetMember?.activity
                  ? `@${ticket.targetAgent} · ${targetMember.activity}`
                  : targetState === "working" || targetState === "thinking"
                    ? `@${ticket.targetAgent} is working...`
                    : `Waiting for @${ticket.targetAgent}...`}
            </span>
          </div>
          {typeof targetMember?.steps === "number" && targetMember.steps > 0 && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              {targetMember.steps} steps
            </span>
          )}
        </div>
      )}
    </article>
  );
}

function SwarmScreenshotCard({
  shot,
  loaded,
  loading,
  onOpenLightbox,
}: {
  shot: SwarmScreenshot;
  loaded: SwarmScreenshotData | undefined;
  loading: boolean;
  onOpenLightbox: () => void;
}) {
  const shortTime = formatBoardTime(shot.time);

  return (
    <article className="overflow-hidden rounded-md border border-border bg-card p-2.5 text-xs">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono text-[10px] text-muted-foreground">#{shot.seq}</span>
          <span className="font-medium text-foreground">@{shot.agent}</span>
          {shot.caption && <span className="truncate text-muted-foreground">· {shot.caption}</span>}
        </div>
        {shortTime && <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{shortTime}</span>}
      </div>
      {loading || !loaded ? (
        <div className="flex h-28 items-center justify-center rounded border border-border bg-muted/30 text-[11px] text-muted-foreground">
          Loading screenshot...
        </div>
      ) : loaded.found && loaded.dataUrl ? (
        <button
          type="button"
          onClick={onOpenLightbox}
          className="block w-full overflow-hidden rounded border border-border bg-muted/20 transition-opacity hover:opacity-90"
          title="Click to inspect full size"
        >
          <img
            src={loaded.dataUrl}
            alt={shot.caption ?? `${shot.fileName} by ${shot.agent}`}
            className="max-h-72 w-full object-contain"
          />
        </button>
      ) : (
        <div className="rounded border border-dashed border-border p-2 text-[11px] text-muted-foreground">
          {loaded?.error ?? "Screenshot unavailable"}
        </div>
      )}
    </article>
  );
}

function SwarmBoardTab({ threadId }: ExperimentalThreadTabProps) {
  const isVisible = experimental_useTabVisible();
  const rpc = useRpc<typeof swarmRpcContract>();
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [ticketFilter, setTicketFilter] = useState<"all" | "active" | "done">("all");
  const [activeView, setActiveView] = useState<"board" | "timeline">("board");
  const [newestFirst, setNewestFirst] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const [data, setData] = useState<SwarmBoardSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isFetching, setIsFetching] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const [screenshotVersion, setScreenshotVersion] = useState(0);
  const [manualRefreshEpoch, setManualRefreshEpoch] = useState(0);
  const screenshotCacheRef = useRef(new Map<string, SwarmScreenshotData>());
  const screenshotInFlightRef = useRef(new Set<string>());
  const screenshotQueueRef = useRef<Array<{ tid: string; screenshotId: string }>>([]);
  const screenshotQueuedKeysRef = useRef(new Set<string>());

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sigRef = useRef("null");
  const isLiveRef = useRef(true);
  const inFlightThreadRef = useRef<string | null>(null);
  const reqSeqRef = useRef(0);
  const threadRef = useRef(threadId);
  threadRef.current = threadId;

  const fetchBoard = useCallback(
    async (opts?: { manual?: boolean }) => {
      const tid = threadRef.current;
      if (!tid || inFlightThreadRef.current === tid) return;
      inFlightThreadRef.current = tid;
      const seq = ++reqSeqRef.current;
      if (opts?.manual) {
        setIsFetching(true);
        // Clear cached failed screenshot lookups on manual refresh so newly flushed files retry.
        const prefix = `${tid}:`;
        let clearedFailed = false;
        for (const [key, entry] of screenshotCacheRef.current) {
          if (key.startsWith(prefix) && !entry.found) {
            screenshotCacheRef.current.delete(key);
            clearedFailed = true;
          }
        }
        if (clearedFailed) {
          setScreenshotVersion((value) => value + 1);
          setManualRefreshEpoch((value) => value + 1);
        }
      }
      try {
        const snap = await withTimeout(
          rpc.call("getSwarmBoard", { threadId: tid }),
          BOARD_RPC_TIMEOUT_MS,
          "Swarm board request timed out",
        );
        if (threadRef.current !== tid || reqSeqRef.current !== seq) return;
        isLiveRef.current = isSwarmLive(snap);
        const nextSig = swarmSnapshotSignature(snap);
        if (nextSig !== sigRef.current || opts?.manual) {
          sigRef.current = nextSig;
          setData(snap);
        }
        setError(null);
      } catch (err) {
        if (threadRef.current !== tid || reqSeqRef.current !== seq) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (inFlightThreadRef.current === tid && reqSeqRef.current === seq) {
          inFlightThreadRef.current = null;
        }
        if (threadRef.current === tid && reqSeqRef.current === seq) {
          setIsLoading(false);
          if (opts?.manual) setIsFetching(false);
        }
      }
    },
    [rpc],
  );

  const pumpScreenshotQueue = useCallback(() => {
    while (
      screenshotInFlightRef.current.size < MAX_CONCURRENT_SCREENSHOT_LOADS &&
      screenshotQueueRef.current.length > 0
    ) {
      const next = screenshotQueueRef.current.shift()!;
      const cacheKey = `${next.tid}:${next.screenshotId}`;
      screenshotQueuedKeysRef.current.delete(cacheKey);
      if (
        screenshotCacheRef.current.has(cacheKey) ||
        screenshotInFlightRef.current.has(cacheKey) ||
        threadRef.current !== next.tid
      ) {
        continue;
      }
      screenshotInFlightRef.current.add(cacheKey);
      if (mountedRef.current) setScreenshotVersion((value) => value + 1);
      void withTimeout(
        rpc.call("getSwarmScreenshot", { threadId: next.tid, screenshotId: next.screenshotId }),
        BOARD_RPC_TIMEOUT_MS,
        "Screenshot request timed out",
      )
        .then((result) => {
          if (screenshotCacheRef.current.size >= MAX_SCREENSHOT_CACHE_ENTRIES) {
            const oldestKey = screenshotCacheRef.current.keys().next().value;
            if (oldestKey !== undefined) screenshotCacheRef.current.delete(oldestKey);
          }
          screenshotCacheRef.current.set(cacheKey, result);
        })
        .catch((err: unknown) => {
          screenshotCacheRef.current.set(cacheKey, {
            found: false,
            dataUrl: null,
            error: err instanceof Error ? err.message : "Failed to load screenshot",
          });
        })
        .finally(() => {
          screenshotInFlightRef.current.delete(cacheKey);
          if (mountedRef.current) setScreenshotVersion((value) => value + 1);
          pumpScreenshotQueue();
        });
    }
  }, [rpc]);

  const loadScreenshot = useCallback(
    (tid: string, screenshotId: string, priority = false) => {
      const cacheKey = `${tid}:${screenshotId}`;
      if (
        screenshotCacheRef.current.has(cacheKey) ||
        screenshotInFlightRef.current.has(cacheKey) ||
        screenshotQueuedKeysRef.current.has(cacheKey)
      ) {
        return;
      }
      screenshotQueuedKeysRef.current.add(cacheKey);
      if (priority) {
        screenshotQueueRef.current.unshift({ tid, screenshotId });
      } else {
        screenshotQueueRef.current.push({ tid, screenshotId });
      }
      pumpScreenshotQueue();
    },
    [pumpScreenshotQueue],
  );

  useEffect(() => {
    reqSeqRef.current += 1;
    screenshotQueueRef.current = [];
    screenshotQueuedKeysRef.current.clear();
    setSelectedAgent(null);
    setTicketFilter("all");
    setActiveView("board");
    setLightboxIndex(null);
    setData(null);
    setIsLoading(true);
    setIsFetching(false);
    setError(null);
    sigRef.current = "null";
    inFlightThreadRef.current = null;
  }, [threadId]);

  // Adaptive non-overlapping poll loop (1.5s while active, 4s while idle), paused when hidden.
  useEffect(() => {
    if (!isVisible) return;
    let disposed = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (disposed) return;
      const delay = isLiveRef.current ? LIVE_POLL_MS : IDLE_POLL_MS;
      timerId = window.setTimeout(async () => {
        if (disposed) return;
        if (typeof document === "undefined" || !document.hidden) {
          await fetchBoard();
        }
        scheduleNext();
      }, delay);
    };

    void fetchBoard().then(() => scheduleNext());

    const onResume = () => {
      if (disposed) return;
      if (typeof document === "undefined" || !document.hidden) {
        void fetchBoard();
      }
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);

    return () => {
      disposed = true;
      if (timerId !== null) window.clearTimeout(timerId);
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [fetchBoard, isVisible, threadId]);

  const screenshots = data?.screenshots ?? [];

  useEffect(() => {
    if (screenshots.length === 0) {
      if (activeView === "timeline") setActiveView("board");
      if (lightboxIndex !== null) setLightboxIndex(null);
      return;
    }
    if (lightboxIndex !== null && lightboxIndex >= screenshots.length) {
      setLightboxIndex(screenshots.length - 1);
    }
  }, [activeView, lightboxIndex, screenshots.length]);

  useEffect(() => {
    if (!isVisible || activeView !== "timeline" || screenshots.length === 0) return;
    for (const shot of screenshots) {
      loadScreenshot(threadId, shot.id);
    }
  }, [activeView, isVisible, loadScreenshot, manualRefreshEpoch, screenshots, threadId]);

  useEffect(() => {
    if (lightboxIndex === null) return;
    const shot = screenshots[lightboxIndex];
    if (shot) loadScreenshot(threadId, shot.id, true);
  }, [lightboxIndex, loadScreenshot, screenshots, threadId]);

  const membersByName = useMemo(
    () => new Map((data?.members ?? []).map((member) => [member.name, member])),
    [data?.members],
  );

  const memberCounts = useMemo(() => {
    let working = 0;
    let active = 0;
    for (const member of data?.members ?? []) {
      const state = resolveSwarmMemberState(member);
      if (state !== "stopped") active += 1;
      if (state === "working" || state === "thinking") working += 1;
    }
    return { working, active, total: data?.members.length ?? 0 };
  }, [data?.members]);

  const erroredMembers = useMemo(
    () => (data?.members ?? []).filter((member) => !member.killed && Boolean(member.lastError)),
    [data?.members],
  );

  const allTickets = useMemo(
    () => buildBoardTickets(data?.messages ?? [], data?.members ?? []),
    [data?.messages, data?.members],
  );

  const progress = useMemo(
    () => computeSwarmProgress(allTickets, membersByName),
    [allTickets, membersByName],
  );

  const agentFilteredTickets = useMemo(() => {
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = selectedAgent
      ? allTickets.filter((ticket) => {
          if (ticket.targetAgent === selectedAgent) return true;
          if (
            ticket.task &&
            (ticket.task.agent === selectedAgent || (mention !== null && mention.test(ticket.task.text)))
          ) {
            return true;
          }
          return ticket.replies.some(
            (reply) => reply.agent === selectedAgent || (mention !== null && mention.test(reply.text)),
          );
        })
      : allTickets;
    return filtered.map((ticket) => ({
      ticket,
      status: classifyBoardTicketStatus(ticket, membersByName),
    }));
  }, [allTickets, membersByName, selectedAgent]);

  const ticketCounts = useMemo(() => {
    let active = 0;
    let done = 0;
    for (const item of agentFilteredTickets) {
      if (item.status === "active") active += 1;
      else if (item.status === "done") done += 1;
    }
    return { all: agentFilteredTickets.length, active, done };
  }, [agentFilteredTickets]);

  const visibleTickets = useMemo(() => {
    const byStatus =
      ticketFilter === "all"
        ? agentFilteredTickets
        : agentFilteredTickets.filter((item) => item.status === ticketFilter);
    return newestFirst ? [...byStatus].reverse() : byStatus;
  }, [agentFilteredTickets, ticketFilter, newestFirst]);

  if (isLoading && !data) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        Loading swarm board...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <SwarmGlyph className="h-5 w-5 opacity-60" />
        <p className="font-medium text-foreground">Failed to load swarm board</p>
        <p className="max-w-xs text-destructive">{error.message}</p>
        <button
          type="button"
          onClick={() => void fetchBoard({ manual: true })}
          className="rounded border border-border bg-card px-2.5 py-1 text-[11px] text-foreground hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data || !data.exists) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <SwarmGlyph className="h-5 w-5 opacity-60" />
        <p className="font-medium text-foreground">No active swarm on this thread</p>
        <p className="max-w-xs">
          Start a swarm with <code className="rounded bg-muted px-1 py-0.5 text-[11px]">/swarm</code> to inspect its live roster, ticketized board, and screenshots here.
        </p>
      </div>
    );
  }

  const live = isSwarmLive(data);
  const lightboxShot = lightboxIndex !== null ? screenshots[lightboxIndex] ?? null : null;
  const lightboxLoaded =
    lightboxShot !== null ? screenshotCacheRef.current.get(`${threadId}:${lightboxShot.id}`) : undefined;
  void screenshotVersion;

  let lastDateKey: string | null = null;

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <SwarmGlyph className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <h2 className="truncate text-xs font-semibold text-foreground">
              {data.title ?? "Swarm Board"}
            </h2>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            <span>
              {memberCounts.working > 0
                ? `${memberCounts.working} working · ${memberCounts.active} active`
                : `${memberCounts.active} active`}
              {memberCounts.total > memberCounts.active ? ` / ${memberCounts.total} total` : ""}
            </span>
            <span>·</span>
            <span>
              {data.totalMessages} {data.totalMessages === 1 ? "post" : "posts"}
            </span>
            {screenshots.length > 0 && (
              <>
                <span>·</span>
                <span>
                  {screenshots.length} {screenshots.length === 1 ? "shot" : "shots"}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {screenshots.length > 0 && (
            <div className="inline-flex rounded border border-border bg-card p-0.5 text-[11px]">
              <button
                type="button"
                aria-pressed={activeView === "board"}
                onClick={() => setActiveView("board")}
                className={`rounded px-2 py-0.5 transition-colors ${
                  activeView === "board"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Board
              </button>
              <button
                type="button"
                aria-pressed={activeView === "timeline"}
                onClick={() => setActiveView("timeline")}
                className={`rounded px-2 py-0.5 transition-colors ${
                  activeView === "timeline"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Timeline ({screenshots.length})
              </button>
            </div>
          )}
          {activeView === "board" && (
            <button
              type="button"
              onClick={() => setNewestFirst((prev) => !prev)}
              className="rounded border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              title={newestFirst ? "Show oldest tickets first" : "Show newest tickets first"}
            >
              {newestFirst ? "Newest" : "Oldest"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchBoard({ manual: true })}
            disabled={isFetching}
            className="inline-flex items-center gap-1.5 rounded border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            title={live ? "Auto-updating while live (click to refresh now)" : "Refresh swarm board"}
          >
            {live && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />}
            <RefreshGlyph className={`h-3 w-3 ${isFetching ? "animate-spin" : ""}`} />
            <span>{live ? "Live" : "Refresh"}</span>
          </button>
        </div>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {/* Coordinator plan.json and optional view.json overview */}
        {(data.plan || data.headline || data.workstreams.length > 0) && (
          <section className="rounded-md border border-border bg-card p-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                {(data.plan?.goalTitle ?? data.headline) && (
                  <div className="text-xs font-semibold text-foreground">
                    {data.plan?.goalTitle ?? data.headline}
                  </div>
                )}
                {data.plan?.goalLine && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">{data.plan.goalLine}</p>
                )}
                {data.plan?.goalTitle && data.headline && data.headline !== data.plan.goalTitle && (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">{data.headline}</p>
                )}
              </div>
              {progress.total > 0 && (
                <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                  {progress.done}/{progress.total} done ({progress.percent}%)
                </span>
              )}
            </div>
            {progress.total > 0 && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    progress.done >= progress.total ? "bg-emerald-500" : "bg-amber-500"
                  }`}
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            )}
            {data.plan && data.plan.threads.length > 0 && (
              <div className="mt-2 space-y-1.5">
                {data.plan.threads.map((group) => (
                  <div key={group.id} className="rounded border border-border/70 bg-background/60 px-2 py-1.5">
                    <div className="text-[11px] font-medium text-foreground">{group.title}</div>
                    {group.goal && (
                      <div className="text-[11px] text-muted-foreground">{group.goal}</div>
                    )}
                    {group.tasks.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {group.tasks.map((taskAgent) => (
                          <span
                            key={taskAgent}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                            title={data.plan?.tasks[taskAgent]}
                          >
                            @{taskAgent}
                            {data.plan?.tasks[taskAgent] ? ` · ${data.plan.tasks[taskAgent]}` : ""}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {data.workstreams.length > 0 && (
              <div className="mt-2 space-y-1.5">
                {data.workstreams.map((ws) => (
                  <div key={ws.id} className="rounded border border-border/70 bg-background/60 px-2 py-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-[11px] font-medium text-foreground">{ws.title}</span>
                      <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${workstreamStateTone(ws.state)}`}>
                        {ws.state}
                      </span>
                    </div>
                    {ws.note && <div className="mt-0.5 text-[11px] text-muted-foreground">{ws.note}</div>}
                    {ws.owners.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {ws.owners.map((owner) => (
                          <span key={owner} className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            @{owner}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Roster */}
        {data.members.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>Roster</span>
              {selectedAgent && (
                <button
                  type="button"
                  onClick={() => setSelectedAgent(null)}
                  className="text-[11px] text-foreground underline underline-offset-2"
                >
                  Clear filter (@{selectedAgent})
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {data.members.map((member) => {
                const isSelected = selectedAgent === member.name;
                const state = resolveSwarmMemberState(member);
                const statusLabel = formatMemberStatusLabel(member);
                return (
                  <button
                    key={member.name}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => setSelectedAgent(isSelected ? null : member.name)}
                    className={`flex max-w-full flex-col gap-0.5 rounded-md border px-2 py-1 text-left text-[11px] transition-colors ${
                      isSelected
                        ? "border-foreground/40 bg-accent text-foreground"
                        : state === "error"
                          ? "border-destructive/45 bg-destructive/10 text-foreground hover:bg-destructive/15"
                          : "border-border bg-card text-foreground hover:bg-accent/60"
                    } ${member.killed ? "opacity-60" : ""}`}
                    title={[
                      `${member.name} (${member.role})`,
                      `status: ${statusLabel}`,
                      member.activity ? `activity: ${member.activity}` : null,
                      member.steps !== null ? `steps: ${member.steps}` : null,
                      member.lastError ? `error: ${member.lastError}` : null,
                      member.model ? `model: ${member.model}` : null,
                      member.workspaceMode && member.workspaceMode !== "inherit"
                        ? `workspace: ${member.workspaceMode}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(state)}`} />
                      <span className="font-medium">@{member.name}</span>
                      {member.role === "coordinator" && (
                        <span className="rounded bg-muted px-1 py-0.2 text-[10px] text-muted-foreground">
                          coord
                        </span>
                      )}
                      {member.workspaceMode && member.workspaceMode !== "inherit" && (
                        <span className="rounded bg-muted px-1 py-0.2 text-[10px] text-muted-foreground">
                          {member.workspaceMode}
                        </span>
                      )}
                      {member.model && (
                        <span className="max-w-[120px] truncate text-[10px] text-muted-foreground">
                          {member.model}
                        </span>
                      )}
                      {typeof member.steps === "number" && member.steps > 0 && !member.killed && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {member.steps} {member.steps === 1 ? "step" : "steps"}
                        </span>
                      )}
                    </div>
                    {!member.killed && (member.activity || member.lastError) && (
                      <div
                        className={`max-w-[240px] truncate text-[10px] ${
                          member.lastError ? "text-destructive" : "text-muted-foreground"
                        }`}
                      >
                        {member.lastError ?? member.activity}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
            {erroredMembers.length > 0 && (
              <div
                role="alert"
                className="rounded border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
              >
                {erroredMembers.map((member) => (
                  <div key={member.name} className="truncate">
                    <span className="font-medium">@{member.name}</span> · {member.lastError}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Active View: Board or Screenshot Timeline */}
        {activeView === "timeline" && screenshots.length > 0 ? (
          <section className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>Screenshot Timeline</span>
              <span className="text-[10px]">{screenshots.length} captured</span>
            </div>
            <div className="space-y-2">
              {screenshots.map((shot, idx) => {
                const cacheKey = `${threadId}:${shot.id}`;
                return (
                  <SwarmScreenshotCard
                    key={shot.id}
                    shot={shot}
                    loaded={screenshotCacheRef.current.get(cacheKey)}
                    loading={screenshotInFlightRef.current.has(cacheKey)}
                    onOpenLightbox={() => setLightboxIndex(idx)}
                  />
                );
              })}
            </div>
          </section>
        ) : (
          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <div className="flex items-center gap-1.5">
                <span>Board</span>
                <div className="inline-flex rounded border border-border bg-card p-0.5 text-[10px] font-normal">
                  {(
                    [
                      ["all", `All (${ticketCounts.all})`],
                      ["active", `Active (${ticketCounts.active})`],
                      ["done", `Done (${ticketCounts.done})`],
                    ] as const
                  ).map(([filterKey, label]) => (
                    <button
                      key={filterKey}
                      type="button"
                      aria-pressed={ticketFilter === filterKey}
                      onClick={() => setTicketFilter(filterKey)}
                      className={`rounded px-1.5 py-0.5 transition-colors ${
                        ticketFilter === filterKey
                          ? "bg-accent font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {data.truncated && (
                <span className="text-[10px]">
                  Showing latest {data.messages.length} of {data.totalMessages}
                </span>
              )}
            </div>

            {visibleTickets.length === 0 ? (
              <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                {selectedAgent
                  ? `No tickets involving @${selectedAgent} yet.`
                  : ticketFilter !== "all"
                    ? `No ${ticketFilter} tickets.`
                    : "No board posts yet."}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleTickets.map(({ ticket, status }, idx) => {
                  const leadMsg = ticket.task ?? ticket.replies[0] ?? null;
                  const dateKey = leadMsg ? extractMessageDateKey(leadMsg.time) : null;
                  const showDivider = dateKey !== null && dateKey !== lastDateKey;
                  if (dateKey !== null) lastDateKey = dateKey;
                  return (
                    <div key={`${ticket.id}-${idx}`} className="space-y-2">
                      {showDivider && (
                        <div className="flex items-center gap-2 py-0.5 text-[10px] text-muted-foreground">
                          <span className="h-px flex-1 bg-border/70" />
                          <span>{formatDateDividerLabel(dateKey)}</span>
                          <span className="h-px flex-1 bg-border/70" />
                        </div>
                      )}
                      <SwarmBoardTicketCard
                        ticket={ticket}
                        status={status}
                        membersByName={membersByName}
                        selectedAgent={selectedAgent}
                        onSelectAgent={setSelectedAgent}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {lightboxShot && (
        <ImageLightbox
          isOpen
          onClose={() => setLightboxIndex(null)}
          imageSrc={lightboxLoaded?.found ? lightboxLoaded.dataUrl : null}
          imageAlt={lightboxShot.caption ?? `${lightboxShot.fileName} by ${lightboxShot.agent}`}
          title={
            lightboxLoaded && !lightboxLoaded.found
              ? `@${lightboxShot.agent} · Unavailable (${lightboxLoaded.error ?? "Screenshot unavailable"})`
              : lightboxShot.caption
                ? `@${lightboxShot.agent} · ${lightboxShot.caption}`
                : `@${lightboxShot.agent} · ${lightboxShot.fileName}`
          }
          hasMultipleImages={screenshots.length > 1}
          previousDisabled={lightboxIndex === null || lightboxIndex <= 0}
          nextDisabled={lightboxIndex === null || lightboxIndex >= screenshots.length - 1}
          navigationStatus={
            lightboxIndex !== null ? `${lightboxIndex + 1} of ${screenshots.length}` : undefined
          }
          onPrevious={() => setLightboxIndex((idx) => (idx !== null && idx > 0 ? idx - 1 : idx))}
          onNext={() =>
            setLightboxIndex((idx) =>
              idx !== null && idx < screenshots.length - 1 ? idx + 1 : idx,
            )
          }
        />
      )}
    </div>
  );
}

function useSwarmContextSegmentVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });
  return Boolean(query.data?.exists);
}

function SwarmContextSummary({ threadId }: ExperimentalThreadContextSegmentProps) {
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const data = query.data;
  if (!data?.exists) return null;

  const live = isSwarmLive(data);
  const workingCount = data.members.filter((member) => {
    const state = resolveSwarmMemberState(member);
    return state === "working" || state === "thinking";
  }).length;
  const activeCount = data.members.filter((member) => !member.killed).length;
  const statusLabel = workingCount > 0 ? `${workingCount} working` : `${activeCount} active`;
  const postLabel = data.totalMessages === 1 ? "1 post" : `${data.totalMessages} posts`;
  const shotCount = data.screenshots.length;

  return (
    <button
      type="button"
      onClick={() => toggleSwarmTabForThread(threadId, panel)}
      className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      title={data.title ? `Toggle Swarm board: ${data.title}` : "Toggle Swarm board"}
    >
      {live && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />}
      <SwarmGlyph className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate font-medium text-foreground">
        {data.title ?? "Swarm"}
      </span>
      <span className="shrink-0 text-muted-foreground">
        · {statusLabel} · {postLabel}
        {shotCount > 0 ? ` · ${shotCount} ${shotCount === 1 ? "shot" : "shots"}` : ""}
      </span>
    </button>
  );
}

function CloseGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function formatOpenThreads(count: number): string {
  return `${count} open ${count === 1 ? "thread" : "threads"}`;
}

function useBuiltinProviderCoexistence() {
  const query = experimental_useRpcQuery({
    contract: builtinProviderRpcContract,
    method: "getBuiltinProviderStatus",
    input: {},
  });
  const setEnabledMutation = experimental_useRpcMutation({
    contract: builtinProviderRpcContract,
    method: "setBuiltinProviderEnabled",
  });
  const dismissMutation = experimental_useRpcMutation({
    contract: builtinProviderRpcContract,
    method: "dismissBuiltinProviderNotice",
    optimistic(_input, cache) {
      cache.update("getBuiltinProviderStatus", {}, (current) =>
        current.kind === "present" ? { ...current, dismissed: true } : current,
      );
    },
  });
  const [toggling, setToggling] = useState(false);
  const providerRoster = experimental_useProviders();
  const builtinInRoster =
    providerRoster.status === "ready"
      ? providerRoster.providers.some((provider) => provider.id === BUILTIN_ANTIGRAVITY_PROVIDER_ID)
      : null;

  const refetchRef = useRef(query.refetch);
  refetchRef.current = query.refetch;
  const previousRosterPresenceRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (builtinInRoster === null) return;
    if (
      previousRosterPresenceRef.current !== null &&
      previousRosterPresenceRef.current !== builtinInRoster
    ) {
      void refetchRef.current();
    }
    previousRosterPresenceRef.current = builtinInRoster;
  }, [builtinInRoster]);

  const isToggling = toggling || setEnabledMutation.isPending;
  const isPending = isToggling || dismissMutation.isPending;
  const mutationError = setEnabledMutation.error ?? dismissMutation.error;

  async function setEnabled(enabled: boolean): Promise<void> {
    setEnabledMutation.reset();
    dismissMutation.reset();
    setToggling(true);
    try {
      await setEnabledMutation.mutate({ enabled });
      await refetchRef.current();
    } catch {
      // Surface through mutationError.
    } finally {
      setToggling(false);
    }
  }

  async function dismiss(): Promise<void> {
    setEnabledMutation.reset();
    dismissMutation.reset();
    try {
      await dismissMutation.mutate({});
    } catch {
      // Surface through mutationError.
    }
  }

  return {
    query,
    status: query.data,
    isPending,
    isToggling,
    isDismissing: dismissMutation.isPending,
    mutationError,
    setEnabled,
    dismiss,
  };
}

function BuiltinProviderNoticeOverlay() {
  const { status, isPending, isToggling, mutationError, setEnabled, dismiss } =
    useBuiltinProviderCoexistence();

  if (!shouldShowBuiltinProviderNotice(status)) return null;

  const mode = builtinProviderNoticeMode(status);
  const openCount = status.openThreadCount;

  let body: string;
  switch (mode) {
    case "clean-hide":
      body =
        "BB's built-in Antigravity and Antigravity Provider + are both enabled. You have no open threads on the built-in provider, so hiding it leaves one Antigravity option in your picker.";
      break;
    case "active-threads": {
      const count = openCount ?? 0;
      const subject = count === 1 ? "that thread keeps" : "those threads keep";
      const target = count === 1 ? "it" : "them";
      body = `You have ${formatOpenThreads(count)} on BB's built-in Antigravity. Both providers stay enabled so ${subject} working. Hiding the built-in provider pauses replies on ${target} until re-enabled.`;
      break;
    }
    case "unknown-threads":
      body =
        "BB's built-in Antigravity and Antigravity Provider + are both enabled. Hiding the built-in provider leaves one Antigravity option in your picker and pauses replies on any open built-in threads until re-enabled.";
      break;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }

  return (
    <aside
      role="region"
      aria-label="Antigravity provider coexistence"
      style={{ width: 360, maxWidth: "calc(100vw - 2rem)" }}
      className="fixed bottom-4 right-4 z-40 rounded-lg border border-border bg-popover p-3.5 text-xs text-popover-foreground shadow-lg"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="font-semibold text-foreground">Two Antigravity providers are active</div>
        <button
          type="button"
          disabled={isPending}
          onClick={() => void dismiss()}
          aria-label="Keep both and dismiss"
          className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <CloseGlyph className="h-3.5 w-3.5" />
        </button>
      </div>
      <p className="mt-1.5 leading-relaxed text-muted-foreground">{body}</p>
      {mutationError && (
        <div
          role="alert"
          className="mt-2 rounded border border-destructive/30 bg-destructive/15 px-2 py-1 text-[11px] text-destructive"
        >
          {mutationError.message}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {mode === "clean-hide" ? (
          <>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void setEnabled(false)}
              className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {isToggling ? "Hiding..." : "Hide built-in Antigravity"}
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void dismiss()}
              className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              Keep both
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void dismiss()}
              className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Keep both for now
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void setEnabled(false)}
              className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {isToggling ? "Hiding..." : "Hide built-in anyway"}
            </button>
          </>
        )}
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Change anytime in Settings -&gt; Installed plugins -&gt; Antigravity Provider + or Settings -&gt; Providers.
      </p>
    </aside>
  );
}

function BuiltinProviderSettingsSection() {
  const { query, status, isPending, isToggling, mutationError, setEnabled } =
    useBuiltinProviderCoexistence();

  if (query.isLoading && !status) {
    return (
      <div className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">
        Checking built-in Antigravity provider status...
      </div>
    );
  }

  if (query.error && !status) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/15 p-3 text-xs text-destructive">
        <span>Could not load built-in Antigravity status: {query.error.message}</span>
        <button
          type="button"
          onClick={() => void query.refetch()}
          className="rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!status || status.kind === "absent") {
    return (
      <div className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">
        BB&apos;s built-in Antigravity provider (<code className="rounded bg-muted px-1 py-0.5 text-[11px]">{BUILTIN_ANTIGRAVITY_PROVIDER_ID}</code>) is not registered on this server, so only Antigravity Provider + appears in the picker.
      </div>
    );
  }

  const nextEnabled = !status.enabled;
  const statusTone = status.enabled
    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
    : "bg-muted text-muted-foreground border-border";

  let detailCopy: string;
  if (!status.enabled) {
    detailCopy =
      "Built-in Antigravity is hidden from the new-thread picker, leaving only Antigravity Provider +. Re-enable it anytime to reply to older built-in threads.";
  } else if (status.openThreadCount === 0) {
    detailCopy =
      "Both built-in Antigravity and Antigravity Provider + appear in the new-thread picker. You have no open built-in threads.";
  } else if (status.openThreadCount !== null) {
    detailCopy = `Disabling built-in Antigravity removes it from the new-thread picker and pauses replies on your ${formatOpenThreads(status.openThreadCount)} until you re-enable it.`;
  } else {
    detailCopy =
      "Disabling built-in Antigravity removes it from the new-thread picker and pauses replies on any open built-in threads until you re-enable it.";
  }

  return (
    <div className="space-y-2.5 rounded-md border border-border bg-card p-3 text-xs text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">
            {status.displayName} (
            <code className="rounded bg-muted px-1 py-0.5 text-[11px]">{status.providerId}</code>)
          </span>
          <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${statusTone}`}>
            {status.enabled ? "Enabled" : "Disabled"}
          </span>
          {status.openThreadCount !== null && (
            <span className="text-[11px] text-muted-foreground">
              · {formatOpenThreads(status.openThreadCount)}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={isPending}
          onClick={() => void setEnabled(nextEnabled)}
          className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
        >
          {isToggling
            ? "Updating..."
            : status.enabled
              ? "Disable built-in"
              : "Re-enable built-in"}
        </button>
      </div>
      <p className="leading-relaxed text-muted-foreground">{detailCopy}</p>
      {mutationError && (
        <div
          role="alert"
          className="rounded border border-destructive/30 bg-destructive/15 px-2 py-1 text-[11px] text-destructive"
        >
          {mutationError.message}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Controls the same built-in provider toggle as BB&apos;s Settings -&gt; Providers.
      </p>
    </div>
  );
}

function AntigravityErrorStatusOverlay() {
  const sidebar = experimental_useSidebarThreads();

  useEffect(() => {
    if (sidebar.status !== "ready") return;
    errorRowStatusController.syncThreads(sidebar.threads);
    knownOtherProviderThreads.clear();
    for (const thread of sidebar.threads) {
      if (thread.providerId !== ANTIGRAVITY_PROVIDER_ID) {
        addBoundedSetEntry(knownOtherProviderThreads, thread.id, 512);
      }
    }
  }, [sidebar.status, sidebar.threads]);

  useEffect(() => () => errorRowStatusController.clear(), []);

  return null;
}

export default definePluginApp((app) => {
  app.contentScripts?.register({
    id: "error-status",
    mount({ signal, experimental_setThreadRowStatus }) {
      if (!experimental_setThreadRowStatus) return;
      const detach = errorRowStatusController.attachSetter(experimental_setThreadRowStatus);
      const onAbort = () => detach();
      signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        signal.removeEventListener("abort", onAbort);
        detach();
      };
    },
  });

  app.slots.experimental_appOverlay?.({
    id: "error-status-sync",
    component: AntigravityErrorStatusOverlay,
  });

  app.slots.experimental_appOverlay?.({
    id: "builtin-provider-notice",
    component: BuiltinProviderNoticeOverlay,
  });

  app.slots.settingsSection?.({
    id: "builtin-provider",
    title: "Built-in Antigravity coexistence",
    description:
      "Control whether BB's built-in Antigravity provider stays visible alongside Antigravity Provider +.",
    component: BuiltinProviderSettingsSection,
  });

  app.slots.experimental_tab({
    id: "swarm",
    title: "Swarm",
    icon: "Users",
    tooltip: "Antigravity Swarm Board",
    layout: "flush",
    context: { kind: "thread" },
    availability: "fixed",
    useVisible: useSwarmTabVisible,
    component: SwarmBoardTab,
  });

  app.slots.experimental_threadContextSegment({
    id: "swarm",
    title: "Antigravity Swarm",
    group: "2_swarm",
    useVisible: useSwarmContextSegmentVisible,
    summary: SwarmContextSummary,
  });

  app.composer?.customize({
    id: "antigravity-swarm",
    scopes: ["thread"],
    plusMenu: [
      {
        id: "open-swarm-board",
        label: "Antigravity: Open Swarm Board",
        icon: "Users",
        description: "Inspect the live Antigravity /swarm roster, ticketized board, and screenshots",
        disabled: (composer) =>
          composer.scope.kind !== "thread" || !isAntigravityThreadEligible(composer.scope.threadId),
        run: ({ composer, panel }) => {
          if (composer.scope.kind === "thread" && isAntigravityThreadEligible(composer.scope.threadId)) {
            openSwarmTabForThread(composer.scope.threadId, panel);
          }
        },
      },
    ],
  });

  app.commands?.register({
    id: "toggle-swarm-board",
    title: "Antigravity: Toggle Swarm Board",
    isAvailable: ({ threadId }) => threadId !== null && isAntigravityThreadEligible(threadId),
    run: ({ threadId, panel }) => {
      if (threadId && isAntigravityThreadEligible(threadId)) toggleSwarmTabForThread(threadId, panel);
    },
  });
});

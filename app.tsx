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
  buildSwarmFilterGroups,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computePlanThreadProgress,
  computeSwarmProgress,
  computeSwarmWaterfall,
  countPostsByAgent,
  extractMessageDateKey,
  extractMessageRecipients,
  extractMessageSummaryLine,
  formatBoardTime,
  formatDateDividerLabel,
  formatDurationCompact,
  formatMemberStatusLabel,
  formatStepCount,
  formatSwarmHeaderSummary,
  getLatestDoneSummaryForAgent,
  hasMultipleDates,
  isDoneStatusMessage,
  isSwarmLive,
  partitionSwarmWorkers,
  resolveSwarmMemberDisplayState,
  resolveSwarmMemberState,
  shortModelName,
  sortSwarmWorkersByPriority,
  stripLeadingDoneTag,
  stripLeadingTargetMention,
  swarmSnapshotSignature,
  type SwarmBoardTicket,
  type SwarmFilterGroup,
  type SwarmMemberDisplayState,
  type SwarmMessageTagKind,
  type SwarmTicketStatus,
  type SwarmWaterfallBar,
  type SwarmWaterfallModel,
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
const BRIEF_COLLAPSED_MAX_PX = 72;
const REPLY_COLLAPSED_MAX_PX = 68;
const MAX_SCREENSHOT_CACHE_ENTRIES = 48;
const MAX_CONCURRENT_SCREENSHOT_LOADS = 4;
const MAX_TRACKED_THREAD_SET = 256;
const RECENT_SWARM_AUTO_OPEN_WINDOW_MS = 2 * 60 * 1000;
const SWARM_MD_WRAPPER_CLASS = [
  "min-w-0 max-w-none break-words text-[12px] leading-[1.45]",
  "[&_[data-markdown-preview]]:text-[12px]! [&_[data-markdown-preview]]:leading-[1.45]!",
  "[&_[data-markdown-preview]>:first-child]:mt-0! [&_[data-markdown-preview]>:last-child]:mb-0!",
  "[&_[data-markdown-preview]_p]:my-1! [&_[data-markdown-preview]_p]:text-[12px]! [&_[data-markdown-preview]_p]:leading-[1.45]!",
  "[&_[data-markdown-preview]_li]:text-[12px]! [&_[data-markdown-preview]_li]:leading-[1.45]!",
  "[&_[data-markdown-preview]_ul]:my-1! [&_[data-markdown-preview]_ol]:my-1!",
  "[&_[data-markdown-preview]_blockquote]:my-1! [&_[data-markdown-preview]_blockquote]:text-[12px]!",
  "[&_[data-markdown-preview]_h1]:my-1! [&_[data-markdown-preview]_h1]:text-[13px]!",
  "[&_[data-markdown-preview]_h2]:my-1! [&_[data-markdown-preview]_h2]:text-[12.5px]!",
  "[&_[data-markdown-preview]_h3]:my-1! [&_[data-markdown-preview]_h3]:text-[12px]!",
  "[&_[data-markdown-preview]_code]:text-[11px]! [&_[data-markdown-preview]_code]:leading-[1.35]!",
  "[&_[data-markdown-preview]_pre]:my-1.5! [&_[data-markdown-preview]_pre]:max-w-full! [&_[data-markdown-preview]_pre]:overflow-x-auto! [&_[data-markdown-preview]_pre]:text-[11px]!",
  "[&_[data-markdown-preview]_table]:block! [&_[data-markdown-preview]_table]:max-w-full! [&_[data-markdown-preview]_table]:overflow-x-auto!",
  "[&_[data-markdown-preview]_a]:break-all",
].join(" ");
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

function memberStateDotClass(state: SwarmMemberDisplayState): string {
  switch (state) {
    case "working":
      return "bg-emerald-500 animate-pulse";
    case "thinking":
      return "bg-amber-400 animate-pulse";
    case "done":
      return "bg-emerald-500";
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
  recipients = [],
  rightExtra = null,
}: {
  msg: SwarmMessage;
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  recipients?: readonly string[];
  rightExtra?: React.ReactNode;
}) {
  const tag = classifyMessageTag(msg);
  const shortTime = formatBoardTime(msg.time);

  return (
    <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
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
        {recipients.length > 0 && (
          <span className="inline-flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <span aria-hidden="true">→</span>
            {recipients.map((recipient, idx) => (
              <span key={`${recipient}-${idx}`} className="inline-flex items-center">
                {recipient === "all" ? (
                  <span className="font-medium text-muted-foreground">@all</span>
                ) : (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectAgent(selectedAgent === recipient ? null : recipient);
                    }}
                    className="font-medium text-foreground/90 hover:underline"
                  >
                    @{recipient}
                  </button>
                )}
                {idx < recipients.length - 1 ? <span className="mr-0.5">,</span> : null}
              </span>
            ))}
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

interface ExpandAllSignal {
  epoch: number;
  expanded: boolean;
}

function CollapsibleMessageBody({
  content,
  maxHeightPx,
  toneClass = "text-foreground",
  fadeFromClass = "from-card via-card/80",
  expandLabel = "Read full ▾",
  collapseLabel = "Collapse ▴",
  expandAllSignal,
  header,
}: {
  content: string;
  maxHeightPx: number;
  toneClass?: string;
  fadeFromClass?: string;
  expandLabel?: string;
  collapseLabel?: string;
  expandAllSignal: ExpandAllSignal;
  header: (toggleButton: React.ReactNode) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(expandAllSignal.expanded);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setExpanded(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      setOverflows(el.scrollHeight > maxHeightPx + 8);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, maxHeightPx]);

  const isClamped = overflows && !expanded;
  const toggleButton = overflows ? (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={() => setExpanded((value) => !value)}
      className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {expanded ? collapseLabel : expandLabel}
    </button>
  ) : null;

  return (
    <>
      {header(toggleButton)}
      <div
        ref={bodyRef}
        onClick={
          overflows && !expanded
            ? (event) => {
                if (event.target instanceof Element && event.target.closest("a")) return;
                if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
                setExpanded(true);
              }
            : undefined
        }
        style={isClamped ? { maxHeight: `${maxHeightPx}px` } : undefined}
        className={`${SWARM_MD_WRAPPER_CLASS} ${toneClass} ${
          isClamped ? "relative cursor-pointer overflow-hidden" : ""
        }`}
        title={isClamped ? "Click to read full message" : undefined}
      >
        <Markdown content={content} className="text-[12px]! leading-[1.45]!" />
        {isClamped && (
          <div
            className={`pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t ${fadeFromClass} to-transparent`}
            aria-hidden="true"
          />
        )}
      </div>
    </>
  );
}

function SwarmBoardTicketCard({
  ticket,
  status,
  membersByName,
  knownNames,
  selectedAgent,
  onSelectAgent,
  expandAllSignal,
}: {
  ticket: SwarmBoardTicket;
  status: SwarmTicketStatus;
  membersByName: ReadonlyMap<string, SwarmMember>;
  knownNames: readonly string[];
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  expandAllSignal: ExpandAllSignal;
}) {
  const [briefShown, setBriefShown] = useState(false);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setBriefShown(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  if (!ticket.task) {
    const standalone = ticket.replies[0];
    if (!standalone) return null;
    const recipients = extractMessageRecipients(standalone.text, standalone.agent, knownNames);
    return (
      <article className="min-w-0 overflow-x-hidden rounded-md border border-border bg-card p-2.5 text-xs">
        <CollapsibleMessageBody
          content={standalone.text}
          maxHeightPx={REPLY_COLLAPSED_MAX_PX}
          expandAllSignal={expandAllSignal}
          header={(toggle) => (
            <BoardMessageMeta
              msg={standalone}
              selectedAgent={selectedAgent}
              onSelectAgent={onSelectAgent}
              recipients={recipients}
              rightExtra={toggle}
            />
          )}
        />
      </article>
    );
  }

  const task = ticket.task;
  const targetMember = ticket.targetAgent ? membersByName.get(ticket.targetAgent) : undefined;
  const targetState = targetMember ? resolveSwarmMemberState(targetMember) : null;
  const hasReplies = ticket.replies.length > 0;
  const briefContent = stripLeadingTargetMention(task.text, ticket.targetAgent);
  const briefSummary = extractMessageSummaryLine(task.text, {
    stripTarget: ticket.targetAgent,
    maxLen: 120,
  });
  const doneReply = ticket.replies.find((reply) => isDoneStatusMessage(reply)) ?? null;
  const primaryReply =
    hasReplies
      ? doneReply &&
        (!ticket.targetAgent || doneReply.agent.toLowerCase() === ticket.targetAgent.toLowerCase())
        ? doneReply
        : ticket.replies[0]!
      : null;
  const extraReplies = primaryReply ? ticket.replies.filter((reply) => reply !== primaryReply) : [];
  const durationLabel = formatDurationCompact(task.timeMs, (doneReply ?? primaryReply)?.timeMs ?? null);
  const formattedTargetSteps = formatStepCount(targetMember?.steps ?? null);
  const isPeerTask = task.agent.toLowerCase() !== "coordinator";
  const shortBriefTime = formatBoardTime(task.time);

  const cardBorder =
    targetState === "error"
      ? "border-destructive/45 bg-destructive/[0.03]"
      : status === "done"
        ? "border-emerald-500/25 bg-card"
        : status === "active" && (targetState === "working" || targetState === "thinking")
          ? "border-emerald-500/40 bg-card"
          : "border-border bg-card";

  const statusBadge =
    status === "done" ? (
      <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
        <span>✓</span>
        <span>Done</span>
      </span>
    ) : targetState === "error" ? (
      <span className="inline-flex items-center gap-1 rounded border border-destructive/35 bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
        <span>!</span>
        <span>Error</span>
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            targetState ? memberStateDotClass(targetState) : "bg-amber-500/85"
          }`}
        />
        <span>{targetState === "working" || targetState === "thinking" ? "Working" : "Active"}</span>
      </span>
    );

  if (primaryReply) {
    const primaryRecipients = extractMessageRecipients(primaryReply.text, primaryReply.agent, knownNames);
    const nonCoordRecipients = primaryRecipients.filter((r) => r.toLowerCase() !== "coordinator");
    let cleanedPrimaryReply =
      primaryRecipients.length === 1
        ? stripLeadingTargetMention(primaryReply.text, primaryRecipients[0]!)
        : primaryReply.text;
    if (isDoneStatusMessage(primaryReply)) {
      cleanedPrimaryReply = stripLeadingDoneTag(cleanedPrimaryReply);
    }
    const primaryTag = classifyMessageTag(primaryReply);
    const showSecondaryTag = primaryTag === "stall" || primaryTag === "blocked";
    const shortReplyTime = formatBoardTime(primaryReply.time);
    const timeMeta = [durationLabel, shortReplyTime].filter(Boolean).join(" · ");
    const primaryByOther =
      ticket.targetAgent !== null && primaryReply.agent.toLowerCase() !== ticket.targetAgent.toLowerCase();

    return (
      <article className={`min-w-0 overflow-x-hidden rounded-md border p-2.5 text-xs ${cardBorder}`}>
        <CollapsibleMessageBody
          content={cleanedPrimaryReply}
          maxHeightPx={REPLY_COLLAPSED_MAX_PX}
          expandAllSignal={expandAllSignal}
          header={(toggle) => (
            <>
              {/* Single de-duplicated ticket header */}
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {statusBadge}
                  {ticket.targetAgent && (
                    <button
                      type="button"
                      onClick={() =>
                        onSelectAgent(selectedAgent === ticket.targetAgent ? null : ticket.targetAgent)
                      }
                      className="truncate font-semibold text-foreground hover:underline"
                    >
                      @{ticket.targetAgent}
                    </button>
                  )}
                  {isPeerTask && (
                    <span className="text-[10.5px] text-muted-foreground">
                      from @{task.agent}
                    </span>
                  )}
                  {primaryByOther && (
                    <span className="text-[10.5px] text-muted-foreground">
                      reply by @{primaryReply.agent}
                    </span>
                  )}
                  {nonCoordRecipients.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1 text-[10.5px] text-muted-foreground">
                      <span aria-hidden="true">→</span>
                      {nonCoordRecipients.map((recipient, idx) => (
                        <span key={`${recipient}-${idx}`} className="inline-flex items-center">
                          {recipient === "all" ? (
                            <span>@all</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onSelectAgent(selectedAgent === recipient ? null : recipient)}
                              className="font-medium text-foreground/85 hover:underline"
                            >
                              @{recipient}
                            </button>
                          )}
                          {idx < nonCoordRecipients.length - 1 ? <span className="mr-0.5">,</span> : null}
                        </span>
                      ))}
                    </span>
                  )}
                  {showSecondaryTag && (
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${messageTagTone(primaryTag)}`}>
                      {primaryTag}
                    </span>
                  )}
                  {extraReplies.length > 0 && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      +{extraReplies.length} {extraReplies.length === 1 ? "follow-up" : "follow-ups"}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
                  {timeMeta && <span className="font-mono">{timeMeta}</span>}
                  <button
                    type="button"
                    aria-expanded={briefShown}
                    onClick={() => setBriefShown((value) => !value)}
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    title={briefSummary ? `Brief #${task.seq}: ${briefSummary}` : `Toggle brief #${task.seq}`}
                  >
                    {briefShown ? "Hide brief ▴" : "Brief ▾"}
                  </button>
                  {toggle}
                </div>
              </div>

              {briefShown && (
                <div className="mb-2 rounded border border-border/65 bg-muted/25 px-2.5 py-1.5">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5 text-[10px] text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono">#{task.seq}</span>
                      <span className="font-medium text-foreground/85">@{task.agent}</span>
                      {ticket.targetAgent && (
                        <>
                          <span aria-hidden="true">→</span>
                          <span className="font-medium text-foreground/85">@{ticket.targetAgent}</span>
                        </>
                      )}
                      <span className="rounded border border-border bg-background/70 px-1 py-0.2 text-[9.5px]">
                        brief
                      </span>
                    </div>
                    {shortBriefTime && <span className="font-mono">{shortBriefTime}</span>}
                  </div>
                  <div className={`${SWARM_MD_WRAPPER_CLASS} text-foreground/85`}>
                    <Markdown content={briefContent} className="text-[12px]! leading-[1.45]!" />
                  </div>
                </div>
              )}
            </>
          )}
        />

        {extraReplies.length > 0 && (
          <div className="mt-2 space-y-2 border-t border-border/50 pt-2">
            {extraReplies.map((reply, idx) => {
              const recipients = extractMessageRecipients(reply.text, reply.agent, knownNames);
              let cleanedReply =
                recipients.length === 1
                  ? stripLeadingTargetMention(reply.text, recipients[0]!)
                  : reply.text;
              if (isDoneStatusMessage(reply)) {
                cleanedReply = stripLeadingDoneTag(cleanedReply);
              }
              return (
                <div
                  key={`${reply.seq}-${reply.agent}-${idx}`}
                  className={idx > 0 ? "border-t border-border/40 pt-2" : undefined}
                >
                  <CollapsibleMessageBody
                    content={cleanedReply}
                    maxHeightPx={REPLY_COLLAPSED_MAX_PX}
                    expandAllSignal={expandAllSignal}
                    header={(toggle) => (
                      <BoardMessageMeta
                        msg={reply}
                        selectedAgent={selectedAgent}
                        onSelectAgent={onSelectAgent}
                        recipients={recipients}
                        rightExtra={toggle}
                      />
                    )}
                  />
                </div>
              );
            })}
          </div>
        )}

        {status === "active" && ticket.targetAgent && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground">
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
            {formattedTargetSteps && (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                {formattedTargetSteps} {targetMember?.steps === 1 ? "step" : "steps"}
              </span>
            )}
          </div>
        )}
      </article>
    );
  }

  // Active (unanswered) ticket: single header + collapsible brief + live activity footer
  return (
    <article className={`min-w-0 overflow-x-hidden rounded-md border p-2.5 text-xs ${cardBorder}`}>
      <CollapsibleMessageBody
        content={briefContent}
        maxHeightPx={BRIEF_COLLAPSED_MAX_PX}
        toneClass="text-foreground/85"
        expandLabel="Expand brief ▾"
        collapseLabel="Collapse ▴"
        expandAllSignal={expandAllSignal}
        header={(toggle) => (
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {statusBadge}
              {ticket.targetAgent && (
                <button
                  type="button"
                  onClick={() =>
                    onSelectAgent(selectedAgent === ticket.targetAgent ? null : ticket.targetAgent)
                  }
                  className="truncate font-semibold text-foreground hover:underline"
                >
                  @{ticket.targetAgent}
                </button>
              )}
              <span className="text-[10.5px] text-muted-foreground">from @{task.agent}</span>
              <span className="font-mono text-[10px] text-muted-foreground">#{task.seq}</span>
              <span className="rounded border border-border bg-muted/60 px-1 py-0.2 text-[9.5px] text-muted-foreground">
                brief
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
              {shortBriefTime && <span className="font-mono">{shortBriefTime}</span>}
              {toggle}
            </div>
          </div>
        )}
      />

      {status === "active" && ticket.targetAgent && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground">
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
          {formattedTargetSteps && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              {formattedTargetSteps} {targetMember?.steps === 1 ? "step" : "steps"}
            </span>
          )}
        </div>
      )}
    </article>
  );
}

function SwarmFeedMessageCard({
  msg,
  knownNames,
  selectedAgent,
  onSelectAgent,
  expandAllSignal,
}: {
  msg: SwarmMessage;
  knownNames: readonly string[];
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  expandAllSignal: ExpandAllSignal;
}) {
  const [expanded, setExpanded] = useState(expandAllSignal.expanded);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setExpanded(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  const recipients = useMemo(
    () => extractMessageRecipients(msg.text, msg.agent, knownNames),
    [knownNames, msg.agent, msg.text],
  );
  const summary = useMemo(
    () => extractMessageSummaryLine(msg.text, { maxLen: 200 }),
    [msg.text],
  );
  const tag = classifyMessageTag(msg);
  const isBrief = tag === "brief";
  const isDone = tag === "done";

  return (
    <article
      className={`min-w-0 overflow-x-hidden rounded-md border px-2.5 py-2 text-xs transition-colors ${
        isDone
          ? "border-emerald-500/30 bg-card"
          : isBrief
            ? "border-border/75 bg-muted/20"
            : "border-border bg-card"
      }`}
    >
      <BoardMessageMeta
        msg={msg}
        selectedAgent={selectedAgent}
        onSelectAgent={onSelectAgent}
        recipients={recipients}
        rightExtra={
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {expanded ? "Collapse ▴" : "Read ▾"}
          </button>
        }
      />
      {expanded ? (
        <div className={`mt-1 ${SWARM_MD_WRAPPER_CLASS} text-foreground`}>
          <Markdown content={msg.text} className="text-[12px]! leading-[1.45]!" />
        </div>
      ) : (
        <div
          onClick={() => setExpanded(true)}
          className="cursor-pointer line-clamp-2 text-[11.5px] leading-snug text-muted-foreground transition-colors hover:text-foreground"
          title="Click to read full message"
        >
          {summary || msg.text}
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

function waterfallBarTone(state: SwarmWaterfallBar["state"]): string {
  switch (state) {
    case "done":
      return "bg-emerald-500/80 dark:bg-emerald-500/75";
    case "working":
      return "bg-emerald-500 animate-pulse";
    case "thinking":
      return "bg-amber-400 animate-pulse";
    case "waiting":
      return "bg-amber-500/70";
    case "error":
      return "bg-destructive";
  }
}

function SwarmWaterfallStrip({
  waterfall,
  selectedAgent,
  onSelectAgent,
}: {
  waterfall: SwarmWaterfallModel;
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
}) {
  return (
    <div className="mt-2 rounded border border-border/70 bg-background/60 px-2.5 py-2">
      <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[9.5px] text-muted-foreground">
        <span>{waterfall.startLabel ?? ""}</span>
        <span>{waterfall.totalDurationLabel ? `${waterfall.totalDurationLabel} span` : "Waves"}</span>
        <span className={waterfall.hasLiveBar ? "font-medium text-emerald-600 dark:text-emerald-400" : undefined}>
          {waterfall.endLabel ?? ""}
        </span>
      </div>
      <div className="space-y-1">
        {waterfall.bars.map((bar) => {
          const isSelected = selectedAgent === bar.agent;
          return (
            <button
              key={bar.ticketId}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectAgent(isSelected ? null : bar.agent)}
              className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-left transition-colors ${
                isSelected ? "bg-accent text-foreground" : "hover:bg-accent/50"
              }`}
              title={[
                `@${bar.agent}`,
                bar.state,
                bar.durationLabel ? `duration ${bar.durationLabel}` : null,
                bar.ticks.length > 0
                  ? `${bar.ticks.length} follow-up ${bar.ticks.length === 1 ? "post" : "posts"}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            >
              <span
                className={`w-[126px] shrink-0 truncate font-mono text-[10px] ${
                  isSelected ? "font-semibold text-foreground" : "text-foreground/85"
                }`}
              >
                @{bar.agent}
              </span>
              <span className="relative h-2.5 flex-1 overflow-visible rounded-sm bg-muted/70">
                <span
                  className={`absolute inset-y-0 rounded-sm ${waterfallBarTone(bar.state)}`}
                  style={{ left: `${bar.startPct}%`, width: `${bar.widthPct}%` }}
                />
                {bar.ticks.map((tick) => (
                  <span
                    key={`${bar.ticketId}-t-${tick.seq}`}
                    className="absolute inset-y-[-1px] w-1 -translate-x-1/2 rounded-full bg-foreground/80 ring-1 ring-card"
                    style={{ left: `${tick.pct}%` }}
                    title={`#${tick.seq}${tick.timeLabel ? ` (${tick.timeLabel})` : ""}: ${tick.label}`}
                  />
                ))}
              </span>
              <span className="w-[44px] shrink-0 text-right font-mono text-[9.5px] text-muted-foreground">
                {bar.durationLabel ?? ""}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SwarmWorkerCard({
  member,
  allTickets,
  postCount,
  isSelected,
  onSelect,
}: {
  member: SwarmMember;
  allTickets: readonly SwarmBoardTicket[];
  postCount: number;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const displayState = resolveSwarmMemberDisplayState(member, allTickets);
  const statusLabel = displayState === "done" ? "done" : formatMemberStatusLabel(member);
  const doneSummary =
    displayState === "done" || displayState === "stopped"
      ? getLatestDoneSummaryForAgent(member.name, allTickets, 110)
      : null;
  const shortModel = shortModelName(member.model);
  const stepsText = formatStepCount(member.steps);
  const hasFooterMeta =
    Boolean(shortModel) ||
    postCount > 1 ||
    (Boolean(stepsText) && !member.killed) ||
    Boolean(member.workspaceMode && member.workspaceMode !== "inherit");

  return (
    <button
      type="button"
      aria-pressed={isSelected}
      onClick={onSelect}
      className={`flex min-w-0 flex-col justify-between gap-0.5 rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors ${
        isSelected
          ? "border-foreground/45 bg-accent text-foreground"
          : displayState === "error"
            ? "border-destructive/45 bg-destructive/10 text-foreground hover:bg-destructive/15"
            : displayState === "done"
              ? "border-emerald-500/25 bg-card text-foreground hover:bg-accent/60"
              : "border-border bg-card text-foreground hover:bg-accent/60"
      } ${member.killed ? "opacity-80" : ""}`}
      title={[
        `${member.name} (${member.role})`,
        `status: ${statusLabel}`,
        postCount > 1 ? `posts: ${postCount}` : null,
        doneSummary ? `result: ${doneSummary}` : null,
        member.activity ? `activity: ${member.activity}` : null,
        member.steps !== null ? `steps: ${member.steps}` : null,
        member.lastError ? `error: ${member.lastError}` : null,
        member.model ? `model: ${member.model}` : null,
        member.workspaceMode && member.workspaceMode !== "inherit" ? `workspace: ${member.workspaceMode}` : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      {/* Top row: full identity + status badge */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(displayState)}`} />
          <span className="truncate font-medium">@{member.name}</span>
        </div>
        {(displayState === "done" || (displayState === "stopped" && doneSummary)) && (
          <span
            className={`shrink-0 rounded px-1 py-0.2 text-[9.5px] font-medium ${
              displayState === "done"
                ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                : "bg-muted text-muted-foreground"
            }`}
          >
            done
          </span>
        )}
      </div>

      {/* Middle row: 100% full-width activity or done summary */}
      <div
        className={`truncate text-[10.5px] leading-snug ${
          member.lastError && !member.killed ? "text-destructive" : "text-muted-foreground"
        }`}
      >
        {!member.killed && (member.lastError ?? member.activity)
          ? (member.lastError ?? member.activity)
          : doneSummary ?? statusLabel}
      </div>

      {/* Optional compact footer metadata (model, workspace, multi-post badge, steps) */}
      {hasFooterMeta && (
        <div className="flex items-center justify-between gap-2 text-[9.5px] text-muted-foreground/80">
          <div className="flex min-w-0 items-center gap-1.5">
            {shortModel && <span className="truncate">{shortModel}</span>}
            {member.workspaceMode && member.workspaceMode !== "inherit" && (
              <span className="shrink-0 rounded bg-muted/70 px-1 py-0.2 text-[9px]">
                {member.workspaceMode}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {postCount > 1 && (
              <span className="rounded bg-muted px-1 py-0.2 font-medium text-muted-foreground">
                {postCount} posts
              </span>
            )}
            {stepsText && !member.killed && <span className="font-mono">{stepsText} st</span>}
          </div>
        </div>
      )}
    </button>
  );
}

function SwarmBoardTab({ threadId }: ExperimentalThreadTabProps) {
  const isVisible = experimental_useTabVisible();
  const rpc = useRpc<typeof swarmRpcContract>();
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [selectedWorkstreamId, setSelectedWorkstreamId] = useState<string | null>(null);
  const [boardMode, setBoardMode] = useState<"tasks" | "feed">("tasks");
  const [ticketFilter, setTicketFilter] = useState<"all" | "active" | "done">("all");
  const [activeView, setActiveView] = useState<"board" | "timeline">("board");
  const [newestFirst, setNewestFirst] = useState(false);
  const [planExpanded, setPlanExpanded] = useState(false);
  const [wavesExpanded, setWavesExpanded] = useState(false);
  const [workersExpanded, setWorkersExpanded] = useState(true);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [expandAllSignal, setExpandAllSignal] = useState<ExpandAllSignal>({ epoch: 0, expanded: false });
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
    setSelectedWorkstreamId(null);
    setBoardMode("tasks");
    setTicketFilter("all");
    setActiveView("board");
    setPlanExpanded(false);
    setWavesExpanded(false);
    setWorkersExpanded(true);
    setArchiveExpanded(false);
    setExpandAllSignal({ epoch: 0, expanded: false });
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

  const allTickets = useMemo(
    () => buildBoardTickets(data?.messages ?? [], data?.members ?? []),
    [data?.messages, data?.members],
  );

  const knownNames = useMemo(() => {
    const names = new Set<string>();
    for (const member of data?.members ?? []) names.add(member.name);
    for (const msg of data?.messages ?? []) names.add(msg.agent);
    return [...names];
  }, [data?.members, data?.messages]);

  const filterGroups = useMemo(
    () => buildSwarmFilterGroups(data?.plan ?? null, data?.workstreams ?? []),
    [data?.plan, data?.workstreams],
  );

  const activeFilterGroup = useMemo(
    () => (selectedWorkstreamId ? filterGroups.find((g) => g.id === selectedWorkstreamId) ?? null : null),
    [filterGroups, selectedWorkstreamId],
  );

  const activeGroupMentionPatterns = useMemo(
    () => (activeFilterGroup ? activeFilterGroup.agents.map((name) => swarmMentionPattern(name)) : []),
    [activeFilterGroup],
  );

  const handleToggleWorkstream = useCallback(
    (group: SwarmFilterGroup) => {
      setSelectedWorkstreamId((prev) => {
        if (prev === group.id) return null;
        if (selectedAgent && !group.agentSetLower.has(selectedAgent.toLowerCase())) {
          setSelectedAgent(null);
        }
        return group.id;
      });
    },
    [selectedAgent],
  );

  const handleSelectAgent = useCallback(
    (agent: string | null) => {
      setSelectedAgent(agent);
      if (agent && activeFilterGroup && !activeFilterGroup.agentSetLower.has(agent.toLowerCase())) {
        setSelectedWorkstreamId(null);
      }
    },
    [activeFilterGroup],
  );

  const postCounts = useMemo(
    () => countPostsByAgent(data?.messages ?? []),
    [data?.messages],
  );

  const headerSummary = useMemo(
    () =>
      formatSwarmHeaderSummary({
        members: data?.members ?? [],
        tickets: allTickets,
        totalMessages: data?.totalMessages ?? 0,
        screenshotCount: screenshots.length,
      }),
    [allTickets, data?.members, data?.totalMessages, screenshots.length],
  );

  const erroredMembers = useMemo(
    () => (data?.members ?? []).filter((member) => !member.killed && Boolean(member.lastError)),
    [data?.members],
  );

  const coordinatorMember = useMemo(
    () => (data?.members ?? []).find((m) => m.role === "coordinator" || m.name === "coordinator") ?? null,
    [data?.members],
  );

  const allWorkerMembers = useMemo(() => {
    const raw = (data?.members ?? []).filter((m) => m !== coordinatorMember);
    return sortSwarmWorkersByPriority(raw, allTickets);
  }, [allTickets, coordinatorMember, data?.members]);

  const filteredWorkerMembers = useMemo(() => {
    if (!activeFilterGroup) return allWorkerMembers;
    return allWorkerMembers.filter((m) => activeFilterGroup.agentSetLower.has(m.name.toLowerCase()));
  }, [activeFilterGroup, allWorkerMembers]);

  const workerPartition = useMemo(
    () => partitionSwarmWorkers(filteredWorkerMembers, allTickets),
    [allTickets, filteredWorkerMembers],
  );

  const visibleFeedMessages = useMemo(() => {
    const base = data?.messages ?? [];
    const byGroup = activeFilterGroup
      ? base.filter(
          (msg) =>
            activeFilterGroup.agentSetLower.has(msg.agent.toLowerCase()) ||
            activeGroupMentionPatterns.some((re) => re.test(msg.text)),
        )
      : base;
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = selectedAgent
      ? byGroup.filter((msg) => msg.agent === selectedAgent || (mention !== null && mention.test(msg.text)))
      : byGroup;
    return [...filtered].sort((a, b) => (newestFirst ? b.seq - a.seq : a.seq - b.seq));
  }, [activeFilterGroup, activeGroupMentionPatterns, data?.messages, newestFirst, selectedAgent]);

  const progress = useMemo(
    () => computeSwarmProgress(allTickets, membersByName),
    [allTickets, membersByName],
  );

  const workstreamFilteredTickets = useMemo(() => {
    if (!activeFilterGroup) return allTickets;
    return allTickets.filter((ticket) => {
      if (ticket.targetAgent && activeFilterGroup.agentSetLower.has(ticket.targetAgent.toLowerCase())) {
        return true;
      }
      if (!ticket.task) {
        return ticket.replies.some(
          (reply) =>
            activeFilterGroup.agentSetLower.has(reply.agent.toLowerCase()) ||
            activeGroupMentionPatterns.some((re) => re.test(reply.text)),
        );
      }
      return ticket.replies.some((reply) => activeFilterGroup.agentSetLower.has(reply.agent.toLowerCase()));
    });
  }, [activeFilterGroup, activeGroupMentionPatterns, allTickets]);

  const waterfall = useMemo(
    () => computeSwarmWaterfall(workstreamFilteredTickets, membersByName),
    [membersByName, workstreamFilteredTickets],
  );

  const agentFilteredTickets = useMemo(() => {
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = selectedAgent
      ? workstreamFilteredTickets.filter((ticket) => {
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
      : workstreamFilteredTickets;
    return filtered.map((ticket) => ({
      ticket,
      status: classifyBoardTicketStatus(ticket, membersByName),
    }));
  }, [membersByName, selectedAgent, workstreamFilteredTickets]);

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

  const showFeedDateDividers = useMemo(
    () => hasMultipleDates(visibleFeedMessages.map((m) => m.time)),
    [visibleFeedMessages],
  );

  const showTicketDateDividers = useMemo(
    () => hasMultipleDates(visibleTickets.map(({ ticket }) => (ticket.task ?? ticket.replies[0])?.time ?? null)),
    [visibleTickets],
  );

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
  const planGroupsCount = filterGroups.length;
  const lightboxShot = lightboxIndex !== null ? screenshots[lightboxIndex] ?? null : null;
  const lightboxLoaded =
    lightboxShot !== null ? screenshotCacheRef.current.get(`${threadId}:${lightboxShot.id}`) : undefined;
  void screenshotVersion;

  let lastDateKey: string | null = null;

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Slim Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <SwarmGlyph className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <h2 className="truncate text-xs font-semibold text-foreground">
              {data.title ?? "Swarm Board"}
            </h2>
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {headerSummary}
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
      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {/* Compact Goal, Progress, Interactive Plan Chips, and Collapsible Waves Waterfall */}
        {(data.plan || data.headline || data.workstreams.length > 0 || progress.total > 0 || waterfall !== null) && (
          <section className="rounded-md border border-border bg-card px-2.5 py-2">
            {(data.plan?.goalTitle ?? data.headline ?? (progress.total > 0 ? "Swarm progress" : null)) && (
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  {(data.plan?.goalTitle ?? data.headline) && (
                    <div className="truncate text-xs font-semibold text-foreground">
                      {data.plan?.goalTitle ?? data.headline}
                    </div>
                  )}
                  {data.plan?.goalLine && (
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{data.plan.goalLine}</p>
                  )}
                  {data.plan?.goalTitle && data.headline && data.headline !== data.plan.goalTitle && (
                    <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{data.headline}</p>
                  )}
                </div>
                {progress.total > 0 && (
                  <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                    {progress.done}/{progress.total} done ({progress.percent}%)
                  </span>
                )}
              </div>
            )}
            {progress.total > 0 && (
              <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    progress.done >= progress.total ? "bg-emerald-500" : "bg-amber-500"
                  }`}
                  style={{ width: `${progress.percent}%` }}
                />
              </div>
            )}
            {(planGroupsCount > 0 || waterfall !== null) && (
              <div className="mt-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {planGroupsCount > 0 && (
                    <button
                      type="button"
                      aria-expanded={planExpanded}
                      onClick={() => setPlanExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <span>{planExpanded ? "▾" : "▸"}</span>
                      <span>Plan ({planGroupsCount})</span>
                    </button>
                  )}
                  {waterfall !== null && (
                    <button
                      type="button"
                      aria-expanded={wavesExpanded}
                      onClick={() => setWavesExpanded((prev) => !prev)}
                      className={`inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10px] font-medium transition-colors ${
                        wavesExpanded
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      <span>{wavesExpanded ? "▾" : "▸"}</span>
                      <span>Waves</span>
                    </button>
                  )}
                  {!planExpanded &&
                    data.plan?.threads.map((group) => {
                      const filterGroup = filterGroups.find((fg) => fg.id === `plan:${group.id}`);
                      const isSelectedGroup = selectedWorkstreamId === `plan:${group.id}`;
                      const gp = computePlanThreadProgress(group, allTickets, membersByName);
                      const isDone = gp.total > 0 && gp.done >= gp.total;
                      return (
                        <button
                          key={group.id}
                          type="button"
                          aria-pressed={isSelectedGroup}
                          onClick={() => {
                            if (filterGroup) handleToggleWorkstream(filterGroup);
                          }}
                          className={`inline-flex max-w-[220px] items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                            isSelectedGroup
                              ? "border-foreground/50 bg-accent font-medium text-foreground ring-1 ring-foreground/20"
                              : isDone
                                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400"
                                : "border-border/80 bg-background/70 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                          }`}
                          title={
                            group.goal
                              ? `Filter by ${group.title} · ${group.goal}`
                              : `Filter by ${group.title}`
                          }
                        >
                          <span className="truncate">{group.title}</span>
                          {gp.total > 0 && (
                            <span className="shrink-0 font-mono text-[9.5px] opacity-85">
                              {gp.done}/{gp.total}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  {!planExpanded &&
                    data.workstreams.map((ws) => {
                      const filterGroup = filterGroups.find((fg) => fg.id === `ws:${ws.id}`);
                      const isSelectedGroup = selectedWorkstreamId === `ws:${ws.id}`;
                      return (
                        <button
                          key={ws.id}
                          type="button"
                          aria-pressed={isSelectedGroup}
                          onClick={() => {
                            if (filterGroup) handleToggleWorkstream(filterGroup);
                          }}
                          className={`inline-flex max-w-[200px] items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors ${
                            isSelectedGroup
                              ? "border-foreground/50 bg-accent font-medium text-foreground ring-1 ring-foreground/20"
                              : workstreamStateTone(ws.state)
                          }`}
                          title={ws.note ? `Filter by ${ws.title} · ${ws.note}` : `Filter by ${ws.title}`}
                        >
                          <span className="truncate">{ws.title}</span>
                        </button>
                      );
                    })}
                </div>
                {wavesExpanded && waterfall !== null && (
                  <SwarmWaterfallStrip
                    waterfall={waterfall}
                    selectedAgent={selectedAgent}
                    onSelectAgent={handleSelectAgent}
                  />
                )}
                {planExpanded && (
                  <div className="mt-1.5 space-y-1.5">
                    {data.plan?.threads.map((group) => {
                      const filterGroup = filterGroups.find((fg) => fg.id === `plan:${group.id}`);
                      const isSelectedGroup = selectedWorkstreamId === `plan:${group.id}`;
                      const gp = computePlanThreadProgress(group, allTickets, membersByName);
                      return (
                        <div
                          key={group.id}
                          className={`rounded border px-2 py-1.5 transition-colors ${
                            isSelectedGroup
                              ? "border-foreground/45 bg-accent/40"
                              : "border-border/70 bg-background/60"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              aria-pressed={isSelectedGroup}
                              onClick={() => {
                                if (filterGroup) handleToggleWorkstream(filterGroup);
                              }}
                              className="truncate text-left text-[11px] font-medium text-foreground hover:underline"
                              title="Filter workers and board to this workstream"
                            >
                              {group.title}
                            </button>
                            {gp.total > 0 && (
                              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                                {gp.done}/{gp.total}
                              </span>
                            )}
                          </div>
                          {group.goal && (
                            <div className="mt-0.5 text-[11px] text-muted-foreground">{group.goal}</div>
                          )}
                          {group.tasks.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {group.tasks.map((taskAgent) => {
                                const taskMember = membersByName.get(taskAgent);
                                const taskState = taskMember
                                  ? resolveSwarmMemberDisplayState(taskMember, allTickets)
                                  : null;
                                const isSel = selectedAgent === taskAgent;
                                return (
                                  <button
                                    key={taskAgent}
                                    type="button"
                                    aria-pressed={isSel}
                                    onClick={() => handleSelectAgent(isSel ? null : taskAgent)}
                                    className={`inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-left text-[10px] transition-colors ${
                                      isSel
                                        ? "border-foreground/40 bg-accent text-foreground"
                                        : "border-transparent bg-muted text-muted-foreground hover:border-border hover:text-foreground"
                                    }`}
                                    title={data.plan?.tasks[taskAgent]}
                                  >
                                    {taskState && (
                                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(taskState)}`} />
                                    )}
                                    <span className="shrink-0 font-medium text-foreground">@{taskAgent}</span>
                                    {data.plan?.tasks[taskAgent] && (
                                      <span className="truncate">· {data.plan.tasks[taskAgent]}</span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {data.workstreams.map((ws) => {
                      const filterGroup = filterGroups.find((fg) => fg.id === `ws:${ws.id}`);
                      const isSelectedGroup = selectedWorkstreamId === `ws:${ws.id}`;
                      return (
                        <div
                          key={ws.id}
                          className={`rounded border px-2 py-1.5 transition-colors ${
                            isSelectedGroup
                              ? "border-foreground/45 bg-accent/40"
                              : "border-border/70 bg-background/60"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <button
                              type="button"
                              aria-pressed={isSelectedGroup}
                              onClick={() => {
                                if (filterGroup) handleToggleWorkstream(filterGroup);
                              }}
                              className="truncate text-left text-[11px] font-medium text-foreground hover:underline"
                            >
                              {ws.title}
                            </button>
                            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${workstreamStateTone(ws.state)}`}>
                              {ws.state}
                            </span>
                          </div>
                          {ws.note && <div className="mt-0.5 text-[11px] text-muted-foreground">{ws.note}</div>}
                          {ws.owners.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {ws.owners.map((owner) => {
                                const ownerMember = membersByName.get(owner);
                                const ownerState = ownerMember
                                  ? resolveSwarmMemberDisplayState(ownerMember, allTickets)
                                  : null;
                                const isSel = selectedAgent === owner;
                                return (
                                  <button
                                    key={owner}
                                    type="button"
                                    aria-pressed={isSel}
                                    onClick={() => handleSelectAgent(isSel ? null : owner)}
                                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                                      isSel
                                        ? "bg-accent font-medium text-foreground"
                                        : "bg-muted text-muted-foreground hover:text-foreground"
                                    }`}
                                  >
                                    {ownerState && (
                                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(ownerState)}`} />
                                    )}
                                    <span>@{owner}</span>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Collapsible Workers Grid + Compact Coordinator Bar */}
        {data.members.length > 0 && (
          <section className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <button
                type="button"
                aria-expanded={workersExpanded}
                onClick={() => setWorkersExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 transition-colors hover:bg-accent hover:text-foreground"
              >
                <span>{workersExpanded ? "▾" : "▸"}</span>
                <span>
                  {allWorkerMembers.length > 0
                    ? activeFilterGroup
                      ? `Workers (${filteredWorkerMembers.length}/${allWorkerMembers.length})`
                      : `Workers (${allWorkerMembers.length})`
                    : `Roster (${data.members.length})`}
                </span>
              </button>
              {(selectedAgent || activeFilterGroup) && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedAgent(null);
                    setSelectedWorkstreamId(null);
                  }}
                  className="text-[11px] text-foreground underline underline-offset-2"
                >
                  Clear filter
                  {selectedAgent
                    ? ` (@${selectedAgent})`
                    : activeFilterGroup
                      ? ` (${activeFilterGroup.title})`
                      : ""}
                </button>
              )}
            </div>

            {workersExpanded && (
              <div className="space-y-1.5">
                {coordinatorMember && !activeFilterGroup && (() => {
                  const isSelected = selectedAgent === coordinatorMember.name;
                  const state = resolveSwarmMemberState(coordinatorMember);
                  const statusLabel = formatMemberStatusLabel(coordinatorMember);
                  const shortModel = shortModelName(coordinatorMember.model);
                  const stepsText = formatStepCount(coordinatorMember.steps);
                  return (
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => handleSelectAgent(isSelected ? null : coordinatorMember.name)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                        isSelected
                          ? "border-foreground/45 bg-accent text-foreground"
                          : state === "error"
                            ? "border-destructive/45 bg-destructive/10 text-foreground hover:bg-destructive/15"
                            : "border-border bg-card/80 text-foreground hover:bg-accent/50"
                      } ${coordinatorMember.killed ? "opacity-60" : ""}`}
                      title={[
                        `${coordinatorMember.name} (${coordinatorMember.role})`,
                        `status: ${statusLabel}`,
                        coordinatorMember.activity ? `activity: ${coordinatorMember.activity}` : null,
                        coordinatorMember.steps !== null ? `steps: ${coordinatorMember.steps}` : null,
                        coordinatorMember.lastError ? `error: ${coordinatorMember.lastError}` : null,
                        coordinatorMember.model ? `model: ${coordinatorMember.model}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(state)}`} />
                        <span className="shrink-0 font-medium">@{coordinatorMember.name}</span>
                        <span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[9.5px] text-muted-foreground">
                          coord
                        </span>
                        <span
                          className={`truncate text-[10.5px] ${
                            coordinatorMember.lastError ? "text-destructive" : "text-muted-foreground"
                          }`}
                        >
                          {coordinatorMember.lastError ?? coordinatorMember.activity ?? statusLabel}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
                        {shortModel && <span>{shortModel}</span>}
                        {stepsText && !coordinatorMember.killed && (
                          <span className="font-mono">{stepsText} steps</span>
                        )}
                      </div>
                    </button>
                  );
                })()}

                {workerPartition.primary.length > 0 && (
                  <div
                    className="grid gap-1.5"
                    style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}
                  >
                    {workerPartition.primary.map((member) => (
                      <SwarmWorkerCard
                        key={member.name}
                        member={member}
                        allTickets={allTickets}
                        postCount={postCounts.get(member.name.toLowerCase()) ?? 0}
                        isSelected={selectedAgent === member.name}
                        onSelect={() => handleSelectAgent(selectedAgent === member.name ? null : member.name)}
                      />
                    ))}
                  </div>
                )}

                {workerPartition.archived.length > 0 && (
                  <div className="space-y-1.5">
                    <button
                      type="button"
                      aria-expanded={archiveExpanded}
                      onClick={() => setArchiveExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <span>{archiveExpanded ? "▾" : "▸"}</span>
                      <span>Archive (+{workerPartition.archived.length})</span>
                    </button>
                    {archiveExpanded && (
                      <div
                        className="grid gap-1.5"
                        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))" }}
                      >
                        {workerPartition.archived.map((member) => (
                          <SwarmWorkerCard
                            key={member.name}
                            member={member}
                            allTickets={allTickets}
                            postCount={postCounts.get(member.name.toLowerCase()) ?? 0}
                            isSelected={selectedAgent === member.name}
                            onSelect={() => handleSelectAgent(selectedAgent === member.name ? null : member.name)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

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
            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-medium text-muted-foreground">
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex rounded border border-border bg-card p-0.5 text-[10px] font-normal">
                  <button
                    type="button"
                    aria-pressed={boardMode === "tasks"}
                    onClick={() => setBoardMode("tasks")}
                    className={`rounded px-1.5 py-0.5 transition-colors ${
                      boardMode === "tasks"
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Tasks ({ticketCounts.all})
                  </button>
                  <button
                    type="button"
                    aria-pressed={boardMode === "feed"}
                    onClick={() => setBoardMode("feed")}
                    className={`rounded px-1.5 py-0.5 transition-colors ${
                      boardMode === "feed"
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Feed ({visibleFeedMessages.length})
                  </button>
                </div>
                {activeFilterGroup && (
                  <button
                    type="button"
                    onClick={() => setSelectedWorkstreamId(null)}
                    className="inline-flex max-w-[180px] items-center gap-1 rounded-full border border-border bg-accent px-1.5 py-0.5 text-[10px] font-normal text-foreground hover:bg-muted"
                    title="Clear workstream filter"
                  >
                    <span className="truncate">{activeFilterGroup.title}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
                {selectedAgent && (
                  <button
                    type="button"
                    onClick={() => setSelectedAgent(null)}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-accent px-1.5 py-0.5 text-[10px] font-normal text-foreground hover:bg-muted"
                    title="Clear agent filter"
                  >
                    <span>@{selectedAgent}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
                {data.truncated && (
                  <span className="text-[10px] font-normal">
                    (latest {data.messages.length}/{data.totalMessages})
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {boardMode === "tasks" && (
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
                )}
                <button
                  type="button"
                  onClick={() =>
                    setExpandAllSignal((prev) => ({ epoch: prev.epoch + 1, expanded: !prev.expanded }))
                  }
                  className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  title={expandAllSignal.expanded ? "Collapse all posts" : "Expand all posts"}
                >
                  {expandAllSignal.expanded ? "Collapse all" : "Expand all"}
                </button>
                <button
                  type="button"
                  onClick={() => setNewestFirst((prev) => !prev)}
                  className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  title={newestFirst ? "Sorted newest first (click for oldest first)" : "Sorted oldest first (click for newest first)"}
                >
                  {newestFirst ? "Newest ↓" : "Oldest ↑"}
                </button>
              </div>
            </div>

            {boardMode === "feed" ? (
              visibleFeedMessages.length === 0 ? (
                <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                  {selectedAgent
                    ? `No posts involving @${selectedAgent} yet.`
                    : activeFilterGroup
                      ? `No posts in ${activeFilterGroup.title} yet.`
                      : "No board posts yet."}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {visibleFeedMessages.map((msg, idx) => {
                    const dateKey = extractMessageDateKey(msg.time);
                    const showDivider = showFeedDateDividers && dateKey !== null && dateKey !== lastDateKey;
                    if (dateKey !== null) lastDateKey = dateKey;
                    return (
                      <div key={`${msg.seq}-${msg.agent}-${idx}`} className="space-y-1.5">
                        {showDivider && (
                          <div className="flex items-center gap-2 py-0.5 text-[10px] text-muted-foreground">
                            <span className="h-px flex-1 bg-border/70" />
                            <span>{formatDateDividerLabel(dateKey)}</span>
                            <span className="h-px flex-1 bg-border/70" />
                          </div>
                        )}
                        <SwarmFeedMessageCard
                          msg={msg}
                          knownNames={knownNames}
                          selectedAgent={selectedAgent}
                          onSelectAgent={handleSelectAgent}
                          expandAllSignal={expandAllSignal}
                        />
                      </div>
                    );
                  })}
                </div>
              )
            ) : visibleTickets.length === 0 ? (
              <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                {selectedAgent
                  ? `No tickets involving @${selectedAgent} yet.`
                  : activeFilterGroup
                    ? `No tickets in ${activeFilterGroup.title}.`
                    : ticketFilter !== "all"
                      ? `No ${ticketFilter} tickets.`
                      : "No board posts yet."}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleTickets.map(({ ticket, status }, idx) => {
                  const leadMsg = ticket.task ?? ticket.replies[0] ?? null;
                  const dateKey = leadMsg ? extractMessageDateKey(leadMsg.time) : null;
                  const showDivider = showTicketDateDividers && dateKey !== null && dateKey !== lastDateKey;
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
                        knownNames={knownNames}
                        selectedAgent={selectedAgent}
                        onSelectAgent={handleSelectAgent}
                        expandAllSignal={expandAllSignal}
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
  const summaryText = useMemo(() => {
    if (!data?.exists) return null;
    const tickets = buildBoardTickets(data.messages, data.members);
    return formatSwarmHeaderSummary({
      members: data.members,
      tickets,
      totalMessages: data.totalMessages,
      screenshotCount: data.screenshots.length,
    });
  }, [data]);

  if (!data?.exists || !summaryText) return null;

  const live = isSwarmLive(data);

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
        · {summaryText}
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

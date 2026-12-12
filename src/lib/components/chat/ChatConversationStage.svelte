<script lang="ts">
  import { getAgentPreferences } from "$lib/stores/agent-settings-cache.svelte";
  import type { SessionStore } from "$lib/stores/session-store.svelte";
  import type { UserSettings } from "$lib/types";
  import type { ProcessVisibility } from "$lib/utils/process-visibility";
  import type XTerminal from "$lib/components/XTerminal.svelte";
  import Icon from "$lib/components/Icon.svelte";
  import type {
    TimelineVm,
    SessionVm,
    LoadingVm,
    ThinkingVm,
    ForkVm,
    StageHandlers,
  } from "./conversation-stage-types";
  import ChatWelcomeScreen from "$lib/components/ChatWelcomeScreen.svelte";
  import ChatForkedBanner from "$lib/components/ChatForkedBanner.svelte";
  import ChatNotificationBanner from "$lib/components/ChatNotificationBanner.svelte";
  import ChatTimelineEntries from "$lib/components/chat/ChatTimelineEntries.svelte";
  import ChatOutputWorkingHint from "$lib/components/ChatOutputWorkingHint.svelte";
  import ChatRewindMarkers from "$lib/components/ChatRewindMarkers.svelte";
  import ChatUsageAnnotation from "$lib/components/ChatUsageAnnotation.svelte";
  import TeamRunCard from "$lib/components/TeamRunCard.svelte";
  import HookReviewCard from "$lib/components/HookReviewCard.svelte";
  import ChatAssistantLiveTurn from "$lib/components/chat/ChatAssistantLiveTurn.svelte";
  import ChatForkOverlay from "$lib/components/ChatForkOverlay.svelte";
  import RecoveringBanner from "$lib/components/RecoveringBanner.svelte";
  import ElicitationDialog from "$lib/components/ElicitationDialog.svelte";
  import ForwardToSessionDialog from "./ForwardToSessionDialog.svelte";
  import { showToast as _showToast } from "$lib/stores/toast-store.svelte";
  import { dbgWarn } from "$lib/utils/debug";
  import * as api from "$lib/api";
  import ChatInitHint from "$lib/components/ChatInitHint.svelte";
  import ChatHeroMeta from "$lib/components/ChatHeroMeta.svelte";
  import XTerminalComponent from "$lib/components/XTerminal.svelte";
  import { timelineHasHiddenRoutineWorkRunning } from "$lib/utils/process-visibility";
  import { APP_LOGO_URL } from "$lib/utils/brand-assets";
  import { fade, scale } from "svelte/transition";
  import { t as tFn } from "$lib/i18n/index.svelte";
  import Spinner from "$lib/components/Spinner.svelte";
  import {
    agentToRuntimeId,
    mergeRuntimeAvailability,
    runtimeIdToAgent,
    type ResolvedRuntime,
    type SupportedRuntimeId,
  } from "$lib/runtime";
  import { runtimeHubStore } from "$lib/stores/runtime-hub-store.svelte";
  // [R1-B] Runtime picker selection lives in a dedicated store so it
  // survives ChatConversationStage remount and effect re-runs. Local
  // $state previously raced with `loadRuntimeAvailability` and produced
  // a visible reset on every welcome→run→welcome cycle.
  import { runtimePickerStore } from "$lib/stores/runtime-picker-store.svelte";
  import { browser } from "$app/environment";

  const t = tFn;

  const reduceMotion =
    browser && typeof window !== "undefined"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
  const sessionLoadingFade = { duration: reduceMotion ? 0 : 120 };
  const welcomeFade = { duration: reduceMotion ? 0 : 220 };

  let {
    store,
    settings,
    processVisibility,
    // Grouped view models
    timelineVm,
    sessionVm,
    loadingVm,
    thinkingVm,
    forkVm,
    handlers,
    // Bindable state (not groupable into VMs)
    thinkingExpanded = $bindable(false),
    // Refs
    xtermRef = $bindable<XTerminal | undefined>(),
    chatAreaRef = $bindable<HTMLDivElement | undefined>(),
    // Local UI state
    showChatScrollHint,
    isChatAutoScroll: _isChatAutoScroll = true,
    readingHistory = false,
    // Snippets
    heroMetaFooter,
  }: {
    store: SessionStore;
    settings: UserSettings | null;
    processVisibility: ProcessVisibility;
    timelineVm: TimelineVm;
    sessionVm: SessionVm;
    loadingVm: LoadingVm;
    thinkingVm: ThinkingVm;
    forkVm: ForkVm;
    handlers: StageHandlers;
    thinkingExpanded?: boolean;
    xtermRef?: XTerminal;
    chatAreaRef?: HTMLDivElement;
    showChatScrollHint: boolean;
    /** When false, disable content-visibility and enable overflow anchoring for stable history scroll. */
    isChatAutoScroll?: boolean;
    readingHistory?: boolean;
    heroMetaFooter: import("svelte").Snippet;
  } = $props();

  // Destructure VMs so template references stay flat (no behavior change).
  const {
    visibleTimeline,
    filteredTimeline,
    toolNamesInTimeline: _toolNamesInTimeline,
    toolFilter: _toolFilter,
    setToolFilter: _setToolFilter,
    renderLimit,
    timelineIdIndex,
    lastClearSepId,
    latestPlanToolId,
    batchGroups,
    toolBursts,
    burstCollapse,
    lastAssistantIdx,
    usageAnnotations,
    lastTurnUsage,
    claudeTurnStarts,
    showPermissionPanel,
    fetchToolResult,
    topSentinelRef: _topSentinelRef,
    setTopSentinel,
    permissionCoordinator,
  } = $derived(timelineVm);

  const {
    welcomeVisible,
    lastContinuableRun,
    authOverview,
    localProxyStatuses,
    showInitHint,
    cliVersionInfo,
    channelLatest,
    remoteHosts,
    availableWorkspaces,
    selectedCwd,
  } = $derived(sessionVm);

  const {
    routeRunLoadFailed,
    routeRunPending,
    runId,
    notificationVisible,
    latestNotification,
    rewindMarkers,
    activeTeamRuns,
  } = $derived(loadingVm);

  const sessionLoading = $derived(
    routeRunPending || (store.phase === "loading" && store.timeline.length === 0 && !!runId),
  );
  const conversationSurfaceKey = $derived(runId || store.run?.id || "empty");

  const { thinkingElapsed, thinkingVisible, spinnerVerb, processingSlashCmd, approving, sending } =
    $derived(thinkingVm);

  /** Live assistant content stream (thinking panel may still show above). */
  const liveStreamingVisible = $derived(store.streamingText.trim().length > 0);

  /** Single live-turn shell: avatar stays mounted for the whole in-flight turn. */
  const liveTurnVisible = $derived(
    store.isActivelyRunning &&
      (store.isThinking || liveStreamingVisible || !!store.thinkingText || !!processingSlashCmd),
  );

  const liveTurnWaiting = $derived(
    thinkingVisible && !store.thinkingText && !liveStreamingVisible && !processingSlashCmd,
  );

  const { forkOverlay, forkElapsed, resuming } = $derived(forkVm);

  const {
    goto,
    sendMessage,
    fillPrompt,
    handleAuthModeChange,
    handlePlatformChange,
    handleRewindToMessage,
    handleToolAnswer,
    handleToolApprove,
    handlePermissionRespond,
    handleExitPlanClearContext,
    handleExitPlanBypass,
    getPlanContentForExitPlan,
    openPreviewForPath,
    handleHookCallbackRespond,
    handleElicitationRespond,
    handleChatScroll,
    handleChatWheel,
    scrollChatToBottom,
    handleTermResize,
    handleTermReady,
    handleForkCancel,
    handleForkRetry,
    dismissInitHint,
    loadRunProgressive,
    setLastTarget,
  } = $derived(handlers);

  function topSentinelMount(el: HTMLDivElement) {
    setTopSentinel(el);
    return { destroy: () => setTopSentinel(null) };
  }

  // ── Runtime picker (v1.0.9 registry) ──
  // [R1-B] selectedRuntime/userPickedRuntime moved to runtimePickerStore
  // so the user's pick survives effect re-runs and component remounts.
  let runtimes = $state<ResolvedRuntime[]>(mergeRuntimeAvailability({}));
  let runtimesLoading = $state(false);

  function selectRuntime(runtimeId: SupportedRuntimeId) {
    const agent = runtimeIdToAgent(runtimeId);
    if (store.agent !== agent) {
      store.agent = agent;
      store.model = getAgentPreferences(agent)?.model ?? "";
    }
  }

  async function loadRuntimeAvailability() {
    runtimesLoading = true;
    try {
      runtimeHubStore.init();
      await runtimeHubStore.refresh();
      if (!welcomeVisible || store.run || store.isLoading) return;
      runtimes = runtimeHubStore.runtimes;
      if (runtimePickerStore.userPicked) {
        // Preserve the user's manual pick; still reconcile `store.agent` so
        // any pre-mount state stays consistent with the selection.
        selectRuntime(runtimePickerStore.selected);
        return;
      }
      const configured = agentToRuntimeId(settings?.default_agent ?? "");
      const active = agentToRuntimeId(store.agent);
      const preferred = configured ?? runtimeHubStore.defaultRuntime ?? active ?? "claude";
      const next =
        runtimes.find((runtime) => runtime.id === preferred && runtime.selectable)?.id ??
        runtimeHubStore.defaultRuntime;
      runtimePickerStore.applyDefault(next);
      selectRuntime(next);
    } catch {
      runtimes = mergeRuntimeAvailability({});
    } finally {
      runtimesLoading = false;
    }
  }

  $effect(() => {
    if (!welcomeVisible) return;
    // Defer the CLI probe one frame so the cached runtimes list (already
    // populated by mergeRuntimeAvailability) gets first paint. Without
    // this, the welcome screen blocks its own first frame on the probe
    // round-trip and feels sluggish when navigation lands here.
    const raf = requestAnimationFrame(() => {
      void loadRuntimeAvailability();
    });
    return () => cancelAnimationFrame(raf);
  });

  function handleRuntimeChange(runtimeId: SupportedRuntimeId) {
    runtimePickerStore.select(runtimeId);
    selectRuntime(runtimeId);
  }

  function applyRuntimeBeforeSend(runtimeId: SupportedRuntimeId) {
    runtimePickerStore.select(runtimeId);
    selectRuntime(runtimeId);
  }

  // ── Text selection toolbar ──
  let selectionText = $state("");
  let selectionX = $state(0);
  let selectionY = $state(0);
  let showSelectionToolbar = $state(false);
  let showForwardDialog = $state(false);
  let pendingForwardText = $state("");

  $effect(() => {
    function handleSelectionChange() {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!text || text.length < 2) {
        showSelectionToolbar = false;
        return;
      }
      const anchorNode = sel?.anchorNode;
      if (!anchorNode) {
        showSelectionToolbar = false;
        return;
      }
      const container = document.querySelector("[data-conversation-root]");
      if (!container?.contains(anchorNode)) {
        showSelectionToolbar = false;
        return;
      }
      const range = sel?.getRangeAt(0);
      if (!range) return;
      const rect = range.getBoundingClientRect();
      selectionText = text;
      selectionX = rect.left + rect.width / 2;
      selectionY = rect.top + window.scrollY - 8;
      showSelectionToolbar = true;
    }

    document.addEventListener("selectionchange", handleSelectionChange);
    return () => document.removeEventListener("selectionchange", handleSelectionChange);
  });

  function copySelection() {
    navigator.clipboard.writeText(selectionText);
    showSelectionToolbar = false;
    window.getSelection()?.removeAllRanges();
  }

  function forwardSelection() {
    // Stash the text + close the floating toolbar; the actual pick happens
    // inside ForwardToSessionDialog. Don't fill the input — forwarding goes
    // to a different run, not the current one.
    pendingForwardText = selectionText;
    showSelectionToolbar = false;
    window.getSelection()?.removeAllRanges();
    showForwardDialog = true;
  }

  async function forwardToRun(targetRunId: string) {
    const text = pendingForwardText;
    pendingForwardText = "";
    if (!text) return;
    try {
      // Reuse send_chat_message — it appends the text as a user prompt to
      // the target run (pipe_exec path) and spawns the agent. Run id is
      // decoupled from the current session, so cross-run forwarding works.
      await api.sendChatMessage(targetRunId, text);
      _showToast(t("chat_forwardSent"));
      handlers.goto(`/chat?run=${targetRunId}`, { replaceState: true });
    } catch (e) {
      dbgWarn("forward", "send failed", e);
      _showToast(t("chat_forwardFailed"), "error");
    }
  }
</script>

<div class="chat-conversation-stage relative flex flex-1 min-h-0 overflow-hidden">
  <div class="absolute inset-0 min-h-0 overflow-hidden">
    {#if !store.run || store.useChatTimeline}
      <!-- API mode: chat messages -->
      <div
        class="chat-messages-scroll h-full overflow-y-auto relative z-0"
        style:overflow-anchor={readingHistory ? "auto" : "none"}
        bind:this={chatAreaRef}
        onscroll={handleChatScroll}
        onwheel={handleChatWheel}
      >
        {#if welcomeVisible}
          <div in:fade={welcomeFade} out:fade={sessionLoadingFade}>
            <ChatWelcomeScreen
              {lastContinuableRun}
              onContinueSession={(id) => goto(`/chat?run=${id}&resume=continue`)}
              onQuickAnalyze={(mode, runtimeId) => {
                applyRuntimeBeforeSend(runtimeId);
                sendMessage(t("chat_quickAnalyzePrompt"), [], mode);
              }}
              onQuickFix={() => fillPrompt(t("chat_quickFixPrompt"))}
              onQuickDaily={(mode, runtimeId) => {
                applyRuntimeBeforeSend(runtimeId);
                sendMessage(t("chat_quickDailyPrompt"), [], mode);
              }}
              onGotoSchedule={() => goto("/scheduled-tasks")}
              {authOverview}
              authSourceLabel={store.authSourceLabel}
              authSourceCategory={store.authSourceCategory}
              apiKeySource={store.apiKeySource}
              authMode={store.authMode}
              platformCredentials={settings?.platform_credentials ?? []}
              platformId={store.platformId ?? "anthropic"}
              onAuthModeChange={handleAuthModeChange}
              onPlatformChange={handlePlatformChange}
              {localProxyStatuses}
              {availableWorkspaces}
              {selectedCwd}
              onCwdChange={handlers.onCwdChange}
              onAddWorkspace={handlers.onAddWorkspace}
              {runtimes}
              {runtimesLoading}
              selectedRuntime={runtimePickerStore.selected}
              onRuntimeChange={handleRuntimeChange}
              onManageRuntimes={() => goto("/settings?tab=runtimes")}
            >
              {#snippet initHint()}
                <ChatInitHint
                  visible={showInitHint}
                  onRunInit={() => sendMessage("/init", [])}
                  onDismiss={dismissInitHint}
                />
              {/snippet}
              {#snippet heroMeta()}
                <ChatHeroMeta
                  {cliVersionInfo}
                  {channelLatest}
                  {remoteHosts}
                  currentRemoteHostName={store.remoteHostName}
                  onTargetChange={(hostName) => {
                    store.remoteHostName = hostName;
                    setLastTarget(hostName);
                  }}
                  onNavigate={goto}
                />
              {/snippet}
            </ChatWelcomeScreen>
          </div>
        {:else if routeRunLoadFailed}
          <div class="flex h-full flex-col items-center justify-center gap-3 px-4">
            <p class="text-sm text-destructive">{t("chat_sessionLoadFailed")}</p>
            <p class="text-xs text-muted-foreground max-w-md text-center break-words">
              {store.error}
            </p>
            <button
              type="button"
              class="rounded-lg border border-border bg-muted px-4 py-2 text-sm hover:bg-accent transition-colors"
              onclick={() => loadRunProgressive(runId, xtermRef)}
            >
              {t("common_retry")}
            </button>
          </div>
        {:else}
          {#key conversationSurfaceKey}
            {#if sessionLoading}
              <div
                class="flex h-full flex-col items-center justify-center gap-3"
                in:fade={sessionLoadingFade}
                out:fade={sessionLoadingFade}
              >
                <Spinner size="md" class="border-muted-foreground/30" />
                <p class="text-xs text-muted-foreground">{t("chat_loadingSession")}</p>
              </div>
            {:else}
              <div data-conversation-root>
                {#if store.run?.parent_run_id}
                  <ChatForkedBanner
                    onViewParent={() => goto(`/chat?run=${store.run!.parent_run_id}`)}
                  />
                {/if}
                {#if notificationVisible && latestNotification}
                  <ChatNotificationBanner
                    taskId={latestNotification.task_id}
                    status={latestNotification.status}
                    onDismiss={handlers.dismissTaskNotificationBanner}
                  />
                {/if}
                {#if filteredTimeline.length - renderLimit > 0}
                  <div use:topSentinelMount aria-hidden="true" class="h-px w-full"></div>
                {/if}
                <ChatTimelineEntries
                  contentVisibilityEnabled={!readingHistory}
                  {visibleTimeline}
                  {store}
                  {burstCollapse}
                  {toolBursts}
                  {lastClearSepId}
                  {timelineIdIndex}
                  {batchGroups}
                  {processVisibility}
                  {usageAnnotations}
                  {settings}
                  {lastAssistantIdx}
                  {claudeTurnStarts}
                  {latestPlanToolId}
                  {showPermissionPanel}
                  {permissionCoordinator}
                  {fetchToolResult}
                  {handleRewindToMessage}
                  {handleToolAnswer}
                  {handleToolApprove}
                  {handlePermissionRespond}
                  {handleExitPlanClearContext}
                  {handleExitPlanBypass}
                  {getPlanContentForExitPlan}
                  {openPreviewForPath}
                  toggleBurst={burstCollapse.toggleBurst}
                />

                {#if processVisibility === "output" && store.isRunning && timelineHasHiddenRoutineWorkRunning(store.timeline)}
                  <ChatOutputWorkingHint />
                {/if}

                <ChatRewindMarkers markers={rewindMarkers} />

                {#if lastTurnUsage && !store.isRunning && settings?.show_token_usage_report !== false}
                  <ChatUsageAnnotation usage={lastTurnUsage} />
                {/if}

                {#each activeTeamRuns as teamRun (teamRun.id)}
                  <div class="w-full py-2">
                    <div class="chat-content-width pl-7">
                      <TeamRunCard {teamRun} />
                    </div>
                  </div>
                {/each}

                {#each store.hookEvents.filter((h) => h.status === "hook_pending") as hookEvent (hookEvent.request_id)}
                  <div class="w-full py-1">
                    <div class="chat-content-width pl-7" data-export-exclude>
                      <HookReviewCard {hookEvent} onRespond={handleHookCallbackRespond} />
                    </div>
                  </div>
                {/each}

                {#if store.hasElicitation && store.sessionAlive}
                  <div class="w-full py-1">
                    <div class="chat-content-width pl-7" data-export-exclude>
                      <ElicitationDialog
                        elicitations={store.pendingElicitations}
                        onRespond={handleElicitationRespond}
                      />
                    </div>
                  </div>
                {/if}

                {#if liveTurnVisible}
                  <ChatAssistantLiveTurn
                    agent={store.agent}
                    platformId={store.platformId ?? undefined}
                    model={store.run?.model ?? store.model}
                    elapsed={thinkingElapsed}
                    activeToolName={store.activeToolName}
                    thinkingDurationSec={store.thinkingEndMs ? store.thinkingDurationSec : null}
                    {approving}
                    {sending}
                    {spinnerVerb}
                    {processingSlashCmd}
                    thinkingText={store.thinkingText}
                    {thinkingExpanded}
                    onToggleThinkingExpand={() => (thinkingExpanded = !thinkingExpanded)}
                    streamingText={store.streamingText}
                    showStreaming={liveStreamingVisible}
                    showWaiting={liveTurnWaiting}
                  />
                {/if}
                <div class="chat-scroll-anchor h-px w-full shrink-0" aria-hidden="true"></div>
              </div>
            {/if}
          {/key}
        {/if}
      </div>
      {#if showChatScrollHint}
        <button
          type="button"
          transition:fade={{ duration: 150 }}
          class="absolute bottom-[calc(var(--chat-input-dock-offset,6.5rem)+0.75rem)] left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-lg transition-all duration-200 hover:bg-primary/90"
          onclick={scrollChatToBottom}
        >
          {t("chat_newMessages")}
          <Icon name="chevron-down" size="xs" />
        </button>
      {/if}
    {:else if store.run && store.run.status !== "pending"}
      <!-- Plain, unstructured legacy output only. -->
      <XTerminalComponent
        bind:this={xtermRef}
        onResize={handleTermResize}
        onReady={handleTermReady}
        class="h-full"
      />
    {:else}
      <div class="flex h-full items-center justify-center">
        <div class="text-center max-w-md animate-slide-up">
          <img src={APP_LOGO_URL} alt="MiWarp" class="mx-auto mb-4 h-10 w-10 rounded-xl" />
          <h2 class="text-lg font-semibold text-primary mb-2">{t("layout_appName")}</h2>
          <p class="text-sm text-muted-foreground mb-4">
            {store.run ? t("chat_typeToStartSession") : t("chat_startSessionHint")}
          </p>
          <ChatInitHint
            visible={showInitHint}
            onRunInit={() => sendMessage("/init", [])}
            onDismiss={dismissInitHint}
          />
          {@render heroMetaFooter()}
        </div>
      </div>
    {/if}

    {#if showSelectionToolbar}
      <div
        transition:scale={{ start: 0.95, duration: 100 }}
        class="fixed z-50 flex items-center gap-1 rounded-lg border border-border bg-popover px-2 py-1.5 shadow-xl"
        style="left: {selectionX}px; top: {selectionY}px; transform: translate(-50%, -100%);"
      >
        <button
          type="button"
          class="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-accent transition-colors"
          onclick={copySelection}
        >
          <Icon name="copy" size="sm" />
          {t("common_copy")}
        </button>
        <div class="h-4 w-px bg-border"></div>
        <button
          type="button"
          class="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-foreground hover:bg-accent transition-colors"
          onclick={forwardSelection}
        >
          <Icon name="arrow-right" size="sm" />
          {t("common_forward")}
        </button>
      </div>
    {/if}

    {#if forkOverlay}
      <ChatForkOverlay
        error={forkOverlay.error}
        elapsed={forkElapsed}
        {resuming}
        onCancel={handleForkCancel}
        onRetry={handleForkRetry}
      />
    {/if}

    {#if store.recoveryNotice}
      <RecoveringBanner message={store.recoveryNotice} />
    {/if}
  </div>

  <ForwardToSessionDialog bind:open={showForwardDialog} onSelect={forwardToRun} />

  <div class="chat-scroll-fade" aria-hidden="true"></div>
</div>

<style>
  .chat-scroll-anchor {
    overflow-anchor: auto;
  }
</style>

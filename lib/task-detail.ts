import type {
  Task,
  CoordinationEvent,
  ExecutionResult,
} from "@/lib/types";

export type TaskDetailSnapshot = {
  task: Task | null;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
};

export type TaskDetailConnectionState =
  | "idle"
  | "connecting"
  | "live"
  | "polling"
  | "offline"
  | "error";

export interface TaskDetailEventSource {
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  close(): void;
}

export type TaskDetailEventSourceFactory = (
  url: string
) => TaskDetailEventSource;

export interface TaskDetailControllerOptions {
  taskId: string;
  initialTask?: Task | null;
  initialEvents?: CoordinationEvent[];
  initialExecution?: ExecutionResult | null;
  fetchTask?: (
    taskId: string,
    signal?: AbortSignal
  ) => Promise<TaskDetailSnapshot & { ok?: boolean }>;
  streamUrl?: string | ((taskId: string) => string);
  EventSourceFactory?: TaskDetailEventSourceFactory;
  pollIntervalMs?: number;
  streamEnabled?: boolean;
  onUpdate?: (snapshot: TaskDetailSnapshot) => void;
  onConnectionChange?: (state: TaskDetailConnectionState) => void;
}

const TERMINAL_STATUSES = new Set(["execution-complete", "failed"]);

function defaultStreamUrl(taskId: string): string {
  return `/api/stream/${taskId}`;
}

function defaultFetchTask(
  taskId: string,
  signal?: AbortSignal
): Promise<TaskDetailSnapshot> {
  return fetch(`/api/tasks/${taskId}`, { cache: "no-store", signal })
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return {
        task: data.task ?? null,
        events: data.events ?? [],
        execution: data.execution ?? null,
      };
    });
}

export class TaskDetailController {
  private taskId: string;
  private snapshot: TaskDetailSnapshot;
  private _connectionState: TaskDetailConnectionState = "idle";
  private disposed = false;
  private latestRequestId = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private stream: TaskDetailEventSource | null = null;
  private abortController: AbortController | null = null;
  private streamHealthy = false;
  private options: TaskDetailControllerOptions;
  private listeners = new Set<(s: TaskDetailSnapshot) => void>();
  private connectionListeners = new Set<
    (s: TaskDetailConnectionState) => void
  >();
  loading = true;

  constructor(options: TaskDetailControllerOptions) {
    this.options = options;
    this.taskId = options.taskId;
    this.snapshot = {
      task: options.initialTask ?? null,
      events: options.initialEvents ?? [],
      execution: options.initialExecution ?? null,
    };
    if (this.snapshot.task) this.loading = false;
  }

  get task(): Task | null {
    return this.snapshot.task;
  }
  get events(): CoordinationEvent[] {
    return this.snapshot.events;
  }
  get execution(): ExecutionResult | null {
    return this.snapshot.execution;
  }
  get state(): TaskDetailSnapshot {
    return this.snapshot;
  }
  get connection(): TaskDetailConnectionState {
    return this._connectionState;
  }
  get connectionState(): TaskDetailConnectionState {
    return this._connectionState;
  }

  onUpdate(listener: (s: TaskDetailSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onConnectionChange(listener: (s: TaskDetailConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private emit(): void {
    const snap = { ...this.snapshot, events: [...this.snapshot.events] };
    for (const l of this.listeners) l(snap);
    if (this.options.onUpdate) this.options.onUpdate(snap);
  }
  private setConnection(state: TaskDetailConnectionState): void {
    if (this._connectionState === state) return;
    this._connectionState = state;
    for (const l of this.connectionListeners) l(state);
    if (this.options.onConnectionChange) this.options.onConnectionChange(state);
  }

  private isTerminal(): boolean {
    return !!this.snapshot.task && TERMINAL_STATUSES.has(this.snapshot.task.status);
  }

  private statusRank(status: string | undefined): number {
    const order: Record<string, number> = {
      submitted: 0,
      discovering: 1,
      coordinating: 2,
      "execution-pending": 3,
      "execution-complete": 4,
      failed: 4,
    };
    return status ? (order[status] ?? 0) : -1;
  }

  start(): void {
    if (this.disposed) return;
    this.setConnection("connecting");
    this.connectStream();
    this.startPolling();
    // initial fetch if no initial task
    if (!this.snapshot.task) {
      void this.poll();
    }
  }

  private streamFactory(): TaskDetailEventSourceFactory {
    if (this.options.EventSourceFactory) return this.options.EventSourceFactory;
    const ctor = (this.options as { EventSource?: TaskDetailEventSourceFactory })
      .EventSource;
    if (ctor) return ctor;
    // global EventSource
    return (url: string) => {
      const ES =
        (globalThis as { EventSource?: new (u: string) => TaskDetailEventSource })
          .EventSource;
      if (!ES) throw new Error("EventSource not available");
      return new ES(url) as TaskDetailEventSource;
    };
  }

  private streamUrlFor(taskId: string): string {
    const su = this.options.streamUrl;
    if (typeof su === "function") return su(taskId);
    if (typeof su === "string") return su;
    return defaultStreamUrl(taskId);
  }

  private connectStream(): void {
    if (this.disposed || this.options.streamEnabled === false) return;
    if (this.stream) {
      try {
        this.stream.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
    let es: TaskDetailEventSource;
    try {
      es = this.streamFactory()(this.streamUrlFor(this.taskId));
    } catch {
      this.stream = null;
      this.setConnection("polling");
      this.startPolling();
      return;
    }
    this.stream = es;
    es.onopen = () => {
      if (this.disposed) return;
      this.streamHealthy = true;
      this.setConnection("live");
      // pause polling while live
      this.stopPolling();
    };
    es.onmessage = (e) => {
      if (this.disposed) return;
      try {
        const event = JSON.parse(e.data) as CoordinationEvent;
        this.applyStreamEvent(event);
        this.streamHealthy = true;
        this.setConnection("live");
      } catch {
        /* ignore malformed */
      }
    };
    es.onerror = () => {
      if (this.disposed) return;
      this.streamHealthy = false;
      try {
        es.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
      this.setConnection("polling");
      this.startPolling();
    };
  }

  private applyStreamEvent(event: CoordinationEvent): void {
    const prev = this.snapshot;
    if (prev.events.some((entry) => entry.id === event.id)) return;
    const nextTask = prev.task ? { ...prev.task, updatedAt: event.timestamp } : prev.task;
    let nextExecution = prev.execution;
    if (nextTask) {
      if (event.type === "discovery.completed" && nextTask.status === "submitted")
        nextTask.status = "discovering";
      if (
        event.type === "skill.invoked" &&
        (nextTask.status === "submitted" || nextTask.status === "discovering")
      )
        nextTask.status = "coordinating";
      if (event.type === "skill.responded" && event.skill === "score_risk" && event.data) {
        const d = event.data as Record<string, unknown>;
        if (d.risk_score !== undefined) nextTask.riskScore = d.risk_score as number;
        if (d.decision === "approved" || d.decision === "rejected")
          nextTask.riskDecision = d.decision as "approved" | "rejected";
        if (d.rationale) nextTask.finalSummary = d.rationale as string;
      }
      if (event.type === "execution.requested") nextTask.status = "execution-pending";
      if (event.type === "execution.confirmed") {
        nextTask.status = "execution-complete";
        const d = event.data as Record<string, unknown> | undefined;
        if (d?.txHash) nextTask.executionTxHash = d.txHash as string;
        if (d?.ledger) nextTask.executionLedger = d.ledger as number;
        nextExecution = {
          taskId: this.taskId,
          operationId: (d?.operationId as string) ?? "stellar-payment",
          txHash: d?.txHash as string | undefined,
          ledger: d?.ledger as number | undefined,
          feeCharged: d?.feeCharged as string | undefined,
          status: "succeeded",
          logs: (d?.logs as string[]) ?? [],
          chain: "stellar-testnet",
          startedAt: event.timestamp,
        };
      }
      if (event.type === "task.completed") {
        nextTask.status = "execution-complete";
        const d = event.data as Record<string, unknown> | undefined;
        if (d?.auditKey) nextTask.auditKey = d.auditKey as string;
      }
      if (event.type === "audit.recorded") {
        nextTask.auditKey = event.payloadPreview?.split(" ")[0];
      }
      if (event.type === "execution.failed") nextTask.status = "failed";
      if (event.fromAgent && !nextTask.participants.includes(event.fromAgent)) {
        nextTask.participants = [...nextTask.participants, event.fromAgent];
      }
    }
    this.snapshot = {
      task: nextTask,
      events: [...prev.events, event],
      execution: nextExecution,
    };
    this.emit();
    if (this.isTerminal()) this.cleanupTimers();
  }

  private startPolling(): void {
    if (this.disposed) return;
    if (this.pollTimer) return;
    if (this.isTerminal()) return;
    const interval = this.options.pollIntervalMs ?? 2000;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollLoop();
    }, interval);
  }

  private async pollLoop(): Promise<void> {
    if (this.disposed || this.isTerminal()) return;
    await this.poll();
    if (this.disposed || this.isTerminal() || this.streamHealthy) return;
    this.startPolling();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private cleanupTimers(): void {
    this.stopPolling();
    if (this.stream) {
      try {
        this.stream.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
  }

  async poll(): Promise<void> {
    if (this.disposed) return;
    const currentTaskId = this.taskId;
    const requestId = ++this.latestRequestId;
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* ignore */
      }
    }
    const ac = new AbortController();
    this.abortController = ac;
    const fetchTask =
      this.options.fetchTask ??
      ((id: string, signal?: AbortSignal) =>
        defaultFetchTask(id, signal));

    try {
      const result = await fetchTask(currentTaskId, ac.signal);
      if (this.disposed) return;
      if (requestId !== this.latestRequestId) return;
      if (currentTaskId !== this.taskId) return;
      if (ac.signal.aborted) return;
      // Apply only if not stale: don't overwrite newer UI state.
      const incomingEvents = result.events ?? [];
      const currentEvents = this.snapshot.events;
      const currentStatus = this.snapshot.task?.status;
      const shouldApply =
        result.task !== null &&
        (currentEvents.length === 0 ||
          incomingEvents.length >= currentEvents.length) &&
        this.statusRank(result.task.status) >= this.statusRank(currentStatus);
      if (shouldApply) {
        // Preserve confirmed receipts: if incoming execution is null but we have one, keep ours.
        const incomingExecution = result.execution ?? null;
        const mergedExecution =
          incomingExecution ?? this.snapshot.execution;
        // Also if task terminal and we have execution, keep.
        this.snapshot = {
          task: result.task,
          events: incomingEvents.length >= currentEvents.length
            ? incomingEvents
            : currentEvents,
          execution: mergedExecution,
        };
        this.loading = false;
        this.emit();
      } else {
        this.loading = false;
      }
      if (!this.streamHealthy) {
        this.setConnection("polling");
      }
      if (this.isTerminal()) this.cleanupTimers();
    } catch (error) {
      if (this.disposed) return;
      if (requestId !== this.latestRequestId) return;
      if (currentTaskId !== this.taskId) return;
      if ((error as { name?: string })?.name === "AbortError") return;
      // keep state; temporary error
      this.loading = false;
      this.setConnection(this.streamHealthy ? "live" : "error");
      // keep confirmed receipts visible (state unchanged)
    }
  }

  retry(): void {
    if (this.disposed) return;
    this.streamHealthy = false;
    if (this.stream) {
      try {
        this.stream.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
    this.setConnection("connecting");
    this.connectStream();
    void this.poll();
  }

  setTaskId(newTaskId: string): void {
    if (newTaskId === this.taskId) return;
    // abort in-flight
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* ignore */
      }
      this.abortController = null;
    }
    this.latestRequestId++;
    this.cleanupTimers();
    if (this.stream) {
      try {
        this.stream.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
    this.taskId = newTaskId;
    this.snapshot = { task: null, events: [], execution: null };
    this.loading = true;
    this.streamHealthy = false;
    this.setConnection("connecting");
    this.connectStream();
    this.startPolling();
    void this.poll();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cleanupTimers();
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* ignore */
      }
      this.abortController = null;
    }
    if (this.stream) {
      try {
        this.stream.close();
      } catch {
        /* ignore */
      }
      this.stream = null;
    }
  }

  // Aliases
  stop(): void {
    this.dispose();
  }
  unmount(): void {
    this.dispose();
  }
}

export function createTaskDetailController(
  options: TaskDetailControllerOptions
): TaskDetailController {
  const controller = new TaskDetailController(options);
  // auto-start by default
  controller.start();
  return controller;
}

// Framework-agnostic helper to apply stream event (reused)
export function applyTaskStreamEvent(
  snapshot: TaskDetailSnapshot,
  event: CoordinationEvent,
  taskId: string
): TaskDetailSnapshot {
  const prev = snapshot;
  if (prev.events.some((entry) => entry.id === event.id)) return prev;
  const baseTask = prev.task ? { ...prev.task, updatedAt: event.timestamp } : null;
  const nextTask = baseTask;
  let nextExecution = prev.execution;
  if (nextTask) {
    // same logic abbreviated
    if (event.type === "discovery.completed" && nextTask.status === "submitted")
      nextTask.status = "discovering";
    if (
      event.type === "skill.invoked" &&
      (nextTask.status === "submitted" || nextTask.status === "discovering")
    )
      nextTask.status = "coordinating";
    if (event.type === "execution.requested") nextTask.status = "execution-pending";
    if (event.type === "execution.confirmed") {
      nextTask.status = "execution-complete";
      const d = event.data as Record<string, unknown> | undefined;
      if (d?.txHash) nextTask.executionTxHash = d.txHash as string;
      if (d?.ledger) nextTask.executionLedger = d.ledger as number;
      nextExecution = {
        taskId,
        operationId: (d?.operationId as string) ?? "stellar-payment",
        txHash: d?.txHash as string | undefined,
        ledger: d?.ledger as number | undefined,
        feeCharged: d?.feeCharged as string | undefined,
        status: "succeeded",
        logs: (d?.logs as string[]) ?? [],
        chain: "stellar-testnet",
        startedAt: event.timestamp,
      };
    }
    if (event.type === "execution.failed") nextTask.status = "failed";
    if (event.fromAgent && !nextTask.participants.includes(event.fromAgent)) {
      nextTask.participants = [...nextTask.participants, event.fromAgent];
    }
  }
  return {
    task: nextTask,
    events: [...prev.events, event],
    execution: nextExecution,
  };
}

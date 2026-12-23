"use client";

import { useEffect, useMemo, useState } from "react";
import {
  TaskDetailController,
  createTaskDetailController,
  type TaskDetailConnectionState,
  type TaskDetailControllerOptions,
  type TaskDetailSnapshot,
} from "@/lib/task-detail";
import type { Task, CoordinationEvent, ExecutionResult } from "@/lib/types";

export interface UseTaskDetailOptions {
  taskId?: string;
  id?: string;
  initialTask?: Task | null;
  initialEvents?: CoordinationEvent[];
  initialExecution?: ExecutionResult | null;
  fetchTask?: TaskDetailControllerOptions["fetchTask"];
  streamUrl?: TaskDetailControllerOptions["streamUrl"];
  EventSourceFactory?: TaskDetailControllerOptions["EventSourceFactory"];
  EventSource?: TaskDetailControllerOptions["EventSourceFactory"];
  pollIntervalMs?: number;
  streamEnabled?: boolean;
}

export interface UseTaskDetailResult {
  task: Task | null;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
  loading: boolean;
  connectionState: TaskDetailConnectionState;
  connection: TaskDetailConnectionState;
  retry: () => void;
  controller: TaskDetailController;
}

function resolveTaskId(input: string | UseTaskDetailOptions): string {
  if (typeof input === "string") return input;
  return input.taskId ?? input.id ?? "";
}

export function useTaskDetail(
  taskIdOrOptions: string | UseTaskDetailOptions,
  maybeOptions?: UseTaskDetailOptions
): UseTaskDetailResult {
  const options: UseTaskDetailOptions =
    typeof taskIdOrOptions === "string"
      ? { taskId: taskIdOrOptions, ...(maybeOptions ?? {}) }
      : taskIdOrOptions;
  const taskId = resolveTaskId(options);

  const [snapshot, setSnapshot] = useState<TaskDetailSnapshot>({
    task: options.initialTask ?? null,
    events: options.initialEvents ?? [],
    execution: options.initialExecution ?? null,
  });
  const [loading, setLoading] = useState(!options.initialTask);
  const [connectionState, setConnectionState] =
    useState<TaskDetailConnectionState>("idle");

  const controller = useMemo(() => {
    const c = new TaskDetailController({
      taskId,
      initialTask: options.initialTask ?? null,
      initialEvents: options.initialEvents ?? [],
      initialExecution: options.initialExecution ?? null,
      fetchTask: options.fetchTask,
      streamUrl: options.streamUrl,
      EventSourceFactory: options.EventSourceFactory ?? options.EventSource,
      pollIntervalMs: options.pollIntervalMs,
      streamEnabled: options.streamEnabled,
    });
    c.onUpdate((s) => {
      setSnapshot(s);
      setLoading(false);
    });
    c.onConnectionChange(setConnectionState);
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  // handle taskId changes via controller.setTaskId if options change? handled by remount due to useMemo dep

  return {
    task: snapshot.task,
    events: snapshot.events,
    execution: snapshot.execution,
    loading,
    connectionState,
    connection: connectionState,
    retry: () => controller.retry(),
    controller,
  };
}

export default useTaskDetail;

// Aliases
export { createTaskDetailController };
export type { TaskDetailController };

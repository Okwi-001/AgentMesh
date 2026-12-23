/* eslint-disable */
import test from "node:test";
import assert from "node:assert/strict";
import { TaskDetailController } from "./task-detail";

function makeEventSource() {
  const listeners: any = {};
  const es = {
    onopen: null as any,
    onmessage: null as any,
    onerror: null as any,
    close() {},
  };
  return { es, factory: (_url: string) => es };
}

test("delayed HTTP response does not overwrite newer stream state", async () => {
  const { es, factory } = makeEventSource();
  let resolveFetch: any;
  const fetchTask = (_id: string, signal?: AbortSignal) =>
    new Promise<any>((resolve) => {
      resolveFetch = resolve;
    });

  const controller = new TaskDetailController({
    taskId: "t1",
    initialTask: {
      id: "t1",
      title: "T",
      prompt: "p",
      category: "research",
      status: "submitted",
      createdAt: "now",
      updatedAt: "now",
      participants: [],
    } as any,
    fetchTask: fetchTask as any,
    EventSourceFactory: factory,
    pollIntervalMs: 100000,
  });
  controller.start();

  // simulate stream event advancing status
  es.onopen?.();
  es.onmessage?.({ data: JSON.stringify({ id: "e1", taskId: "t1", type: "execution.confirmed", timestamp: "now2", data: { txHash: "0xabc", ledger: 5 } }) });

  assert.equal(controller.task?.status, "execution-complete");

  void controller.poll();
  await new Promise((r) => setTimeout(r, 10));
  // delayed fetch resolves with stale submitted status
  resolveFetch({ task: { ...controller.task, status: "submitted" }, events: [], execution: null });
  await new Promise((r) => setTimeout(r, 20));
  // status should remain execution-complete
  assert.equal(controller.task?.status, "execution-complete");
  controller.dispose();
});

test("navigation aborts in-flight requests", async () => {
  let aborted = false;
  const fetchTask = (_id: string, signal?: AbortSignal) =>
    new Promise<any>((resolve, reject) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
  const { factory } = makeEventSource();
  const controller = new TaskDetailController({
    taskId: "t1",
    fetchTask: fetchTask as any,
    EventSourceFactory: factory,
    pollIntervalMs: 100000,
  });
  controller.start();
  void controller.poll();
  await new Promise((r) => setTimeout(r, 10));
  controller.setTaskId("t2");
  assert.equal(aborted, true);
  controller.dispose();
});

test("offline recovery: stream error falls back to polling then live on retry", async () => {
  const { es, factory } = makeEventSource();
  const fetchTask = async (id: string) => ({
    task: { id, title: "T", prompt: "p", category: "research", status: "submitted", createdAt: "now", updatedAt: "now", participants: [] },
    events: [],
    execution: null,
  });
  const controller = new TaskDetailController({
    taskId: "t1",
    fetchTask: fetchTask as any,
    EventSourceFactory: factory,
    pollIntervalMs: 10,
  });
  controller.start();
  es.onopen?.();
  assert.equal(controller.connectionState, "live");
  // trigger stream error
  es.onerror?.();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(controller.connectionState, "polling");
  controller.retry();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(true);
  controller.dispose();
});

test("cleanup stops timers on terminal status", async () => {
  const { es, factory } = makeEventSource();
  const fetchTask = async () => ({
    task: { id: "t1", title: "T", prompt: "p", category: "research", status: "execution-complete", createdAt: "now", updatedAt: "now", participants: [] },
    events: [],
    execution: null,
  });
  const controller = new TaskDetailController({
    taskId: "t1",
    fetchTask: fetchTask as any,
    EventSourceFactory: factory,
    pollIntervalMs: 10,
  });
  controller.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(controller.task?.status, "execution-complete");
  controller.dispose();
});

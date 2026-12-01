import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiMessage, AiStreamHandlers } from "../lib/ai";

const mocks = vi.hoisted(() => ({
  aiChatStream: vi.fn(),
  aiCancel: vi.fn(),
  aiChatTools: vi.fn(),
  runCommandInPane: vi.fn(),
}));

vi.mock("../lib/ai", () => ({
  aiChatStream: mocks.aiChatStream,
  aiCancel: mocks.aiCancel,
  aiChatTools: mocks.aiChatTools,
}));
vi.mock("../lib/terminal-commands", () => ({
  runCommandInPane: mocks.runCommandInPane,
}));
vi.mock("./settings-store", () => ({
  activeAiProvider: () => ({
    id: "p",
    kind: "openai",
    name: "Test",
    baseUrl: "https://example.invalid/v1",
    model: "m",
    apiKey: "k",
  }),
}));

import { useAiStore } from "./ai-store";

const flushFrames = () => new Promise((resolve) => setTimeout(resolve, 40));

function lastAssistant() {
  const replies = useAiStore.getState().turns.filter((t) => t.role === "assistant");
  return replies[replies.length - 1];
}

beforeEach(() => {
  vi.clearAllMocks();
  useAiStore.getState().stop();
  useAiStore.setState({
    turns: [],
    sending: false,
    agentMode: false,
    autoApprove: false,
    pendingApproval: null,
  });
});

describe("chat streaming", () => {
  it("coalesces deltas into frame-sized transcript updates", async () => {
    let handlers!: AiStreamHandlers;
    mocks.aiChatStream.mockImplementation((_p, _m, h: AiStreamHandlers) => {
      handlers = h;
      return "stream-1";
    });
    const sent = useAiStore.getState().send("hi");
    const updates = vi.fn();
    const unsubscribe = useAiStore.subscribe(updates);
    for (const piece of ["a", "b", "c"]) handlers.onDelta(piece);
    expect(lastAssistant()?.content).toBe("");
    await flushFrames();
    expect(lastAssistant()?.content).toBe("abc");
    expect(updates).toHaveBeenCalledTimes(1);
    handlers.onDelta("d");
    handlers.onDone();
    await sent;
    unsubscribe();
    expect(lastAssistant()).toMatchObject({ content: "abcd", pending: false });
    expect(useAiStore.getState().sending).toBe(false);
  });

  it("stop ends the turn at once and ignores a stream that keeps talking", async () => {
    let handlers!: AiStreamHandlers;
    mocks.aiChatStream.mockImplementation((_p, _m, h: AiStreamHandlers) => {
      handlers = h;
      return "stream-2";
    });
    const sent = useAiStore.getState().send("hi");
    handlers.onDelta("partial");
    useAiStore.getState().stop();
    await sent;
    expect(mocks.aiCancel).toHaveBeenCalledWith("stream-2");
    expect(useAiStore.getState().sending).toBe(false);
    handlers.onDelta(" late");
    handlers.onDone();
    await flushFrames();
    expect(lastAssistant()).toMatchObject({ content: "partial", pending: false });
  });

  it("sends only the newest history within the budget, starting with a user turn", async () => {
    const big = "x".repeat(30_000);
    useAiStore.setState({
      turns: [
        { id: "1", role: "user", content: "old question" },
        { id: "2", role: "assistant", content: big },
        { id: "3", role: "user", content: big },
        { id: "4", role: "assistant", content: "short" },
      ],
    });
    let wire: AiMessage[] = [];
    mocks.aiChatStream.mockImplementation((_p, messages: AiMessage[], h: AiStreamHandlers) => {
      wire = messages;
      queueMicrotask(() => h.onDone());
      return "stream-3";
    });
    await useAiStore.getState().send("new question");
    const history = wire.filter((m) => m.role !== "system");
    expect(history.map((m) => m.content.slice(0, 12))).toEqual([
      "x".repeat(12),
      "short",
      "new question",
    ]);
    expect(history[0].role).toBe("user");
  });
});

describe("agent mode", () => {
  it("stop while a command awaits approval ends the run without executing it", async () => {
    useAiStore.setState({ agentMode: true });
    mocks.aiChatTools.mockResolvedValue({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "run_command", arguments: '{"command":"ls"}' } },
      ],
    });
    const sent = useAiStore.getState().send("list files", undefined, "pane");
    await vi.waitFor(() => expect(useAiStore.getState().pendingApproval).not.toBeNull());
    expect(mocks.aiChatTools.mock.calls[0][3]).toEqual(expect.any(String));
    useAiStore.getState().stop();
    await sent;
    expect(useAiStore.getState()).toMatchObject({ sending: false, pendingApproval: null });
    expect(mocks.runCommandInPane).not.toHaveBeenCalled();
    expect(mocks.aiChatTools).toHaveBeenCalledTimes(1);
  });

  it("cancels the in-flight model request and hides the cancellation error", async () => {
    useAiStore.setState({ agentMode: true });
    let reject!: (error: Error) => void;
    mocks.aiChatTools.mockImplementation(
      () => new Promise((_resolve, fail) => (reject = fail))
    );
    const sent = useAiStore.getState().send("do it", undefined, "pane");
    const requestId = mocks.aiChatTools.mock.calls[0][3];
    useAiStore.getState().stop();
    expect(mocks.aiCancel).toHaveBeenCalledWith(requestId);
    reject(new Error("cancelled"));
    await sent;
    expect(useAiStore.getState().turns.some((t) => t.error)).toBe(false);
  });

  it("clips long command output on screen and on the wire", async () => {
    useAiStore.setState({ agentMode: true, autoApprove: true });
    mocks.runCommandInPane.mockResolvedValue({
      output: "a".repeat(50_000) + "TAIL",
      exitCode: 0,
      timedOut: false,
    });
    mocks.aiChatTools
      .mockResolvedValueOnce({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "run_command", arguments: '{"command":"cat big"}' } },
        ],
      })
      .mockResolvedValueOnce({ role: "assistant", content: "done" });
    await useAiStore.getState().send("show", undefined, "pane");
    const tool = useAiStore.getState().turns.find((t) => t.role === "tool");
    expect(tool!.content.length).toBeLessThan(17_000);
    expect(tool!.content.endsWith("TAIL")).toBe(true);
    const wire = mocks.aiChatTools.mock.calls[1][1] as Array<{ role: string; content?: string }>;
    const result = wire.find((m) => m.role === "tool");
    expect(result!.content!.length).toBeLessThan(17_000);
    expect(useAiStore.getState().sending).toBe(false);
  });
});

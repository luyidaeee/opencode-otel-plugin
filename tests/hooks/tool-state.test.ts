import { beforeEach, describe, expect, test } from "bun:test"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { handleMessagePartUpdated } from "../../src/hooks/message-handler"
import type { PluginState } from "../../src/types"

function createMockState(): PluginState {
  return {
    sessionSpans: new Map(),
    toolSpans: new Map(),
    pendingChatRequests: new Map(),
    currentBranch: undefined,
    opencodeVersion: undefined,
    gitAuthor: undefined,
    repoUrl: undefined,
    gitReady: Promise.resolve(),
    filteredTools: new Set(),
  }
}

const exporter = new InMemorySpanExporter()
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})
const tracer = provider.getTracer("test")

const SESSION_ID = "session_1"
const CALL_ID = "call_1"

let state: PluginState

beforeEach(() => {
  exporter.reset()
  state = createMockState()
  state.toolSpans.set(CALL_ID, {
    span: tracer.startSpan("execute_tool bash"),
    sessionID: SESSION_ID,
    createdAt: Date.now(),
  })
})

type PartArg = Parameters<typeof handleMessagePartUpdated>[0]

function makeToolPart(
  status: "pending" | "running" | "completed" | "error",
  opts: { sessionID?: string; callID?: string; error?: string } = {},
): PartArg {
  return {
    id: "part_1",
    sessionID: opts.sessionID ?? SESSION_ID,
    messageID: "message_1",
    type: "tool",
    callID: opts.callID ?? CALL_ID,
    tool: "bash",
    state:
      status === "error"
        ? { status, input: {}, error: opts.error ?? "tool failed", time: { start: 1, end: 2 } }
        : { status, input: {}, time: { start: 1, end: 2 } },
  } as PartArg
}

describe("handleMessagePartUpdated tool terminal states", () => {
  test("ends the tool span when OpenCode reports an error state", () => {
    handleMessagePartUpdated(makeToolPart("error", { error: "boom" }), state)

    const span = exporter.getFinishedSpans().find((s) => s.name === "execute_tool bash")
    expect(span).toBeDefined()
    const attributes = span!.attributes as Record<string, unknown>
    expect(attributes["opencode.tool.state"]).toBe("error")
    expect(attributes["error.type"]).toBe("tool_error")
    expect(span!.status.code).toBe(2)
    expect(span!.status.message).toBe("boom")
    expect(state.toolSpans.has(CALL_ID)).toBe(false)
  })

  test("ends the tool span when OpenCode reports a completed state", () => {
    handleMessagePartUpdated(makeToolPart("completed"), state)

    const span = exporter.getFinishedSpans().find((s) => s.name === "execute_tool bash")
    expect(span).toBeDefined()
    const attributes = span!.attributes as Record<string, unknown>
    expect(attributes["opencode.tool.state"]).toBe("completed")
    expect("error.type" in attributes).toBe(false)
    expect(state.toolSpans.has(CALL_ID)).toBe(false)
  })

  test("leaves the span recording while the tool is still running", () => {
    handleMessagePartUpdated(makeToolPart("running"), state)

    expect(exporter.getFinishedSpans()).toHaveLength(0)
    expect(state.toolSpans.has(CALL_ID)).toBe(true)
  })

  test("ignores parts for an unknown call ID", () => {
    handleMessagePartUpdated(makeToolPart("completed", { callID: "call_unknown" }), state)

    expect(exporter.getFinishedSpans()).toHaveLength(0)
    expect(state.toolSpans.has(CALL_ID)).toBe(true)
  })

  test("ignores parts from another session", () => {
    handleMessagePartUpdated(makeToolPart("error", { sessionID: "session_other" }), state)

    expect(exporter.getFinishedSpans()).toHaveLength(0)
    expect(state.toolSpans.has(CALL_ID)).toBe(true)
  })
})

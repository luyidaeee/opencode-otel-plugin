import { beforeEach, describe, expect, test } from "bun:test"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { handleTerminationSignal } from "../../src/hooks/message-handler"
import type { MetricInstruments } from "../../src/signals/metrics"
import type { PluginState } from "../../src/types"
import type { Providers } from "../../src/telemetry/provider"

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

function createFlushCountingProviders(): { providers: Providers; flushes: { count: number } } {
  const flushes = { count: 0 }
  const providers = {
    tracerProvider: {
      forceFlush: () => {
        flushes.count += 1
        return Promise.resolve()
      },
    },
    meterProvider: {
      forceFlush: () => {
        flushes.count += 1
        return Promise.resolve()
      },
    },
  } as unknown as Providers
  return { providers, flushes }
}

let state: PluginState
let providers: Providers
let flushes: { count: number }

beforeEach(() => {
  exporter.reset()
  state = createMockState()
  const mocked = createFlushCountingProviders()
  providers = mocked.providers
  flushes = mocked.flushes
  const sessionSpan = tracer.startSpan("invoke_agent opencode")
  state.sessionSpans.set("session_1", {
    span: sessionSpan,
    context: sessionSpan,
    sessionID: "session_1",
    requestCount: 2,
    lastActivityAt: Date.now(),
  })
  state.toolSpans.set("call_1", {
    span: tracer.startSpan("execute_tool bash"),
    sessionID: "session_1",
    createdAt: Date.now(),
  })
  state.toolSpans.set("chat:session_1", {
    span: tracer.startSpan("chat test-model"),
    sessionID: "session_1",
    createdAt: Date.now(),
  })
  state.pendingChatRequests.set("session_1", {
    model: "test-model",
    provider: "test-provider",
    agentName: "opencode",
    startTime: Date.now(),
  })
})

describe("handleTerminationSignal", () => {
  test("ends every open span with the termination marker and error status", async () => {
    await handleTerminationSignal(state, providers, "SIGTERM")

    const finished = exporter.getFinishedSpans()
    const toolSpan = finished.find((s) => s.name === "execute_tool bash")
    const chatSpan = finished.find((s) => s.name === "chat test-model")
    const sessionSpan = finished.find((s) => s.name === "invoke_agent opencode")
    expect(toolSpan).toBeDefined()
    expect(chatSpan).toBeDefined()
    expect(sessionSpan).toBeDefined()
    for (const span of [toolSpan!, chatSpan!, sessionSpan!]) {
      const attributes = span.attributes as Record<string, unknown>
      expect(attributes["opencode.terminated_by"]).toBe("SIGTERM")
      expect(span.status.code).toBe(2)
      expect(span.status.message).toBe("terminated by SIGTERM")
    }
  })

  test("clears in-flight registries", async () => {
    await handleTerminationSignal(state, providers, "SIGTERM")

    expect(state.sessionSpans.size).toBe(0)
    expect(state.toolSpans.size).toBe(0)
    expect(state.pendingChatRequests.size).toBe(0)
  })

  test("force-flushes both providers before exit", async () => {
    await handleTerminationSignal(state, providers, "SIGTERM")

    expect(flushes.count).toBe(2)
  })

  test("leaves already-ended spans untouched", async () => {
    const ended = tracer.startSpan("execute_tool finished_tool")
    ended.end()
    state.toolSpans.set("call_ended", {
      span: ended,
      sessionID: "session_1",
      createdAt: Date.now(),
    })

    await handleTerminationSignal(state, providers, "SIGTERM")

    const endedSpan = exporter.getFinishedSpans().filter((s) => s.name === "execute_tool finished_tool")
    expect(endedSpan).toHaveLength(1)
    const attributes = endedSpan[0].attributes as Record<string, unknown>
    expect("opencode.terminated_by" in attributes).toBe(false)
    expect(endedSpan[0].status.code).toBe(0)
  })
})

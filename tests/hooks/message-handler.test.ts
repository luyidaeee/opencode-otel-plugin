import { beforeEach, describe, expect, test } from "bun:test"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { handleMessageUpdated, handleSessionError } from "../../src/hooks/message-handler"
import type { MetricInstruments } from "../../src/signals/metrics"
import type { PluginState } from "../../src/types"

type UsageCall = { value: number; attributes: Record<string, unknown> }

function createMockInstruments(): { instruments: MetricInstruments; tokenUsage: UsageCall[] } {
  const calls: UsageCall[] = []
  const instruments = {
    tokenUsage: {
      record(value: number, attributes?: Record<string, unknown>) {
        calls.push({ value, attributes: attributes ?? {} })
      },
    },
    operationDuration: { record() {} },
  } as unknown as MetricInstruments
  return { instruments, tokenUsage: calls }
}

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

const SESSION_ID = "session_errors"

let state: PluginState
let instruments: MetricInstruments

beforeEach(() => {
  exporter.reset()
  state = createMockState()
  state.toolSpans.set(`chat:${SESSION_ID}`, {
    span: tracer.startSpan("chat test-model"),
    sessionID: SESSION_ID,
    createdAt: Date.now(),
  })
  state.pendingChatRequests.set(SESSION_ID, {
    model: "test-model",
    provider: "test-provider",
    agentName: "opencode",
    startTime: Date.now(),
  })
  instruments = createMockInstruments().instruments
})

describe("handleMessageUpdated error and response model attributes", () => {
  test("records safe allowlisted API error metadata on the chat span", () => {
    const msg = {
      sessionID: SESSION_ID,
      role: "assistant",
      modelID: "test-model",
      tokens: { input: 10, output: 0 },
      error: {
        name: "APIError",
        data: {
          statusCode: 429,
          isRetryable: true,
          message: "Too many requests",
          responseHeaders: {
            "retry-after": "30",
            "request-id": "req-123",
            "x-sensitive-value": "do-not-record",
          },
          responseBody: "do-not-record",
        },
      },
    } as Parameters<typeof handleMessageUpdated>[0]

    handleMessageUpdated(msg, state, instruments)

    const span = exporter.getFinishedSpans().find((s) => s.name === "chat test-model")
    expect(span).toBeDefined()
    const attributes = span!.attributes as Record<string, unknown>
    expect(attributes["http.response.status_code"]).toBe(429)
    expect(attributes["http.response.status_class"]).toBe("rate_limited")
    expect(attributes["llm.retryable"]).toBe(true)
    expect(attributes["error.message"]).toBe("Too many requests")
    expect(attributes["http.response.retry_after"]).toBe("30")
    expect(attributes["llm.response.request_id"]).toBe("req-123")
    expect(Object.keys(attributes).some((key) => key.includes("x-sensitive-value"))).toBe(false)
    expect(Object.keys(attributes).some((key) => key.includes("responseBody"))).toBe(false)
    expect(span!.status.code).toBe(2)
  })

  test("keeps the response model on both gen_ai and OpenInference attributes", () => {
    const msg = {
      sessionID: SESSION_ID,
      role: "assistant",
      modelID: "test-provider/test-model-v2",
      tokens: { input: 10, output: 20 },
    } as Parameters<typeof handleMessageUpdated>[0]

    handleMessageUpdated(msg, state, instruments)

    const span = exporter.getFinishedSpans().find((s) => s.name === "chat test-model")
    expect(span).toBeDefined()
    const attributes = span!.attributes as Record<string, unknown>
    expect(attributes["llm.response.model"]).toBe("test-provider/test-model-v2")
    expect(attributes["gen_ai.response.model"]).toBe("test-model")
  })
})

describe("handleSessionError safe attributes", () => {
  test("records allowlisted API error metadata from the session error event", () => {
    const event = {
      properties: {
        sessionID: SESSION_ID,
        error: {
          name: "APIError",
          data: {
            statusCode: 503,
            isRetryable: true,
            message: "Upstream unavailable",
            responseHeaders: { "x-request-id": "req-session-1" },
          },
        },
      },
    }

    handleSessionError(event as Parameters<typeof handleSessionError>[0], state, instruments)

    const span = exporter.getFinishedSpans().find((s) => s.name === "chat test-model")
    expect(span).toBeDefined()
    const attributes = span!.attributes as Record<string, unknown>
    expect(attributes["error.type"]).toBe("APIError")
    expect(attributes["http.response.status_code"]).toBe(503)
    expect(attributes["http.response.status_class"]).toBe("server_error")
    expect(attributes["llm.response.request_id"]).toBe("req-session-1")
    expect(span!.status.code).toBe(2)
  })
})

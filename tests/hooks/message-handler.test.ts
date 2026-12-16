import { beforeEach, describe, expect, test } from "bun:test"
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { handleMessageUpdated } from "../../src/hooks/message-handler"
import type { MetricInstruments } from "../../src/signals/metrics"
import type { PluginState } from "../../src/types"

type UsageCall = { value: number; attributes: Record<string, unknown> }

function createUsageRecorder() {
  const calls: UsageCall[] = []
  return {
    record(value: number, attributes?: Record<string, unknown>) {
      calls.push({ value, attributes: attributes ?? {} })
    },
    calls,
  }
}

function createMockInstruments(): { instruments: MetricInstruments; tokenUsage: UsageCall[] } {
  const tokenUsage = createUsageRecorder()
  const instruments = {
    tokenUsage,
    operationDuration: { record() {} },
  } as unknown as MetricInstruments
  return { instruments, tokenUsage: tokenUsage.calls }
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

const SESSION_ID = "session_reasoning"

let state: PluginState
let instruments: MetricInstruments
let tokenUsage: UsageCall[]

beforeEach(() => {
  exporter.reset()
  state = createMockState()
  state.toolSpans.set(`chat:${SESSION_ID}`, {
    span: tracer.startSpan(`chat test-model`),
    sessionID: SESSION_ID,
    createdAt: Date.now(),
  })
  state.pendingChatRequests.set(SESSION_ID, {
    model: "test-model",
    provider: "test-provider",
    agentName: "opencode",
    startTime: Date.now(),
  })
  const mock = createMockInstruments()
  instruments = mock.instruments
  tokenUsage = mock.tokenUsage
})

function makeMessage(tokens: Record<string, unknown>) {
  return {
    sessionID: SESSION_ID,
    id: "message_1",
    role: "assistant",
    modelID: "test-model",
    tokens,
  } as Parameters<typeof handleMessageUpdated>[0]
}

function finishedAttributes(name: string): Record<string, unknown> {
  const span = exporter.getFinishedSpans().find((s) => s.name === name)
  expect(span).toBeDefined()
  return span!.attributes as Record<string, unknown>
}

function outputCall(): UsageCall {
  const call = tokenUsage.find(
    (c) => (c.attributes as Record<string, unknown>)["gen_ai.token.type"] === "output",
  )
  expect(call).toBeDefined()
  return call!
}

function inputCall(): UsageCall {
  const call = tokenUsage.find(
    (c) => (c.attributes as Record<string, unknown>)["gen_ai.token.type"] === "input",
  )
  expect(call).toBeDefined()
  return call!
}

describe("handleMessageUpdated reasoning token accounting", () => {
  test("includes reasoning tokens in gen_ai.usage.output_tokens", () => {
    handleMessageUpdated(makeMessage({ input: 100, output: 200, reasoning: 50 }), state, instruments)

    const attributes = finishedAttributes("chat test-model")
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(250)
    expect(attributes["gen_ai.usage.reasoning_tokens"]).toBe(50)
    expect(attributes["gen_ai.usage.input_tokens"]).toBe(100)
  })

  test("records the billed total in the token usage metric", () => {
    handleMessageUpdated(makeMessage({ input: 100, output: 200, reasoning: 50 }), state, instruments)

    expect(outputCall().value).toBe(250)
    expect(inputCall().value).toBe(100)
    expect(state.toolSpans.has(`chat:${SESSION_ID}`)).toBe(false)
    expect(state.pendingChatRequests.has(SESSION_ID)).toBe(false)
  })

  test("keeps plain output accounting when the model reports no reasoning", () => {
    handleMessageUpdated(makeMessage({ input: 10, output: 20, reasoning: 0 }), state, instruments)

    const attributes = finishedAttributes("chat test-model")
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(20)
    expect("gen_ai.usage.reasoning_tokens" in attributes).toBe(false)
    expect(outputCall().value).toBe(20)
  })

  test("still records output tokens when only reasoning was produced", () => {
    handleMessageUpdated(makeMessage({ input: 5, output: null, reasoning: 30 }), state, instruments)

    const attributes = finishedAttributes("chat test-model")
    expect(attributes["gen_ai.usage.output_tokens"]).toBe(30)
    expect(attributes["gen_ai.usage.reasoning_tokens"]).toBe(30)
    expect(outputCall().value).toBe(30)
  })
})

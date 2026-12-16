import type { Plugin } from "@opencode-ai/plugin"
import type { AssistantMessage } from "@opencode-ai/sdk"
import { trace, metrics } from "@opentelemetry/api"
import { createResource } from "./telemetry/resources"
import { initProviders } from "./telemetry/provider"
import { createMetricInstruments } from "./signals/metrics"
import { createEventHook } from "./hooks/event"
import {
  handleMessageUpdated,
  handleSessionError,
  handleServerDisposed,
  handleTerminationSignal,
} from "./hooks/message-handler"
import { createChatParamsHook } from "./hooks/chat-params"
import { createToolExecuteHooks } from "./hooks/tool-execute"
import { getGitAuthor, getRepoUrl, getCurrentBranch, getHostname } from "./utils/git"
import { truncate } from "./utils/truncate"
import { checkForUpdates } from "./utils/update-checker"
import type { PluginState } from "./types"
import pkg from "../package.json" with { type: "json" }

const TRACER_NAME = "opencode-otel-plugin"
const METER_NAME = "opencode-otel-plugin"

// M5: single pre-allocated Promise avoids per-event allocation in no-op path
const RESOLVED = Promise.resolve()
const noopAsync = () => RESOLVED

const SWEEP_INTERVAL_MS = 60_000
const SWEEP_TTL_MS = 5 * 60_000

/** Parse OTEL_OPENCODE_FILTERED_TOOLS env var into a Set of tool names. */
export function parseFilteredTools(): Set<string> {
  const env = process.env.OTEL_OPENCODE_FILTERED_TOOLS
  if (!env) return new Set() // Empty = no filtering
  return new Set(env.split(",").map((t) => t.trim()).filter(Boolean))
}

export const OpenCodeOtelPlugin: Plugin = async ({ project, $, directory, worktree, client }) => {
  let tracer: ReturnType<typeof trace.getTracer>
  let meter: ReturnType<typeof metrics.getMeter>
  let instruments: ReturnType<typeof createMetricInstruments>
  let providers: ReturnType<typeof initProviders>
  let state: PluginState

  try {
    // M6: collect git metadata before Resource creation — metrics need user identity as a dimension
    const GIT_INIT_TIMEOUT_MS = 1000

    const [author, repoUrl, branch] = await Promise.race([
      Promise.all([
        getGitAuthor($),
        getRepoUrl($),
        getCurrentBranch($),
      ]),
      new Promise<[string, string, string]>((_, reject) =>
        setTimeout(() => reject(new Error("git-init-timeout")), GIT_INIT_TIMEOUT_MS)
      ),
    ]).catch(() => ["", "", ""] as [string, string, string])

    const hostname = getHostname()

    const resource = createResource({
      author: author || "",
      hostname,
      email: author || "",
      projectName: project.id ?? "",
      repoUrl: repoUrl || "",
      branch: branch || "",
      worktree,
      directory,
    })

    providers = initProviders(resource)
    tracer = trace.getTracer(TRACER_NAME)
    meter = metrics.getMeter(METER_NAME)
    instruments = createMetricInstruments(meter)

    state = {
      sessionSpans: new Map(),
      toolSpans: new Map(),
      pendingChatRequests: new Map(),
      currentBranch: branch || undefined,
      opencodeVersion: undefined,
      gitAuthor: author || undefined,
      repoUrl: repoUrl || undefined,
      gitReady: RESOLVED,
      filteredTools: parseFilteredTools(),
    }

    // gitReady resolves immediately since metadata is already available;
    // kept for compatibility with hooks that await it before creating spans
    state.gitReady = Promise.resolve().then(() => {
      for (const session of state.sessionSpans.values()) {
        if (author) session.span.setAttribute("enduser.id", truncate(author))
        if (author) session.span.setAttribute("host.user.email", truncate(author))
        if (repoUrl) session.span.setAttribute("vcs.repository.url.full", truncate(repoUrl))
        if (branch) session.span.setAttribute("vcs.repository.ref.name", truncate(branch))
      }
      for (const entry of state.toolSpans.values()) {
        if (author) entry.span.setAttribute("enduser.id", truncate(author))
        if (author) entry.span.setAttribute("host.user.email", truncate(author))
        if (repoUrl) entry.span.setAttribute("vcs.repository.url.full", truncate(repoUrl))
        if (branch) entry.span.setAttribute("vcs.repository.ref.name", truncate(branch))
      }
    })

    // C1: TTL sweeper — evicts abandoned sessions and truly orphaned children
    const sweepTimer = setInterval(() => {
      const threshold = Date.now() - SWEEP_TTL_MS
      for (const [sid, session] of state.sessionSpans) {
        if (session.lastActivityAt >= threshold) continue
        // Skip eviction if the session still has in-flight children
        let hasActiveChild = false
        for (const entry of state.toolSpans.values()) {
          if (entry.sessionID === sid) { hasActiveChild = true; break }
        }
        if (!hasActiveChild) hasActiveChild = state.pendingChatRequests.has(sid)
        if (hasActiveChild) continue
        session.span.end()
        state.sessionSpans.delete(sid)
      }
      // Sweep only truly orphaned tool spans (parent session gone)
      for (const [key, entry] of state.toolSpans) {
        if (!state.sessionSpans.has(entry.sessionID) && entry.createdAt < threshold) {
          entry.span.end()
          state.toolSpans.delete(key)
        }
      }
      for (const [key, req] of state.pendingChatRequests) {
        if (!state.sessionSpans.has(key) && req.startTime < threshold) {
          state.pendingChatRequests.delete(key)
        }
      }
    }, SWEEP_INTERVAL_MS)
    if (typeof sweepTimer === "object" && "unref" in sweepTimer) {
      sweepTimer.unref()
    }
    state.sweepInterval = sweepTimer

    // OpenCode exits on SIGTERM without emitting session.idle or
    // server.instance.disposed: end and flush open spans first, then re-raise
    // the signal so the process still terminates by it (automation tooling
    // often SIGTERMs OpenCode on timeouts). flushProviders bounds the flush.
    process.once("SIGTERM", () => {
      void handleTerminationSignal(state, providers, "SIGTERM").finally(() => {
        if (process.listenerCount("SIGTERM") === 0) process.kill(process.pid, "SIGTERM")
      })
    })

    checkForUpdates({
      packageName: pkg.name,
      currentVersion: pkg.version,
      pluginName: "OpenTelemetry Plugin",
      client,
    })
  } catch {
    return {
      event: noopAsync,
      "chat.params": noopAsync,
      "tool.execute.before": noopAsync,
      "tool.execute.after": noopAsync,
    }
  }

  const eventHook = createEventHook({ tracer, instruments, state, providers })
  const chatParamsHook = createChatParamsHook({ tracer, instruments, state })
  const toolHooks = createToolExecuteHooks({ tracer, instruments, state })

  return {
    event: async ({ event }) => {
      try {
        if (event.type === "installation.updated") {
          state.opencodeVersion = event.properties.version
          for (const session of state.sessionSpans.values()) {
            session.span.setAttribute("service.version", truncate(event.properties.version))
          }
          return
        }

        if (event.type === "message.updated") {
          const msg = event.properties.info
          if (msg.role === "assistant") {
            handleMessageUpdated(msg as AssistantMessage, state, instruments)
          }
          return
        }

        if (event.type === "server.instance.disposed") {
          await handleServerDisposed(state, providers)
          return
        }

        if (event.type === "session.error") {
          handleSessionError(event, state, instruments)
          return
        }

        await eventHook({ event })
      } catch {
        // Never let telemetry errors crash the plugin
      }
    },

    "chat.params": async (input, output) => {
      try {
        await chatParamsHook(input, output)
      } catch {
        // Swallow errors
      }
    },

    "tool.execute.before": async (input, output) => {
      try {
        await toolHooks.before(input, output)
      } catch {
        // Swallow errors
      }
    },

    "tool.execute.after": async (input, output) => {
      try {
        await toolHooks.after(input, output)
      } catch {
        // Swallow errors
      }
    },
  }
}

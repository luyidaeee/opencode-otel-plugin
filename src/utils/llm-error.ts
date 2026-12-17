import { truncate } from "./truncate"

type ApiErrorData = {
  statusCode?: number
  isRetryable?: boolean
  responseHeaders?: Record<string, string | undefined>
  message?: string
}

type SessionError = {
  name?: string
  data?: unknown
}

const HTTP_STATUS_CLASS = {
  rate_limited: 429,
  client_error: 400,
  server_error: 500,
} as const

const SAFE_RESPONSE_HEADERS = [
  "retry-after",
  "retry-after-ms",
  "x-ratelimit-remaining",
  "x-ratelimit-limit",
  "x-ratelimit-reset",
  "request-id",
  "x-request-id",
] as const

const RESPONSE_HEADER_ATTRIBUTES: Record<string, string> = {
  "retry-after": "http.response.retry_after",
  "retry-after-ms": "http.response.retry_after_ms",
  "x-ratelimit-remaining": "llm.response.ratelimit.remaining",
  "x-ratelimit-limit": "llm.response.ratelimit.limit",
  "x-ratelimit-reset": "llm.response.ratelimit.reset",
  "request-id": "llm.response.request_id",
  "x-request-id": "llm.response.request_id",
}

export function httpStatusClass(statusCode: number | undefined): string | undefined {
  if (typeof statusCode !== "number") return undefined
  if (statusCode === HTTP_STATUS_CLASS.rate_limited) return "rate_limited"
  if (statusCode >= HTTP_STATUS_CLASS.server_error) return "server_error"
  if (statusCode >= HTTP_STATUS_CLASS.client_error) return "client_error"
  return "success"
}

export function apiErrorData(error: SessionError | undefined): ApiErrorData | undefined {
  if (error?.name !== "APIError" || typeof error.data !== "object" || error.data === null) {
    return undefined
  }
  return error.data as ApiErrorData
}

export function safeApiErrorAttributes(data: ApiErrorData | undefined): Record<string, string | number | boolean> {
  if (typeof data !== "object" || data === null) return {}

  const attributes: Record<string, string | number | boolean> = {}
  if (typeof data.statusCode === "number") {
    attributes["http.response.status_code"] = data.statusCode
    const statusClass = httpStatusClass(data.statusCode)
    if (statusClass) attributes["http.response.status_class"] = statusClass
  }
  if (typeof data.isRetryable === "boolean") {
    attributes["llm.retryable"] = data.isRetryable
  }
  if (typeof data.message === "string" && data.message) {
    attributes["error.message"] = truncate(data.message, 512)
  }

  const headers = data.responseHeaders
  if (typeof headers === "object" && headers !== null) {
    for (const name of SAFE_RESPONSE_HEADERS) {
      const value = headers[name]
      if (typeof value !== "string" || !value) continue
      attributes[RESPONSE_HEADER_ATTRIBUTES[name]] = truncate(value, 128)
    }
  }
  return attributes
}

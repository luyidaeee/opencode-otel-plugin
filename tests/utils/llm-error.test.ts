import { describe, expect, test } from "bun:test"
import { apiErrorData, httpStatusClass, safeApiErrorAttributes } from "../../src/utils/llm-error"

describe("httpStatusClass", () => {
  test("classifies rate limits, client errors, and server errors", () => {
    expect(httpStatusClass(200)).toBe("success")
    expect(httpStatusClass(429)).toBe("rate_limited")
    expect(httpStatusClass(404)).toBe("client_error")
    expect(httpStatusClass(503)).toBe("server_error")
    expect(httpStatusClass(undefined)).toBeUndefined()
  })
})

describe("apiErrorData", () => {
  test("extracts data only from APIError errors", () => {
    expect(apiErrorData({ name: "APIError", data: { statusCode: 429 } })).toEqual({ statusCode: 429 })
    expect(apiErrorData({ name: "OtherError", data: { statusCode: 429 } })).toBeUndefined()
    expect(apiErrorData(undefined)).toBeUndefined()
  })
})

describe("safeApiErrorAttributes", () => {
  test("records allowlisted metadata and skips everything else", () => {
    const attributes = safeApiErrorAttributes({
      statusCode: 429,
      isRetryable: true,
      message: "Too many requests",
      responseHeaders: {
        "retry-after": "30",
        "request-id": "req-123",
        "x-ratelimit-remaining": "17",
        "authorization": "Bearer secret-token",
        "x-sensitive-value": "do-not-record",
      },
      responseBody: "should-not-appear",
    })

    expect(attributes["http.response.status_code"]).toBe(429)
    expect(attributes["http.response.status_class"]).toBe("rate_limited")
    expect(attributes["llm.retryable"]).toBe(true)
    expect(attributes["error.message"]).toBe("Too many requests")
    expect(attributes["http.response.retry_after"]).toBe("30")
    expect(attributes["llm.response.request_id"]).toBe("req-123")
    expect(attributes["llm.response.ratelimit.remaining"]).toBe("17")

    expect(Object.keys(attributes).some((key) => key.includes("authorization"))).toBe(false)
    expect(Object.keys(attributes).some((key) => key.includes("x-sensitive-value"))).toBe(false)
    expect(Object.keys(attributes).some((key) => key.includes("body"))).toBe(false)
  })

  test("returns an empty record for missing payloads", () => {
    expect(safeApiErrorAttributes(undefined)).toEqual({})
  })
})

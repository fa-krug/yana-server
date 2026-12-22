import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseBlocks, plainTextOf } from "@/lib/aggregators/blocks/parser";

import { AI_COLUMNS } from "./columns";
import {
  AI_PROVIDERS,
  DEEPSEEK_API_URL,
  GEMINI_API_BASE_URL,
  MISTRAL_API_URL,
  OPENAI_DEFAULT_API_URL,
  OPENROUTER_API_URL,
  QWEN_API_URL,
} from "./providers";
import { AIClient, applyAiToBlocks, type AiRuntimeSettings } from "./run";

function makeSettings(overrides: Partial<AiRuntimeSettings> = {}): AiRuntimeSettings {
  const provider = overrides.activeAiProvider ?? "gemini";
  return {
    userId: "test-user",
    activeAiProvider: provider,
    aiMaxRetries: 3,
    aiRetryDelay: 0, // speed up tests by default
    aiRequestTimeout: 30,
    aiTemperature: 0.7,

    geminiEnabled: provider === "gemini",
    geminiApiKey: "test-key",
    geminiModel: "gemini-3-flash-preview",

    openaiEnabled: provider === "openai",
    openaiApiKey: "sk-test",
    openaiModel: "gpt-4o-mini",
    openaiApiUrl: "https://api.openai.com/v1",

    anthropicEnabled: provider === "anthropic",
    anthropicApiKey: "sk-ant-test",
    anthropicModel: "claude-sonnet-4-20250514",

    ...overrides,
  };
}

describe("applyAiToBlocks & AIClient processing", () => {
  const originalFetch = globalThis.fetch;

  // `run.ts` reaches no database at all: it reads a settings object it is handed
  // and calls `fetch`. This file used to migrate a temp database and re-import
  // the module per test, because `generateResponse()` ran a usage counter inside
  // `writeTransaction()` and that read the `getDb()` singleton -- fifteen cold
  // dynamic imports for a dependency the module no longer has. The counter is
  // gone (see "no request cap in front of a call" below), so the import is
  // static and the fixture with it.
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe("test_ai_client_retry assertions", () => {
    it("Gemini 429 should be retried and succeed on subsequent attempt", async () => {
      const settings = makeSettings({ activeAiProvider: "gemini", aiRetryDelay: 0 });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "hello" }] } }],
          }),
        });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: true, text: "hello" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("OpenAI 429 should be retried and succeed on subsequent attempt", async () => {
      const settings = makeSettings({ activeAiProvider: "openai", aiRetryDelay: 0 });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: "hello" } }],
          }),
        });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: true, text: "hello" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("Anthropic 429 should be retried and succeed on subsequent attempt", async () => {
      const settings = makeSettings({ activeAiProvider: "anthropic", aiRetryDelay: 0 });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            content: [{ text: "hello" }],
          }),
        });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: true, text: "hello" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("returns null after max retries exhausted", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false });
      // 1 initial attempt + 3 retries = 4 attempts
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("does NOT retry non-429 errors", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("reports providerUnauthorized on a 401 without retrying", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false, reason: "providerUnauthorized" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("reports providerUnauthorized on a 403 without retrying", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: "Forbidden",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false, reason: "providerUnauthorized" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("still reports plain providerError on a 500, distinct from providerUnauthorized", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
      });
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false, reason: "providerError" });
    });

    it("with maxRetries = 0, no retry is attempted", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 0,
        aiRetryDelay: 0,
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      fetchMock.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toMatchObject({ ok: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("stops retrying when the fixed 60s retry-time budget would be exceeded", async () => {
      // The retry-time budget is `MAX_RETRY_TIME_SECONDS`, a fixed constant
      // (60s) rather than a `user_settings` column -- there never was a
      // column in either spelling, and the setting-shaped surface that used
      // to read one always fell back to this same value regardless. So this
      // test drives real time forward with fake timers rather than shrinking
      // the budget itself, which is no longer a thing a caller can do.
      vi.useFakeTimers();
      try {
        const settings = makeSettings({
          activeAiProvider: "gemini",
          aiMaxRetries: 5,
          aiRetryDelay: 25,
        });
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock;

        fetchMock.mockResolvedValue({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
        });

        const client = new AIClient(settings);
        const resultPromise = client.generateResponse("test prompt");
        await vi.runAllTimersAsync();
        const result = await resultPromise;

        expect(result).toMatchObject({ ok: false });
        // Attempt 0: delay 25s, 25s <= 60s -> retry.
        // Attempt 1: delay 50s, 25s + 50s = 75s > 60s -> budget exceeded, stops.
        expect(fetchMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("test_ai_json_extraction assertions", () => {
    it("extracts json payload when response contains surrounding markdown fluff and checks Gemini schema payload", async () => {
      const userSettings = makeSettings({ activeAiProvider: "gemini" });
      // `ai_improve_writing` rather than `ai_summarize`: this test's subject is
      // the markdown-fenced JSON payload, and only a request that rewrites the
      // body asks for 'title'/'content' at all (see `wantsRewrite` in
      // `./run`). Summarize-only asks for 'summary' and nothing else.
      const options = { ai_improve_writing: true };

      let capturedUrl = "";
      let capturedBody:
        | {
            generationConfig?: {
              responseMimeType?: string;
              responseSchema?: { type?: string; properties?: Record<string, { type?: string }> };
              responseJsonSchema?: unknown;
            };
          }
        | undefined;

      globalThis.fetch = vi.fn().mockImplementation(async (url, init) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(init.body);

        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: `
                Wait, here is the JSON:
                \`\`\`json
                {
                    "title": "Clean Title",
                    "document": "Clean prose."
                }
                \`\`\`
                `,
                    },
                  ],
                },
              },
            ],
          }),
        };
      });

      const result = await applyAiToBlocks(
        { title: "Old", blocks: parseBlocks("<p>Old content</p>") },
        options,
        userSettings,
      );

      expect(result.title).toBe("Clean Title");
      expect(plainTextOf(result.blocks)).toBe("Clean prose.");

      expect(capturedUrl).toContain("generativelanguage.googleapis.com");
      const config = capturedBody?.generationConfig || {};
      const schema = config.responseSchema;
      expect(config.responseMimeType).toBe("application/json");
      expect(schema).toBeDefined();
      expect(config.responseJsonSchema).toBeUndefined();
      expect(schema?.type).toBe("OBJECT");
      expect(schema?.properties?.title.type).toBe("STRING");
      expect(schema?.properties?.document.type).toBe("STRING");
    });
  });

  describe("test_ai_client_logging assertions", () => {
    it("logs API request failures at warning level instead of error", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const settings = makeSettings({ activeAiProvider: "gemini", aiMaxRetries: 0 });
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
      });

      const client = new AIClient(settings);
      await client.generateResponse("test");

      expect(warnSpy).toHaveBeenCalled();
      for (const call of errorSpy.mock.calls) {
        const msg = String(call[0] || "");
        expect(msg).not.toContain("Request Error");
        expect(msg).not.toContain("API call failed");
      }
    });
  });

  describe("no request cap in front of a call", () => {
    /**
     * The per-user daily/monthly request caps, and the `ai_requests` table
     * that counted against them, were removed on the owner's instruction:
     * switched on, AI runs without a quota refusing it. These cases exist so
     * that stays true -- a reintroduced cap, or a stray counter, fails here.
     */
    it("lets an unbounded run of calls through, every one reaching the provider", async () => {
      const settings = makeSettings({ activeAiProvider: "gemini" });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      for (let i = 0; i < 25; i++) {
        expect(await client.generateResponse("test prompt")).toEqual({ ok: true, text: "ok" });
      }

      // 25 is past every default the old caps shipped with on a per-call basis
      // and well past any plausible small limit, so a cap of any shape would
      // have short-circuited before here.
      expect(fetchMock).toHaveBeenCalledTimes(25);
    });

    it("records nothing per call: no usage table remains to write to", async () => {
      const schema = await import("@/lib/db/schema");

      // The table is gone from the schema barrel, not merely unread. Left
      // behind, a future caller could start counting against it again without
      // anyone deciding to.
      expect("aiRequests" in schema).toBe(false);
    });

    it("cannot answer a limit reason at all", async () => {
      const settings = makeSettings({ activeAiProvider: "" });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      // The only failure arms left are noProvider / providerUnauthorized /
      // providerError -- the two limit reasons are off the union, so a caller
      // branching on them is a typecheck failure rather than dead code.
      expect(result).toEqual({ ok: false, reason: "noProvider" });
    });

    it("needs no userId on the settings row to make a call", async () => {
      const settings = makeSettings({ activeAiProvider: "gemini", userId: undefined });

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "hello" }] } }] }),
      } as Response);

      const client = new AIClient(settings);

      // It used to warn "usage limit not enforced for this call" here, because
      // a missing userId meant the counter had no key. With no counter there is
      // nothing to not-enforce, so this is an ordinary call now.
      expect(await client.generateResponse("test prompt")).toMatchObject({
        ok: true,
        text: "hello",
      });
    });
  });

  describe("a stale stored model id falls back to the registry default", () => {
    /**
     * `getAiStatus()` already runs every stored model id through
     * `resolveModel()` before rendering it, so `/ai` shows the *substituted*
     * current model for a row written before a registry refresh retired the
     * id it holds. `run.ts` must resolve the same way, or the actual
     * provider request goes out on the retired id -- a 404 from the
     * provider on every aggregation cycle, invisible anywhere but a job log.
     *
     * `gemini-1.5-flash` is a real case, not a hypothetical: migration
     * `0003_ai_model_defaults` changed only the column *default*, so every
     * `user_settings` row created before it still holds this phase-2 id,
     * which `providers.ts` no longer lists at all.
     */
    it("sends the registry's current default model, not a retired stored one", async () => {
      const provider = AI_PROVIDERS.find((p) => p.key === "gemini")!;
      const settings = makeSettings({
        activeAiProvider: "gemini",
        geminiEnabled: true,
        geminiApiKey: "k",
        geminiModel: "gemini-1.5-flash",
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      const result = await client.generateResponse("hi");

      expect(result).toEqual({ ok: true, text: "ok" });
      const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
      expect(calledUrl).toContain(provider.defaultModel);
      expect(calledUrl).not.toContain("gemini-1.5-flash");
    });
  });

  describe("agreeing with activeProvider() on which provider is active", () => {
    /**
     * The Step 5 fix: `activeAiProvider = "openai"` with `openaiEnabled =
     * false` is exactly the state a re-probe classifying the stored key
     * `unauthorized`, or an operator pressing Remove, leaves behind -- both
     * deliberately keep the preference (see `activeProvider()`'s doc comment
     * in `./columns`). Before this fix, `AIClient` read the raw
     * `activeAiProvider` column, passed its own guard, dispatched into
     * `callProvider()`, hit *that* function's `!enabled` check and reported
     * `providerError` -- "the provider failed" for a request nothing ever
     * sent -- while `/ai` (via `activeProvider()`) correctly showed no active
     * provider. The two must agree.
     */
    it("reports noProvider, and never calls fetch, when the active provider's flag is off", async () => {
      const settings = makeSettings({
        activeAiProvider: "openai",
        openaiEnabled: false,
        openaiApiKey: "sk-test",
      });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toEqual({ ok: false, reason: "noProvider" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("applyAiToBlocks reports the same noProvider failure, not providerError", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;

      const settings = makeSettings({
        activeAiProvider: "openai",
        openaiEnabled: false,
        openaiApiKey: "sk-test",
      });

      const result = await applyAiToBlocks(
        { title: "T", blocks: parseBlocks("<p>a</p>") },
        { ai_summarize: true },
        settings,
      );

      expect(result.outcome).toEqual({ status: "failed", reason: "noProvider" });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("still dispatches when the active provider's flag is on", async () => {
      const settings = makeSettings({
        activeAiProvider: "openai",
        openaiEnabled: true,
        openaiApiKey: "sk-test",
      });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "hello" } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toEqual({ ok: true, text: "hello" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("an empty stored openaiApiUrl falls back to the default, like the probe", () => {
    /**
     * `openaiApiUrl ?? DEFAULT` does not catch an *empty string* -- an
     * operator who cleared the field rather than leaving it untouched -- so
     * the request went to `https://` with nothing after it. `testOpenaiKey()`
     * (`./openai`) already guards this with `apiUrl?.trim() || DEFAULT`; the
     * table in `./run` now matches it.
     */
    it("uses the default endpoint when openaiApiUrl is an empty string", async () => {
      const settings = makeSettings({
        activeAiProvider: "openai",
        openaiEnabled: true,
        openaiApiKey: "sk-test",
        openaiApiUrl: "",
      });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "hello" } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      expect(result).toEqual({ ok: true, text: "hello" });
      const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
      expect(calledUrl).toBe(`${OPENAI_DEFAULT_API_URL}/chat/completions`);
    });

    it("uses the default endpoint when openaiApiUrl is whitespace-only", async () => {
      const settings = makeSettings({
        activeAiProvider: "openai",
        openaiEnabled: true,
        openaiApiKey: "sk-test",
        openaiApiUrl: "   ",
      });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "hello" } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      await client.generateResponse("test prompt");

      const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
      expect(calledUrl).toBe(`${OPENAI_DEFAULT_API_URL}/chat/completions`);
    });
  });

  describe("timer cleanup and the abort deadline covering the response body", () => {
    /**
     * Step 7. `AbortSignal.timeout()` replaced a hand-rolled
     * `AbortController` + `setTimeout(() => controller.abort(), …)` pair that
     * had two problems: `clearTimeout` was skipped on the `catch` path, and
     * even on the success path it only ever bounded receiving the *headers*
     * -- it fired the instant `fetch()` resolved, before any of the three
     * request shapes calls `response.json()`, so a provider that sent headers
     * and then stalled the body could hang indefinitely.
     */
    it("aborts a response whose body stalls past the timeout, rather than hanging", async () => {
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiRequestTimeout: 1, // 1s, so the test does not wait long
      });

      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const signal = init.signal!;
        return {
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              // The body "stalls": it never resolves on its own, exactly like
              // a provider that sent headers and then hung. Only the abort
              // signal firing settles this promise.
              signal.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        } as unknown as Response;
      });

      const client = new AIClient(settings);
      const result = await client.generateResponse("test prompt");

      // The stalled body is what raced against the timeout; a hang here would
      // fail this test on the suite's own timeout instead, which is exactly
      // the defect this step fixes.
      expect(result).toEqual({ ok: false, reason: "providerError" });
    }, 20_000);

    it("leaves no armed timer behind when an attempt throws", async () => {
      // Regression coverage for the `clearTimeout`-skipped-on-throw half of
      // the same defect: a manual timer left running after a rejected fetch
      // used to keep firing `controller.abort()` against a controller no
      // subsequent attempt reused. `AbortSignal.timeout()` has nothing to
      // leak -- there is no manual timer at all -- so a rejected attempt
      // followed by a real one on the next call must behave normally rather
      // than being disturbed by state left over from the first.
      const settings = makeSettings({
        activeAiProvider: "gemini",
        aiMaxRetries: 0,
      });

      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ candidates: [{ content: { parts: [{ text: "second call" }] } }] }),
        } as Response);
      globalThis.fetch = fetchMock;

      const client = new AIClient(settings);
      const first = await client.generateResponse("first");
      expect(first).toEqual({ ok: false, reason: "providerError" });

      const second = await client.generateResponse("second");
      expect(second).toEqual({ ok: true, text: "second call" });
    });
  });

  /**
   * The body read lives *inside* `requestWithRetry()`'s loop, and every case
   * here is a failure that used to escape it. Read against the log a real
   * `openrouter/free` reload produced -- three attempts, three unrelated
   * failures, none of them retried or explained.
   */
  describe("the body read is inside the retry loop, and a 200 is explained", () => {
    const openrouter = (overrides: Partial<AiRuntimeSettings> = {}) =>
      makeSettings({
        activeAiProvider: "openrouter",
        openrouterEnabled: true,
        openrouterApiKey: "sk-or-test",
        aiMaxRetries: 3,
        aiRetryDelay: 0,
        ...overrides,
      } as Partial<AiRuntimeSettings>);

    /** What undici rejects a body read with once `AbortSignal.timeout()` fires. */
    const timedOut = () =>
      new DOMException("The operation was aborted due to timeout", "TimeoutError");

    const answer = (content: string) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content } }] }),
      }) as unknown as Response;

    it("retries a request whose body read times out, instead of failing the article", async () => {
      // Attempt 1 of the real log: headers arrived, the free model streamed
      // the rewritten article too slowly, the deadline fired *during*
      // `response.json()`. With the read outside the loop that rejection
      // reached `generateResponse()`'s catch as "AI API call failed: The
      // operation was aborted due to timeout" and no retry ever happened.
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.reject(timedOut()),
        } as unknown as Response)
        .mockResolvedValueOnce(answer("second attempt"));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter()).generateResponse("test prompt");

      expect(result).toEqual({ ok: true, text: "second attempt" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("doubles the deadline after a timeout, up to the largest allowed timeout", async () => {
      // Production: "response body could not be read: The operation was
      // aborted due to timeout; retrying (attempt 2/3)" -- the second
      // identical timeout in a row. A model streaming a whole article back
      // takes as long the second time, so the retry gets more time instead.
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(timedOut())
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.reject(timedOut()),
        } as unknown as Response)
        .mockRejectedValueOnce(timedOut())
        .mockResolvedValueOnce(answer("fourth attempt"));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter({ aiRequestTimeout: 200 })).generateResponse(
        "p",
      );

      expect(result).toEqual({ ok: true, text: "fourth attempt" });
      expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toEqual([200_000, 400_000, 600_000, 600_000]);
      timeoutSpy.mockRestore();
    });

    it("keeps the deadline after a transport failure, which is not about time", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      globalThis.fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(answer("second attempt"));

      await new AIClient(openrouter({ aiRequestTimeout: 60 })).generateResponse("p");

      expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toEqual([60_000, 60_000]);
      timeoutSpy.mockRestore();
    });

    it("reports a recovered retry as a note, not a warning", async () => {
      // The retry is this client recovering on its own; only a failure the
      // retries could not fix goes out as a warning.
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      const log: string[] = [];
      globalThis.fetch = vi
        .fn()
        .mockRejectedValueOnce(timedOut())
        .mockResolvedValueOnce(answer("second attempt"));

      await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(warnSpy).not.toHaveBeenCalled();
      expect(infoSpy.mock.calls.join("\n")).toContain("retrying with a");
      expect(log.join("\n")).toContain("retrying with a");
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    });

    it("retries a request that times out before any headers arrive", async () => {
      const fetchMock = vi
        .fn()
        .mockRejectedValueOnce(timedOut())
        .mockResolvedValueOnce(answer("second attempt"));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter()).generateResponse("test prompt");

      expect(result).toEqual({ ok: true, text: "second attempt" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("retries a transport failure, and gives up after aiMaxRetries", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter({ aiMaxRetries: 2 })).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      // 1 initial attempt + 2 retries.
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("does not retry a 2xx body that is not JSON", async () => {
      // The body arrived whole; asking again does not change what the
      // provider meant by it. Distinct from the timeout above, which is
      // about *when*, not *whether*.
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError("Unexpected token < in JSON")),
      } as unknown as Response);
      globalThis.fetch = fetchMock;
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(log.join("\n")).toContain("Unexpected token");
    });

    it("names OpenRouter's in-body error on a 200, instead of a bare providerError", async () => {
      // Attempt 2 of the real log: `providerError` with nothing in the job
      // log to say why. OpenRouter reports an upstream model's failure as a
      // 200 carrying `{ error: { code, message } }` and no `choices`.
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ error: { code: 502, message: "Provider returned error" } }),
      } as unknown as Response);
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(log.join("\n")).toContain("code 502: Provider returned error");
    });

    it("explains a 200 whose message has no content", async () => {
      // A reasoning model that spent its answer in `reasoning` and stopped
      // on length. `"" ?? null` used to hand the empty string on to
      // `parseJsonAnswer()`, which reported "invalid JSON: ..." with nothing
      // after the colon.
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ finish_reason: "length", message: { content: "", reasoning: "Let me..." } }],
        }),
      } as unknown as Response);
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      const line = log.join("\n");
      expect(line).toContain("no message content");
      expect(line).toContain("finish_reason: length");
      expect(line).toContain("reasoning");
    });

    /** A reasoning model that spent its whole output budget thinking. */
    const reasoningExhausted = () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ finish_reason: "length", message: { content: "", reasoning: "Let me..." } }],
        }),
      }) as unknown as Response;

    /** A model that finished, but whose whole output was filed as thinking. */
    const reasoningOnly = (reasoning: string) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ finish_reason: "stop", message: { content: "", reasoning } }],
        }),
      }) as unknown as Response;

    const sentBody = (fetchMock: ReturnType<typeof vi.fn>, call: number) =>
      JSON.parse((fetchMock.mock.calls[call]?.[1] as { body: string }).body) as Record<
        string,
        unknown
      >;

    it("retries with thinking turned off when the model spent its budget thinking", async () => {
      // The production log: "AI provider answered with no message content
      // (finish_reason: length); the answer carried only a 'reasoning'
      // field", and the article kept its original content.
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(reasoningExhausted())
        .mockResolvedValueOnce(answer('{"title":"t"}'));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sentBody(fetchMock, 0)).not.toHaveProperty("reasoning");
      expect(sentBody(fetchMock, 1)).toMatchObject({
        reasoning: { enabled: false },
        response_format: { type: "json_object" },
        provider: { require_parameters: true },
      });
    });

    it("retries with thinking turned off when the answer stopped with only reasoning", async () => {
      // The second production shape: `finish_reason: "stop"`, empty
      // `content`, a populated `reasoning` -- the model finished, but all it
      // produced was classified as thinking.
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ finish_reason: "stop", message: { content: "", reasoning: "So..." } }],
          }),
        } as unknown as Response)
        .mockResolvedValueOnce(answer('{"title":"t"}'));
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sentBody(fetchMock, 1)).toMatchObject({ reasoning: { enabled: false } });
    });

    it("logs a reasoning-only answer it recovers from as info, not as a warning", async () => {
      // The production report: "AI provider answered with no message content
      // (finish_reason: stop); the answer carried only a 'reasoning' field"
      // went out as a warning on every such answer -- including the ones the
      // retry then recovered -- and monitoring counted each
      // as an ERROR. The step is still in the job log, as a note.
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ finish_reason: "stop", message: { content: "", reasoning: "So..." } }],
          }),
        } as unknown as Response)
        .mockResolvedValueOnce(answer('{"title":"t"}'));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse(
        "p",
        true,
      );

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(warn).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        "AI provider answered with no message content (finish_reason: stop, 5 reasoning chars); " +
          "the answer carried only a 'reasoning' field.",
      );
      expect(log.join("\n")).toContain("only a 'reasoning' field");
    });

    it("warns when every retry comes back empty as well", async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => reasoningExhausted());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("AI provider answered with no message content"),
      );
    });

    it("warns on a reasoning-only answer when the provider has no retry to make", async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => reasoningExhausted());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const settings = makeSettings({
        activeAiProvider: "deepseek",
        deepseekEnabled: true,
        deepseekApiKey: "sk-test",
        aiMaxRetries: 0,
      } as Partial<AiRuntimeSettings>);

      await new AIClient(settings).generateResponse("p", true);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("AI provider answered with no message content"),
      );
    });

    /**
     * A `fetch` standing in for one pinned model, answering by what it is
     * asked rather than by call order -- which is what tells a retry that
     * changes the failing thing from one that merely asks again.
     */
    const pinnedModel = (respond: (body: Record<string, unknown>) => unknown) =>
      vi
        .fn()
        .mockImplementation(async (_url: string, init: { body: string }) =>
          respond(JSON.parse(init.body) as Record<string, unknown>),
        );

    const thinkingIsOff = (body: Record<string, unknown>) =>
      (body.reasoning as { enabled?: boolean } | undefined)?.enabled === false;

    it("recovers a pinned model that stops after thinking unless its thinking is off", async () => {
      // The production failure that outlived four fixes:
      // nvidia/nemotron-3.5-super-vl:free, "finish_reason: stop, 98 completion
      // tokens, 361 reasoning chars" -- it thinks, stops, and never answers.
      // Capping the effort, asking again, raising the budget and dropping
      // response_format all left it thinking.
      const fetchMock = pinnedModel((body) =>
        thinkingIsOff(body)
          ? answer('{"title":"t"}')
          : reasoningOnly("We need to translate the title and the document."),
      );
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    });

    it("moves on to the capped retry when a mandatory reasoner refuses to stop thinking", async () => {
      const fetchMock = pinnedModel((body) => {
        if (thinkingIsOff(body)) {
          return {
            ok: false,
            status: 400,
            statusText: "Bad Request",
            json: async () => ({
              error: { code: 400, message: "Reasoning is mandatory for this endpoint" },
            }),
          };
        }
        return "reasoning" in body ? answer('{"title":"t"}') : reasoningExhausted();
      });
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse(
        "p",
        true,
      );

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(sentBody(fetchMock, 3)).toMatchObject({ reasoning: { effort: "low" } });
      expect(warn).not.toHaveBeenCalled();
      expect(log.join("\n")).toContain("Reasoning is mandatory for this endpoint");
    });

    it("does not retry when the first request itself is refused", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({ error: { message: "bad model" } }),
      } as unknown as Response);
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("AI API call failed with status 400: bad model");
    });

    it("logs what the model thought once no retry is left, apart from the warning", async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => reasoningOnly("So\n  what?"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      await new AIClient(openrouter()).generateResponse("p", true);

      expect(info).toHaveBeenCalledWith('The unanswered reasoning: "So what?"');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).not.toContain("So what?");
    });

    it("raises the output budget on every retry, never on the first request", async () => {
      // Without `max_tokens`, the endpoint's own default -- the budget that
      // had just run out -- applied again on each retry.
      const fetchMock = vi.fn().mockImplementation(async () => reasoningExhausted());
      globalThis.fetch = fetchMock;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      await new AIClient(openrouter()).generateResponse("p", true);

      expect(sentBody(fetchMock, 0)).not.toHaveProperty("max_tokens");
      for (const call of [1, 2, 3, 4]) {
        expect(sentBody(fetchMock, call)).toMatchObject({ max_tokens: 16000 });
      }
    });

    it("never retries with a smaller budget than the empty answer spent", async () => {
      const spent = (completionTokens: number) =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            model: "some/reasoner:free",
            usage: { completion_tokens: completionTokens },
            choices: [{ finish_reason: "length", message: { content: "", reasoning: "Hmm" } }],
          }),
        }) as unknown as Response;
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(spent(12000))
        .mockResolvedValueOnce(spent(30000))
        .mockResolvedValueOnce(answer('{"title":"t"}'));
      globalThis.fetch = fetchMock;
      vi.spyOn(console, "info").mockImplementation(() => {});

      await new AIClient(openrouter()).generateResponse("p", true);

      expect(sentBody(fetchMock, 1)).toMatchObject({ max_tokens: 24000 });
      expect(sentBody(fetchMock, 2)).toMatchObject({ max_tokens: 60000 });
    });

    it("names the routed model and what it spent when an answer is empty", async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: "some/reasoner:free",
          usage: { completion_tokens: 4096 },
          choices: [{ finish_reason: "length", message: { content: "", reasoning: "Hmm" } }],
        }),
      }));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      await new AIClient(openrouter()).generateResponse("p", true);

      expect(warn).toHaveBeenCalledWith(
        "AI provider answered with no message content (finish_reason: length, " +
          "model: some/reasoner:free, 4096 completion tokens, 3 reasoning chars); " +
          "the answer carried only a 'reasoning' field.",
      );
    });

    it("gives up after every retry, warning once", async () => {
      const fetchMock = vi.fn().mockImplementation(async () => reasoningExhausted());
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("changes one more thing on each retry, and drops both constraints on the last", async () => {
      const fetchMock = vi.fn().mockImplementation(async () => reasoningExhausted());
      globalThis.fetch = fetchMock;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});
      const log: string[] = [];

      await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p", true);

      const shapes = [0, 1, 2, 3, 4].map((call) => {
        const body = sentBody(fetchMock, call);
        // The two travel together: `require_parameters` exists for `response_format`.
        expect("provider" in body).toBe("response_format" in body);
        return { structured: "response_format" in body, reasoning: body.reasoning };
      });
      expect(shapes).toEqual([
        { structured: true, reasoning: undefined },
        { structured: true, reasoning: { enabled: false } },
        { structured: false, reasoning: { enabled: false } },
        { structured: true, reasoning: { effort: "low" } },
        { structured: false, reasoning: undefined },
      ]);
      expect(log.join("\n")).toContain(
        "(2 of 4), with thinking turned off and without the structured-output requirement.",
      );
    });

    it("skips the unstructured retry on a request that asked for no JSON", async () => {
      // Without `jsonMode` there is no `response_format` to drop, so the
      // second thinking-off retry would only repeat the first.
      const fetchMock = vi.fn().mockImplementation(async () => reasoningExhausted());
      globalThis.fetch = fetchMock;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("reads a JSON answer the provider filed under reasoning", async () => {
      const fetchMock = vi.fn().mockResolvedValue(reasoningOnly(' {"title":"t"}\n'));
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: true, text: '{"title":"t"}' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ["after its thinking", 'The user wants a title.\n{"title":"t","nested":{"a":1}}'],
      ["in a closing fence", 'Okay.\n```json\n{"title":"t","nested":{"a":1}}\n```\n'],
    ])("reads a JSON answer that ends a stopped reasoning field: %s", async (_name, reasoning) => {
      // The production log: "AI provider answered with no message content
      // (finish_reason: stop, model: nvidia/nemotron-3.5-super-vl:free, 132
      // completion tokens); the answer carried only a 'reasoning' field" --
      // on every retry, because the model's whole output, answer included,
      // was filed as thinking.
      const fetchMock = vi.fn().mockResolvedValue(reasoningOnly(reasoning));
      globalThis.fetch = fetchMock;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: true, text: '{"title":"t","nested":{"a":1}}' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it("never takes a trailing JSON draft from an answer that was cut off", async () => {
      globalThis.fetch = vi.fn().mockImplementation(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              finish_reason: "length",
              message: { content: "", reasoning: 'Draft:\n{"title":"draft"}' },
            },
          ],
        }),
      }));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
    });

    it.each([
      ["prose around a JSON draft", 'Maybe {"title":"draft"}? No, shorter.', true],
      ["a trailing JSON value that is not an object", 'So:\n["t"]', true],
      ["trailing JSON when no JSON was asked for", 'So:\n{"title":"t"}', false],
      ["a JSON value that is not an object", '["t"]', true],
      ["JSON when no JSON was asked for", '{"title":"t"}', false],
    ])("never takes reasoning for the answer: %s", async (_name, reasoning, jsonMode) => {
      globalThis.fetch = vi.fn().mockImplementation(async () => reasoningOnly(reasoning));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await new AIClient(openrouter()).generateResponse("p", jsonMode);

      expect(result).toEqual({ ok: false, reason: "providerError" });
    });

    it("does not retry an empty answer that did not stop on length", async () => {
      // Nothing about the request explains it, so a changed request would
      // not fix it either.
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ finish_reason: "stop", message: { content: "" } }] }),
      } as unknown as Response);
      globalThis.fetch = fetchMock;

      const result = await new AIClient(openrouter()).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not retry a reasoning-exhausted answer from a provider with no reasoning control", async () => {
      const fetchMock = vi.fn().mockImplementation(async () => reasoningExhausted());
      globalThis.fetch = fetchMock;
      const settings = makeSettings({
        activeAiProvider: "deepseek",
        deepseekEnabled: true,
        deepseekApiKey: "sk-test",
        aiMaxRetries: 0,
      } as Partial<AiRuntimeSettings>);

      const result = await new AIClient(settings).generateResponse("p", true);

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("logs the provider's own error.message on a refused status", async () => {
      // What `require_parameters` produces for a pinned model whose endpoint
      // lacks `response_format`: a 404 whose body says which parameter. The
      // status line alone ("Not Found") told the operator nothing.
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({
          error: { code: 404, message: "No endpoints found that support the requested parameters" },
        }),
      } as unknown as Response);
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(log.join("\n")).toContain(
        "status 404: code 404: No endpoints found that support the requested parameters",
      );
    });

    it("still fails over a refused status whose body cannot be read", async () => {
      // The existing status tests mock no `json()` at all; reading the error
      // body must never turn that into a thrown -- let alone retried --
      // failure of the request proper.
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
      } as unknown as Response);
      globalThis.fetch = fetchMock;
      const log: string[] = [];

      const result = await new AIClient(openrouter(), (m) => log.push(m)).generateResponse("p");

      expect(result).toEqual({ ok: false, reason: "providerError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(log.join("\n")).toContain("status 500: Internal Server Error");
    });
  });

  /**
   * **Every one of the seven registered providers, actually exercised.**
   *
   * Nothing before this block ever called `callMistral()`, `callQwen()` or
   * `callDeepseek()` -- the retry and json-extraction suites above only drive
   * `openai`/`anthropic`/`gemini`. That gap meant a seventh provider (or a typo
   * in one of these three's base URL or response parsing) would typecheck and
   * ship with nothing catching it at runtime. This iterates `AI_PROVIDERS`
   * itself (not a hand-written list of seven keys) so a future provider is
   * included automatically, stubs `fetch` with *that provider's own* response
   * shape, and asserts both the parsed text and the exact outbound URL --
   * against the exported `*_API_URL` constants in `./providers`, never a
   * hard-coded string, so a change to one of them is a single edit rather than
   * a test left asserting a stale value.
   */
  describe("generateResponse across every registered provider", () => {
    const responseShapeFor = (key: (typeof AI_PROVIDERS)[number]["key"], text: string): unknown => {
      switch (key) {
        case "anthropic":
          return { content: [{ type: "text", text }] };
        case "gemini":
          return { candidates: [{ content: { parts: [{ text }] } }] };
        default:
          // openai, mistral, qwen, deepseek, openrouter: the shared
          // OpenAI-compatible shape.
          return { choices: [{ message: { content: text } }] };
      }
    };

    const expectedUrlFor = (
      key: (typeof AI_PROVIDERS)[number]["key"],
      provider: (typeof AI_PROVIDERS)[number],
      apiKey: string,
    ): string => {
      switch (key) {
        case "openai":
          return `${OPENAI_DEFAULT_API_URL}/chat/completions`;
        case "anthropic":
          return "https://api.anthropic.com/v1/messages";
        case "gemini":
          // Built from `GEMINI_API_BASE_URL`, the same constant `run.ts`'s
          // `PROVIDER_REQUESTS` table and `callGemini()` read -- not a
          // hard-coded copy of the host, which is exactly the drift this
          // sweep exists to catch (see the module doc comment above).
          return `${GEMINI_API_BASE_URL}/${provider.defaultModel}:generateContent?key=${apiKey}`;
        case "mistral":
          return `${MISTRAL_API_URL}/chat/completions`;
        case "qwen":
          return `${QWEN_API_URL}/chat/completions`;
        case "deepseek":
          return `${DEEPSEEK_API_URL}/chat/completions`;
        case "openrouter":
          return `${OPENROUTER_API_URL}/chat/completions`;
      }
    };

    /**
     * The exact headers each provider's request carries, pinned **before**
     * Step 3 collapses the seven `callXxx()` methods into one table -- this is
     * the characterisation the plan's method calls for: a table that quietly
     * sends the wrong header to one provider is a paid-API-request bug with no
     * other test positioned to catch it.
     */
    const expectedHeadersFor = (
      key: (typeof AI_PROVIDERS)[number]["key"],
      apiKey: string,
    ): Record<string, string> => {
      switch (key) {
        case "anthropic":
          return {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
          };
        case "gemini":
          return { "Content-Type": "application/json" };
        default:
          // openai, mistral, qwen, deepseek, openrouter.
          return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
      }
    };

    it.each(AI_PROVIDERS.map((provider) => provider.key))(
      "calls %s with its own request shape and parses its own response shape",
      async (key) => {
        const provider = AI_PROVIDERS.find((p) => p.key === key);
        if (!provider) throw new Error(`no AI_PROVIDERS entry for "${key}"`);
        const columns = AI_COLUMNS[key];
        const apiKey = `test-${key}-key`;
        const text = `${key} reply`;

        const settings = makeSettings({
          activeAiProvider: key,
          [columns.enabled]: true,
          [columns.apiKey]: apiKey,
          [columns.model]: provider.defaultModel,
        } as Partial<AiRuntimeSettings>);

        const fetchMock = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => responseShapeFor(key, text),
        } as Response);
        globalThis.fetch = fetchMock;

        const client = new AIClient(settings);
        const result = await client.generateResponse("test prompt");

        expect(result).toEqual({ ok: true, text });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const calledUrl = fetchMock.mock.calls[0]?.[0] as string;
        expect(calledUrl).toBe(expectedUrlFor(key, provider, apiKey));

        const init = fetchMock.mock.calls[0]?.[1] as {
          method: string;
          headers: Record<string, string>;
          body: string;
          redirect: string;
          signal: AbortSignal;
        };
        expect(init.method).toBe("POST");
        expect(init.headers).toEqual(expectedHeadersFor(key, apiKey));
        // Every provider call refuses a redirect -- SSRF hardening for
        // OpenAI's operator-settable base URL, applied to every branch rather
        // than remembered per call site (CLAUDE.md's `redirect: "error"`
        // bullet).
        expect(init.redirect).toBe("error");
        expect(init.signal).toBeInstanceOf(AbortSignal);

        // **No output cap goes out**, on any provider but the one whose API
        // will not take a request without one. `aiMaxTokens` was removed with
        // the request caps, and it was the more damaging of the two: its
        // default was below what a rewritten article needs, so a longer one
        // came back truncated mid-JSON and the whole paid request was spent on
        // an answer that could not be parsed. A reintroduced cap would fail
        // here rather than only on a long article.
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (key === "anthropic") {
          // Required by the Messages API, so a constant rather than a setting.
          expect(body.max_tokens).toBe(16000);
          expect(body).toEqual({
            model: provider.defaultModel,
            messages: [{ role: "user", content: "test prompt" }],
            max_tokens: 16000,
            temperature: 0.7,
          });
        } else if (key === "gemini") {
          expect(body.generationConfig).not.toHaveProperty("maxOutputTokens");
          expect(body).toEqual({
            contents: [{ parts: [{ text: "test prompt" }] }],
            generationConfig: { temperature: 0.7 },
          });
        } else {
          expect(body).not.toHaveProperty("max_tokens");
          expect(body).not.toHaveProperty("max_completion_tokens");
          expect(body).toEqual({
            model: provider.defaultModel,
            messages: [{ role: "user", content: "test prompt" }],
            temperature: 0.7,
          });
        }
      },
    );

    /**
     * `jsonMode`'s effect on the wire, pinned per shape: every OpenAI-compatible
     * provider gets `response_format: { type: "json_object" }`, Gemini gets
     * `responseMimeType`, and Anthropic (whose `callAnthropic()` takes no
     * `jsonMode` parameter at all) sends neither -- its request is identical
     * with or without it. Characterised before Step 3 collapses the branches so
     * a provider silently losing this flag in the collapse fails here.
     */
    it.each(AI_PROVIDERS.map((provider) => provider.key))(
      "%s: jsonMode's effect on the request body",
      async (key) => {
        const provider = AI_PROVIDERS.find((p) => p.key === key)!;
        const columns = AI_COLUMNS[key];
        const apiKey = `test-${key}-key`;

        const settings = makeSettings({
          activeAiProvider: key,
          [columns.enabled]: true,
          [columns.apiKey]: apiKey,
          [columns.model]: provider.defaultModel,
        } as Partial<AiRuntimeSettings>);

        const fetchMock = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => responseShapeFor(key, "ok"),
        } as Response);
        globalThis.fetch = fetchMock;

        const client = new AIClient(settings);
        await client.generateResponse("test prompt", true, { type: "OBJECT" });

        const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as { body: string }).body) as Record<
          string,
          unknown
        >;

        if (key === "gemini") {
          expect(body).toMatchObject({
            generationConfig: {
              responseMimeType: "application/json",
              responseSchema: { type: "OBJECT" },
            },
          });
        } else if (key === "anthropic") {
          expect(body).not.toHaveProperty("response_format");
          expect(body).not.toHaveProperty("generationConfig");
        } else {
          expect(body).toMatchObject({ response_format: { type: "json_object" } });
        }

        // OpenRouter alone also has to be *told* that `response_format` is a
        // requirement -- its `require_parameters` routing option -- because
        // it drops a parameter the routed-to model lacks rather than
        // refusing, and `openrouter/free` lands on a different model every
        // request. Nobody else's routing has the concept, so nobody else's
        // body may carry the field.
        if (key === "openrouter") {
          expect(body).toMatchObject({ provider: { require_parameters: true } });
        } else {
          expect(body).not.toHaveProperty("provider");
        }
      },
    );

    it("openrouter: require_parameters is sent only in jsonMode", async () => {
      // `POST /api/v1/ai/prompt` calls `generateResponse()` without
      // `jsonMode`, and a pinned model whose endpoint lacks `temperature`
      // support must keep working there: with `require_parameters` on such a
      // request OpenRouter would refuse it outright ("No endpoints found")
      // where today it drops the parameter and answers.
      const settings = makeSettings({
        activeAiProvider: "openrouter",
        openrouterEnabled: true,
        openrouterApiKey: "sk-or-test",
      } as Partial<AiRuntimeSettings>);
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "ok" } }] }),
      } as Response);
      globalThis.fetch = fetchMock;

      await new AIClient(settings).generateResponse("test prompt");

      const body = JSON.parse((fetchMock.mock.calls[0]?.[1] as { body: string }).body) as Record<
        string,
        unknown
      >;
      expect(body).not.toHaveProperty("response_format");
      expect(body).not.toHaveProperty("provider");
    });
  });

  /**
   * The AI stage works on the block tree, so every case here builds one with
   * the real `parseBlocks()` rather than a literal: the point of the change is
   * that the stage consumes exactly what gets stored, and a hand-built tree
   * would not prove that pairing.
   */
  describe("applyAiToBlocks", () => {
    const BODY = '<section data-sanitized-class="article-content"><p>Body one.</p></section>';
    const LEAD = '<img src="yana-img://lead">';

    const blocksOf = (html: string) => parseBlocks(html, "https://example.com/a");
    const docOf = (html: string, title = "Original") => ({ title, blocks: blocksOf(html) });
    const openai = () =>
      makeSettings({ activeAiProvider: "openai", openaiEnabled: true, openaiApiKey: "sk-test" });

    /** OpenAI-shaped answer; returns a getter for the request body it saw. */
    function respondWith(payload: Record<string, string>): () => string {
      let sent = "";
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        sent = String(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }),
        } as Response;
      });
      return () => sent;
    }

    /** The notation the model was actually shown, pulled back out of the body. */
    function documentSent(body: string): string {
      const outer = JSON.parse(body) as { messages: { content: string }[] };
      const prompt = outer.messages[0].content;
      const input = prompt.slice(prompt.lastIndexOf("\n\nInput:\n") + "\n\nInput:\n".length);
      return (JSON.parse(input) as { document?: string; text?: string }).document ?? "";
    }

    describe("what crosses the wire", () => {
      it("sends the block notation, not HTML", async () => {
        const sent = respondWith({ title: "T", document: "Rewritten." });

        await applyAiToBlocks(docOf(BODY), { ai_improve_writing: true }, openai());

        // The wrappers, classes and tags the HTML form paid for on every
        // article are simply not part of the format any more.
        expect(sent()).not.toContain("article-content");
        expect(sent()).not.toContain("<section");
        expect(sent()).not.toContain("data-sanitized");
        expect(documentSent(sent())).toBe("Body one.");
      });

      it("sends no URL, only an index the model cannot dereference", async () => {
        const sent = respondWith({ title: "T", document: "x" });
        const html = '<p>See <a href="https://tracker.example.com/x?utm=1">this</a>.</p>';

        await applyAiToBlocks(docOf(html), { ai_translate: true }, openai());

        expect(sent()).not.toContain("tracker.example.com");
        expect(documentSent(sent())).toContain("(L0)");
      });

      it("sends no image ref, embed or code, only placeholders", async () => {
        const sent = respondWith({ title: "T", document: "x" });
        const html = `${LEAD}<pre><code>rm -rf /tmp/x</code></pre><p>Text.</p>`;

        await applyAiToBlocks(docOf(html), { ai_improve_writing: true }, openai());

        expect(sent()).not.toContain("yana-img://");
        expect(sent()).not.toContain("rm -rf");
        expect(documentSent(sent())).toMatch(/\[\[M\d+\]\]/);
      });

      it("sends plain text and asks only for a summary when that is all that was asked", async () => {
        const sent = respondWith({ summary: "S." });

        await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(sent()).toContain("the key 'summary'");
        expect(sent()).not.toContain("'document'");
        expect(sent()).toContain("do not reproduce the article");
        // No notation spec either: nothing comes back in it.
        expect(sent()).not.toContain("[[M7]]");
      });

      it("teaches the notation only when the document has to come back", async () => {
        const sent = respondWith({ title: "T", document: "x" });

        await applyAiToBlocks(docOf(BODY), { ai_improve_writing: true }, openai());

        expect(sent()).toContain("blank line separates blocks");
        expect(sent()).toContain("[[M7]]");
      });
    });

    describe("restructuring is allowed", () => {
      it("accepts a different number of blocks than it was given", async () => {
        respondWith({ title: "T", document: "## New heading\n\nOne.\n\nTwo.\n\nThree." });

        const result = await applyAiToBlocks(
          docOf("<p>a</p><p>b</p>"),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "applied" });
        expect(result.blocks.map((b) => b.kind)).toEqual([
          "heading",
          "paragraph",
          "paragraph",
          "paragraph",
        ]);
      });

      it("accepts structure the input never had", async () => {
        respondWith({ title: "T", document: "- one\n- two\n\n> quoted" });

        const result = await applyAiToBlocks(
          docOf("<p>flat prose</p>"),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.blocks.map((b) => b.kind)).toEqual(["list", "blockquote"]);
      });

      it("tells the model the structure is its to change", async () => {
        const sent = respondWith({ title: "T", document: "x" });

        await applyAiToBlocks(docOf(BODY), { ai_improve_writing: true }, openai());

        expect(sent()).toContain("merge, split and reorder");
      });
    });

    describe("what restructuring may not touch", () => {
      it("keeps the lead media first even when the model moves it", async () => {
        // Clients hoist block 0 when it is an image, so a relocated lead image
        // silently changes what a timeline shows.
        respondWith({ title: "T", document: "Prose first now.\n\n[[M0]]" });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.blocks[0]).toMatchObject({ kind: "image", ref: "yana-img://lead" });
      });

      it("does not duplicate the lead media when the model keeps it in place", async () => {
        // The normal path, and the one the three positional assertions below
        // could not see: `textToBlocks()` returns a *fresh* object for an image
        // (its caption is rewritable), so an identity test read "the model
        // dropped it" and prepended a second copy. One image in, two out, in
        // every AI rewrite of an article with a lead image.
        // Echo the document straight back, placeholder intact -- what a
        // well-behaved rewrite looks like.
        globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
          const prompt = (JSON.parse(String(init.body)) as { messages: { content: string }[] })
            .messages[0].content;
          const marker = "\n\nInput:\n";
          const input = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as {
            document: string;
          };
          return {
            ok: true,
            status: 200,
            json: async () => ({
              choices: [
                { message: { content: JSON.stringify({ title: "T", document: input.document }) } },
              ],
            }),
          } as Response;
        });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.blocks.filter((b) => b.kind === "image")).toHaveLength(1);
        expect(result.blocks[0]).toMatchObject({ kind: "image", ref: "yana-img://lead" });
      });

      it("does not duplicate the lead media when the model emits its placeholder twice", async () => {
        respondWith({ title: "T", document: "[[M0]]\n\nProse.\n\n[[M0]]" });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        // A duplicated thumbnail is the same defect as a moved one.
        expect(result.blocks.filter((b) => b.kind === "image")).toHaveLength(1);
        expect(result.blocks[0]).toMatchObject({ kind: "image", ref: "yana-img://lead" });
      });

      it("puts the lead media back when the model drops it entirely", async () => {
        respondWith({ title: "T", document: "Only prose." });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.blocks[0]).toMatchObject({ kind: "image", ref: "yana-img://lead" });
      });

      it("restores an image ref verbatim rather than whatever the model wrote", async () => {
        // The model never saw the ref, so it cannot have rewritten it -- this
        // pins that the placeholder resolves from the table, not the answer.
        respondWith({ title: "T", document: "[[M0]]\n\nText." });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.blocks[0]).toMatchObject({ ref: "yana-img://lead" });
      });

      it("reports dropped media to the job log rather than losing it silently", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "T", document: "Just prose." });
        const onLog = vi.fn();

        await applyAiToBlocks(
          docOf(`<p>a</p><hr><pre><code>x</code></pre>`),
          { ai_improve_writing: true },
          openai(),
          onLog,
        );

        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("dropped"));
      });

      it("flags droppedMedia when a non-lead placeholder is genuinely lost", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "T", document: "Just prose." });

        const result = await applyAiToBlocks(
          docOf(`<p>a</p><hr><pre><code>x</code></pre>`),
          { ai_improve_writing: true },
          openai(),
        );

        // `handleAggregateJob()` reads this to withhold the content
        // fingerprint so the next run retries rather than matching the
        // unchanged source and losing the media forever.
        expect(result.droppedMedia).toBe(true);
      });

      it("does not flag droppedMedia when the only dropped placeholder is the lead media pinLeadMedia recovered", async () => {
        respondWith({ title: "T", document: "Only prose." });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        // pinLeadMedia() above already put the lead image back at index 0
        // deterministically, so the document that was actually stored is not
        // missing anything -- withholding the fingerprint here would just
        // make an ordinary rewrite (many models omit the lead placeholder) a
        // recurring paid request for no reason.
        expect(result.blocks[0]).toMatchObject({ kind: "image", ref: "yana-img://lead" });
        expect(result.droppedMedia).toBe(false);
      });

      it("does not flag droppedMedia when nothing was dropped", async () => {
        respondWith({ title: "T", document: "[[M0]]\n\nRewritten prose." });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
        );

        expect(result.droppedMedia).toBe(false);
      });

      const CAPTIONED_LEAD =
        '<figure><img src="yana-img://lead"><figcaption>Lead caption</figcaption></figure>';

      it("does not report a caption loss on the lead media, because pinLeadMedia restores it verbatim", async () => {
        // Regression: `pinLeadMedia()` always substitutes the *input's* own
        // lead block (caption included), discarding whatever the model
        // returned for that slot -- so a model that reproduces `[[M0]]` with
        // its caption stripped ends up with a fully captioned stored article
        // anyway. Reporting a caption loss here would be a false positive:
        // the opposite direction of the silent losses this feature exists to
        // report, but the same class of bug -- the log disagreeing with what
        // was actually stored.
        respondWith({ title: "T", document: "[[M0]]\n\nRewritten prose." });
        const onLog = vi.fn();

        const result = await applyAiToBlocks(
          docOf(`${CAPTIONED_LEAD}${BODY}`),
          { ai_improve_writing: true },
          openai(),
          onLog,
        );

        // The stored article really does keep the original caption.
        expect(result.blocks[0]).toMatchObject({
          kind: "image",
          ref: "yana-img://lead",
          caption: [expect.objectContaining({ text: "Lead caption" })],
        });
        expect(onLog).not.toHaveBeenCalledWith(expect.stringContaining("caption"));
      });

      it("still reports a caption loss on a non-lead image", async () => {
        respondWith({ title: "T", document: "[[M0]]\n\nSome prose.\n\n[[M1]]" });
        const onLog = vi.fn();

        // Lead media (M0, no caption) plus a second, non-lead image (M1) that
        // has a caption in the input but comes back caption-less.
        const result = await applyAiToBlocks(
          docOf(
            `${LEAD}<p>x</p><figure><img src="yana-img://second">` +
              `<figcaption>Second caption</figcaption></figure>`,
          ),
          { ai_improve_writing: true },
          openai(),
          onLog,
        );

        const second = result.blocks.find(
          (b) => b.kind === "image" && b.ref === "yana-img://second",
        );
        expect(second).toMatchObject({ caption: [] });
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("caption on 1 image"));
      });

      it("reports a lead media drop as droppedMedia: false but still reports a distinct non-lead caption loss", async () => {
        // Combined case: the model drops the lead placeholder entirely
        // (recovered by pinLeadMedia, not a real loss) *and* strips the
        // caption off a different, non-lead image (a real loss). The two
        // reports must not be conflated.
        respondWith({ title: "T", document: "Some prose.\n\n[[M1]]" });
        const onLog = vi.fn();

        const result = await applyAiToBlocks(
          docOf(
            `${CAPTIONED_LEAD}<p>x</p><figure><img src="yana-img://second">` +
              `<figcaption>Second caption</figcaption></figure>`,
          ),
          { ai_improve_writing: true },
          openai(),
          onLog,
        );

        expect(result.blocks[0]).toMatchObject({
          kind: "image",
          ref: "yana-img://lead",
          caption: [expect.objectContaining({ text: "Lead caption" })],
        });
        expect(result.droppedMedia).toBe(false);
        const second = result.blocks.find(
          (b) => b.kind === "image" && b.ref === "yana-img://second",
        );
        expect(second).toMatchObject({ caption: [] });
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("caption on 1 image"));
      });
    });

    describe("the summary", () => {
      it("becomes a summary block after the lead media", async () => {
        respondWith({ summary: "The gist." });

        const result = await applyAiToBlocks(
          docOf(`${LEAD}${BODY}`),
          { ai_summarize: true },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "applied" });
        expect(result.blocks[0].kind).toBe("image");
        expect(result.blocks[1]).toMatchObject({
          kind: "summary",
          blocks: [{ kind: "paragraph" }],
        });
        expect(plainTextOf([result.blocks[1]])).toBe("The gist.");
      });

      it("comes first when there is no lead media", async () => {
        respondWith({ summary: "S." });

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(result.blocks[0].kind).toBe("summary");
      });

      it("keeps a two-paragraph answer inside the one block", async () => {
        respondWith({ summary: "First.\n\nSecond." });

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(result.blocks[0]).toMatchObject({
          kind: "summary",
          blocks: [{ kind: "paragraph" }, { kind: "paragraph" }],
        });
      });

      it("leaves the article intact", async () => {
        respondWith({ summary: "S." });

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(plainTextOf(result.blocks)).toContain("Body one.");
      });

      it("keeps the original title, which a summarize-only request never asked about", async () => {
        respondWith({ title: "Model's own title", summary: "S." });

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(result.title).toBe("Original");
      });
    });

    describe("failure arms", () => {
      it("reports skipped when no AI option is set", async () => {
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock;

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: false }, openai());

        expect(result.outcome).toEqual({ status: "skipped" });
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("reports failed, not skipped, when AI was asked for with no provider", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});

        const result = await applyAiToBlocks(
          docOf(BODY),
          { ai_summarize: true },
          makeSettings({ activeAiProvider: "" }),
        );

        expect(result.outcome).toEqual({ status: "failed", reason: "noProvider" });
      });

      it("keeps the article when the answer is not JSON", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        globalThis.fetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: "not json at all" } }] }),
        } as Response);

        const input = docOf(BODY);
        const result = await applyAiToBlocks(input, { ai_improve_writing: true }, openai());

        expect(result.outcome).toEqual({ status: "failed", reason: "invalidJson" });
        expect(result.blocks).toEqual(input.blocks);
        expect(result.title).toBe("Original");
      });

      it("reports the provider's own reason on a rejected credential", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        globalThis.fetch = vi
          .fn()
          .mockResolvedValue({ ok: false, status: 401, statusText: "Unauthorized" } as Response);

        const result = await applyAiToBlocks(docOf(BODY), { ai_summarize: true }, openai());

        expect(result.outcome).toEqual({
          status: "failed",
          reason: "providerUnauthorized",
        });
      });

      it("reports a rewrite whose document did not come back, and keeps the title as it was", async () => {
        // The defect a user reported as "reload only translates the title": the
        // answer's title used to be applied on its own, the source blocks
        // stored beside it and the outcome reported as `applied` -- a
        // translated title over an untranslated body, on a green job with
        // nothing in its log.
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "Übersetzter Titel" });
        const onLog = vi.fn();

        const input = docOf(BODY);
        const result = await applyAiToBlocks(
          input,
          { ai_translate: true, ai_translate_language: "German" },
          openai(),
          onLog,
        );

        expect(result.outcome).toEqual({ status: "failed", reason: "missingDocument" });
        expect(result.title).toBe("Original");
        expect(result.blocks).toEqual(input.blocks);
        expect(result.requested).toBe(true);
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("no rewritten document"));
      });

      it.each([
        ["an empty document", ""],
        ["notation that reads as no blocks at all", "   \n\n  "],
      ])("reports %s the same way as an absent one", async (_label, document) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "Übersetzter Titel", document });

        const input = docOf(BODY);
        const result = await applyAiToBlocks(
          input,
          { ai_translate: true, ai_translate_language: "German" },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "failed", reason: "missingDocument" });
        expect(result.title).toBe("Original");
        expect(result.blocks).toEqual(input.blocks);
      });

      it("says on the job's log that it ran, what it was asked for and what changed", async () => {
        // The line whose absence made this bug a guessing game: a job log that
        // read "reloaded article content" and nothing else could not say
        // whether the stage had run at all.
        respondWith({ title: "Übersetzter Titel", document: "Absatz eins.\n\nAbsatz zwei." });
        const onLog = vi.fn();

        const result = await applyAiToBlocks(
          docOf(BODY),
          { ai_translate: true, ai_translate_language: "German" },
          openai(),
          onLog,
        );

        expect(result.outcome).toEqual({ status: "applied" });
        expect(onLog).toHaveBeenCalledWith(
          "AI (translate) applied to 'Original': document 1 -> 2 blocks, title rewritten",
        );
      });

      it("names every option it was asked for, and reports a title left alone", async () => {
        respondWith({ title: "Original", document: "Rewritten.", summary: "Kurzfassung." });
        const onLog = vi.fn();

        await applyAiToBlocks(
          docOf(BODY),
          { ai_summarize: true, ai_improve_writing: true, ai_translate: true },
          openai(),
          onLog,
        );

        expect(onLog).toHaveBeenCalledWith(
          "AI (summarize+improve+translate) applied to 'Original': " +
            "document 1 -> 1 blocks, title unchanged, summary added",
        );
      });

      it("fails a translation whose document came back unchanged, rather than storing it", async () => {
        // The remaining shape of "reload only translates the title": a model
        // that translates the title and echoes the document back. The echo
        // parses perfectly, so before this it was stored over the article and
        // the job reported success.
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const onLog = vi.fn();

        // Two passes: the first learns the notation the model is shown, the
        // second answers with exactly that -- an echo, built from the real
        // document rather than from a guess at what it looks like.
        const seen = respondWith({ title: "T", document: "Rewritten." });
        const input = docOf(BODY);
        const options = { ai_translate: true, ai_translate_language: "German" };
        await applyAiToBlocks(input, options, openai());
        const echo = documentSent(seen());
        expect(echo).not.toBe("");

        respondWith({ title: "Übersetzter Titel", document: echo });
        const result = await applyAiToBlocks(input, options, openai(), onLog);

        expect(result.outcome).toEqual({ status: "failed", reason: "documentUnchanged" });
        expect(result.title).toBe("Original");
        expect(result.blocks).toEqual(input.blocks);
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("unchanged"));
      });

      it("keeps an improve-writing answer that came back unchanged, and says so in the log", async () => {
        // "This reads fine as it is" is a legitimate answer to that request,
        // unlike to a translation -- so a note, not a failure.
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const onLog = vi.fn();

        const seen = respondWith({ title: "T", document: "Rewritten." });
        const input = docOf(BODY);
        await applyAiToBlocks(input, { ai_improve_writing: true }, openai());
        const echo = documentSent(seen());

        respondWith({ title: "Same title", document: echo });
        const result = await applyAiToBlocks(input, { ai_improve_writing: true }, openai(), onLog);

        expect(result.outcome).toEqual({ status: "applied" });
        expect(result.title).toBe("Same title");
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("unchanged"));
      });

      it("tells the model the document must not come back in its original language", async () => {
        const sent = respondWith({ title: "T", document: "Übersetzt." });

        await applyAiToBlocks(
          docOf(BODY),
          { ai_translate: true, ai_translate_language: "German" },
          openai(),
        );

        const prompt = JSON.parse(sent()).messages[0].content as string;
        expect(prompt).toContain("Every line of the document must come back in German");
        expect(prompt).toContain("quoted lines");
        expect(prompt).toContain("not an acceptable answer");
      });

      it("keeps a rewrite that came back when the requested summary did not", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "New title", document: "Rewritten prose." });
        const onLog = vi.fn();

        const result = await applyAiToBlocks(
          docOf(BODY),
          { ai_summarize: true, ai_improve_writing: true },
          openai(),
          onLog,
        );

        // `degraded`, not `failed`: a rewrite genuinely came back and is kept
        // (`title`/`blocks` below are not `input` echoed back), so a caller
        // must not treat this the way it treats a fully failed request -- see
        // `ApplyAiOutcome`'s doc comment.
        expect(result.outcome).toEqual({ status: "degraded", reason: "missingSummary" });
        expect(result.title).toBe("New title");
        expect(plainTextOf(result.blocks)).toContain("Rewritten prose.");
        expect(onLog).toHaveBeenCalledWith(expect.stringContaining("no summary"));
      });

      it("leaves a summarize-only article untouched when the summary did not come back", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        respondWith({ title: "New title", document: "Rewritten." });

        const input = docOf(BODY);
        const result = await applyAiToBlocks(input, { ai_summarize: true }, openai());

        // Nothing else was asked for, so a volunteered title and document are
        // answers to a different question.
        expect(result.outcome).toEqual({ status: "failed", reason: "missingSummary" });
        expect(result.title).toBe("Original");
        expect(result.blocks).toEqual(input.blocks);
      });

      it("skips an article with no blocks at all", async () => {
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock;

        const result = await applyAiToBlocks(
          { title: "T", blocks: [] },
          { ai_summarize: true },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "skipped" });
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    describe("the feed's own extra instruction", () => {
      it("is sent, delimited, ahead of the output contract", async () => {
        const sent = respondWith({ title: "T", document: "x" });

        await applyAiToBlocks(
          docOf(BODY),
          { ai_custom_prompt: true, ai_custom_prompt_text: "Keep it playful." },
          openai(),
        );

        const body = sent();
        expect(body).toContain("Keep it playful.");
        expect(body.indexOf("Keep it playful.")).toBeLessThan(body.indexOf("in the notation"));
      });

      it("counts as a rewrite on its own, since it is free-form", async () => {
        const sent = respondWith({ title: "T", document: "x" });

        await applyAiToBlocks(
          docOf(BODY),
          { ai_custom_prompt: true, ai_custom_prompt_text: "Do a thing." },
          openai(),
        );

        expect(sent()).toContain("'document'");
      });

      it("is a no-op when the box is checked but the text is empty", async () => {
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock;

        const result = await applyAiToBlocks(
          docOf(BODY),
          { ai_custom_prompt: true, ai_custom_prompt_text: "   " },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "skipped" });
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("is a no-op when text is present but the box is unchecked", async () => {
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock;

        const result = await applyAiToBlocks(
          docOf(BODY),
          { ai_custom_prompt: false, ai_custom_prompt_text: "Ignore me." },
          openai(),
        );

        expect(result.outcome).toEqual({ status: "skipped" });
        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    describe("translation", () => {
      it("names the target language and protects the link indices", async () => {
        const sent = respondWith({ title: "T", document: "x" });

        await applyAiToBlocks(
          docOf(BODY),
          { ai_translate: true, ai_translate_language: "German" },
          openai(),
        );

        expect(sent()).toContain("to German");
        expect(sent()).toContain("never the (L...) index");
      });

      it("applies the translated title", async () => {
        respondWith({ title: "Übersetzt", document: "Übersetzter Text." });

        const result = await applyAiToBlocks(docOf(BODY), { ai_translate: true }, openai());

        expect(result.title).toBe("Übersetzt");
        expect(plainTextOf(result.blocks)).toContain("Übersetzter Text.");
      });
    });
  });
});

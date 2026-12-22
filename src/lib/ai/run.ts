import { plainTextOf } from "@/lib/aggregators/blocks/plain-text";
import type { Block } from "@/lib/aggregators/blocks/types";
import type { UserSettings } from "@/lib/db/schema";

import { blocksToText, textToBlocks } from "./block-text";
import { AI_ADVANCED_BOUNDS } from "./bounds";
import { AI_COLUMNS, activeProvider, resolveModel } from "./columns";
import type { AiProviderKey } from "./providers";
import {
  DEEPSEEK_API_URL,
  GEMINI_API_BASE_URL,
  MISTRAL_API_URL,
  OPENAI_DEFAULT_API_URL,
  OPENROUTER_API_URL,
  QWEN_API_URL,
  providerByKey,
} from "./providers";

/**
 * What `AIClient` and `applyAiToBlocks` accept for a user's AI configuration.
 *
 * `getSettings()`'s real row is `UserSettings` -- camelCase, one field per
 * column -- so `Partial<UserSettings>` covers every production caller:
 * `aggregate.ts`, `reload.ts` and `POST /api/v1/ai/prompt` all pass a full
 * Drizzle `UserSettings` row.
 *
 * **There used to be a parallel snake_case surface here too** -- every field
 * also readable under its snake_case column name
 * (`this.settings.aiMaxRetries ?? this.settings.ai_max_retries`), 29 fields and
 * 38 fallback chains, kept "for whatever *does* hand this a snake_case row."
 * Nothing does: every production caller reads a Drizzle row, camelCase by
 * construction, and the only object literals using the snake_case keys were
 * raw-SQL row assertions in tests (reading a column back from SQLite, not
 * constructing an `AiRuntimeSettings`). Deleted along with it:
 * `aiMaxRetryTime`/`ai_max_retry_time` had **no column in either spelling** --
 * see `MAX_RETRY_TIME_SECONDS` below for where that budget lives now.
 */
export type AiRuntimeSettings = Partial<UserSettings>;

/** The JSON body an AI provider's chat/completion endpoint is POSTed. */
export type AiRequestBody = Record<string, unknown>;

/**
 * Thrown by `requestWithRetry()` on a 401 or 403 from the provider -- the
 * credential itself was rejected, not a transient failure. Not retried (same
 * as every other non-429 status), and deliberately a distinct type from a
 * plain failure so `generateResponse()`'s catch can tell "the stored key is
 * bad" from "something else went wrong" without threading a status code
 * through every intermediate `callXxx()` method.
 */
export class ProviderUnauthorizedError extends Error {}

export type AiGenerationResult =
  | { ok: true; text: string }
  | { ok: false; reason: "noProvider" | "providerUnauthorized" | "providerError" };

/**
 * The `max_tokens` Anthropic's Messages API requires, since it is the one
 * provider here that will not accept a request without a ceiling. 16000 rather
 * than a model's full output limit because these requests are not streamed, and
 * a non-streaming request that asks for a very large answer can exceed the
 * API's own request timeout before any of it comes back. It is deliberately far
 * above the longest article this stage sends, so it is a safety limit and never
 * a truncation point.
 */
const ANTHROPIC_MAX_TOKENS = 16000;

/**
 * The smallest `max_tokens` a retry after a reasoning-only answer sends --
 * the one place an OpenAI-compatible request carries an output limit, and it
 * is a floor on the budget rather than a cap on the answer.
 *
 * The first request sends none (see `callOpenaiCompatible()`), so the routed-to
 * endpoint applies its own default -- and a reasoning model that answers with
 * nothing but `reasoning` and `finish_reason: "length"` has just shown that
 * default is too small for this prompt. Retrying without a number cannot
 * change that, and a capped retry alone cannot either: OpenRouter sizes
 * `reasoning.effort` as a share of the request's `max_tokens`, so `"low"` with no `max_tokens` is a share of the very budget that ran out.
 * OpenRouter's own guidance for this shape is to "set max_tokens well above the
 * expected reasoning length", and a request carrying one is routed only to
 * endpoints that can answer at that length. 16000 for the reason
 * {@link ANTHROPIC_MAX_TOKENS} is 16000: far above any article this stage
 * sends, and small enough for a non-streamed answer. A retry never sends less
 * than twice what the empty answer reported spending (`usage.completion_tokens`),
 * so it can only ever raise the budget it replaces, never lower it.
 */
const REASONING_RETRY_MIN_OUTPUT_TOKENS = 16000;

/**
 * The fixed ceiling on how long `requestWithRetry()` will keep backing off a
 * 429 before giving up, in seconds.
 *
 * **A named constant, not a `user_settings` column, and that is a deliberate
 * ruling.** There is no `aiMaxRetryTime`/`ai_max_retry_time` column in either
 * spelling -- the setting-shaped surface that used to read one always fell
 * back to this same value, so the "setting" never actually varied. Adding a
 * column now would reverse the direction the rest of this module's tuning
 * values already went: the per-user request caps and `aiMaxTokens` were both
 * removed outright (see `generateResponse()`'s doc comment) on the owner's
 * explicit instruction that AI, once switched on, runs without knobs refusing
 * work. A seventh retry-budget knob would be exactly that kind of knob. `60` is
 * also the only value this has ever had in production: the Django original
 * this was ported from read it as `getattr(self.settings, "ai_max_retry_time",
 * 60)`, always falling through to the default.
 *
 * **It does not bound `aiMaxRetries` on its own.** The check below is
 * `waitSeconds > 0 && elapsed + waitSeconds > maxRetryTime`, so with
 * `aiRetryDelay = 0` (a legal setting) this budget is never consulted and
 * every configured retry runs. That is why `./bounds`' ceiling of 10 on
 * `maxRetries` is load-bearing rather than redundant -- see its own note.
 */
const MAX_RETRY_TIME_SECONDS = 60;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Mirrors `err?.message || err` for a caught value of unknown shape. */
function describeError(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    const message = (err as Record<string, unknown>).message;
    if (typeof message === "string" && message) {
      return message;
    }
  }
  return String(err);
}

/**
 * Whether a rejection from `fetch()` or from reading its body is one a second
 * attempt can reasonably answer differently: the per-attempt deadline firing
 * (`AbortSignal.timeout()` rejects with a `DOMException` named `TimeoutError`,
 * an already-aborted signal with `AbortError`), or a transport failure (undici
 * rejects with a `TypeError` -- `"fetch failed"` for a connection that never
 * opened, `"terminated"` for one that dropped mid-body). A `SyntaxError` from
 * `response.json()` is deliberately **not** one: the body arrived whole and
 * was not JSON, and asking again does not change what the provider meant by
 * it. Checked by `name` rather than `instanceof DOMException` so a test's
 * hand-built rejection classifies the same way undici's does.
 */
function isTransientRequestError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return isTimeoutError(err) || errorName(err) === "AbortError";
}

function errorName(err: unknown): unknown {
  if (typeof err !== "object" || err === null || !("name" in err)) return undefined;
  return (err as { name: unknown }).name;
}

/** `AbortSignal.timeout()` firing -- on the request or during the body read. */
function isTimeoutError(err: unknown): boolean {
  return errorName(err) === "TimeoutError";
}

/**
 * The deadline for the attempt after one that timed out: twice the last one,
 * never past the largest `aiRequestTimeout` an operator may set.
 *
 * A timeout is not a transient failure the way a dropped connection is. On a
 * rewrite request the slow part is the model streaming a whole article back,
 * and that takes as long on the second attempt as on the first -- so a retry
 * under the *same* deadline times out at the same point and spends the whole
 * retry budget re-buying a request that cannot finish. Production showed
 * exactly that: "response body could not be read: The operation was aborted
 * due to timeout; retrying (attempt 2/3)", the second identical timeout in a
 * row.
 */
function extendedDeadline(seconds: number): number {
  return Math.min(seconds * 2, AI_ADVANCED_BOUNDS.requestTimeout.max);
}

/**
 * How much of a provider's own `error.message` reaches the log: enough to name
 * the cause ("No endpoints found that support the requested parameters",
 * "Provider returned error"), not enough to carry a whole echoed prompt or
 * document should a provider put one there.
 */
const MAX_PROVIDER_MESSAGE_CHARS = 200;

/** How much of a final, answerless `reasoning` field reaches the log. */
const MAX_LOGGED_REASONING_CHARS = 500;

/**
 * The `{ error: { code, message } }` envelope every provider here puts in a
 * failing body -- and which OpenRouter also puts in a **200** body when the
 * upstream model it routed to failed after the response had begun -- read
 * defensively, since nothing about the shape is guaranteed. `null` when the
 * body carries no such envelope.
 */
function providerErrorIn(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = (body as { error: unknown }).error;
  if (typeof error === "string") return error.slice(0, MAX_PROVIDER_MESSAGE_CHARS) || null;
  if (typeof error !== "object" || error === null) return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  const parts: string[] = [];
  if (typeof code === "string" || typeof code === "number") parts.push(`code ${code}`);
  if (typeof message === "string" && message) {
    parts.push(message.slice(0, MAX_PROVIDER_MESSAGE_CHARS));
  }
  return parts.length > 0 ? parts.join(": ") : null;
}

/** The `/chat/completions` answer envelope, as far as this module reads it. */
type ChatCompletionBody = {
  model?: unknown;
  usage?: { completion_tokens?: unknown };
  choices?: Array<{
    finish_reason?: unknown;
    message?: { content?: unknown; reasoning?: unknown };
  }>;
};

/**
 * The JSON answer a provider put in `reasoning` instead of `content`, or
 * `null` when that field holds anything else.
 *
 * Two shapes count. **The whole string as one JSON object**, whatever the
 * finish reason. And, only when the model **finished on its own**
 * (`finish_reason: "stop"`), **a JSON object that ends the field** -- after
 * thinking, and optionally inside a closing ```json fence. Some models (an
 * unclosed think tag is the usual cause) get their entire output filed as
 * `reasoning`, answer included; production showed
 * `nvidia/nemotron-3.5-super-vl:free` stopping after 132 tokens with nothing
 * in `content`, on every retry, so retrying could never recover it.
 *
 * `parseJsonAnswer()` is still deliberately not used here: it digs an object
 * out of the *middle* of surrounding prose, and real thinking quotes drafts --
 * a draft the model went on to reject must not be stored as the article. A
 * trailing object on a stopped answer is not that: nothing was written after
 * it, so it is the last thing the model chose to say. On `"length"` the
 * answer was cut off, so a trailing object there may be a mid-thought draft
 * and is never taken.
 */
function jsonAnswerInReasoning(reasoning: unknown, finishReason: unknown): string | null {
  if (typeof reasoning !== "string") return null;
  const text = reasoning.trim();
  if (isJsonObject(text)) return text;
  if (finishReason !== "stop") return null;

  const tail = text.replace(/```\s*$/, "").trimEnd();
  if (!tail.endsWith("}")) return null;
  // The earliest `{` whose remainder parses is the outermost trailing object.
  for (let start = tail.indexOf("{"); start !== -1; start = tail.indexOf("{", start + 1)) {
    const candidate = tail.slice(start);
    if (isJsonObject(candidate)) return candidate;
  }
  return null;
}

/** Whether `text` is, in its entirety, one JSON object (not an array or scalar). */
function isJsonObject(text: string): boolean {
  if (!text.startsWith("{")) return false;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Which request/response envelope a provider speaks. `AIClient.callProvider()`
 * switches on this to decide which method actually issues the call; the
 * `openai-compatible` five all end up in the one `callOpenaiCompatible()`
 * shared body, while `anthropic` and `gemini` keep methods of their own.
 */
type ProviderRequestShape = "openai-compatible" | "anthropic" | "gemini";

/**
 * One row per provider: where its request goes, and which envelope it speaks.
 *
 * **This is the table Task 4 exists to build.** Five of the seven `callXxx()`
 * methods this replaced were the same twelve-line shape -- read `enabled`,
 * read `apiKey`, warn-and-return, read `model`, read `timeout`, call
 * `callOpenaiCompatible` with a base URL -- differing only in which columns
 * and which constant URL they read. Declaring that difference as data here,
 * once, is what `AIClient.callProvider()` now reads instead of an
 * `if (this.provider === "openai") … else if …` chain of seven branches.
 *
 * `url` is a function only for OpenAI, whose base URL is the one
 * operator-configurable setting among the seven (`openaiApiUrl`); every other
 * provider's endpoint is the fixed constant from `./providers`.
 *
 * A plain type annotation, not `satisfies`, is enough here to make a missing
 * provider a compile error -- unlike `AI_COLUMNS` in `./columns`, no entry's
 * shape needs to differ from its neighbours' (there is no optional field the
 * way `apiUrl` is optional there), so there is nothing a wider inferred type
 * would lose.
 */
/**
 * A retry body that **removes** the structured-output fields a `jsonMode`
 * request carries (`response_format`, and the `provider` routing requirement
 * that goes with it): a key set to `undefined` overrides the original
 * request's value when the bodies are spread together, and `JSON.stringify()`
 * then leaves it out of the request entirely. See the `openrouter` entry.
 */
const UNSTRUCTURED_RETRY: AiRequestBody = { response_format: undefined, provider: undefined };

/**
 * Turns a model's thinking off. `enabled: false` rather than `effort: "none"`:
 * a model whose catalog entry lists no `supported_efforts` exposes no effort
 * selection at all, only this switch. See the `openrouter` entry.
 */
const THINKING_OFF: AiRequestBody = { reasoning: { enabled: false } };

/** What a reasoning-only retry changes, for the job log. */
function describeRetry(extra: AiRequestBody): string {
  const changes: string[] = [];
  if (extra.reasoning === THINKING_OFF.reasoning) changes.push("with thinking turned off");
  else if ("reasoning" in extra) changes.push("with reasoning effort capped");
  if ("response_format" in extra) changes.push("without the structured-output requirement");
  return changes.join(" and ");
}

/**
 * A 400 or 404 on a request that has a differently shaped retry behind it: the
 * endpoint refused a *parameter* (a mandatory reasoner answers 400 to
 * `THINKING_OFF`; `require_parameters` answers 404 when nothing supports the
 * set), which says nothing about the next request's shape.
 */
class RequestRefusedError extends Error {}

const PROVIDER_REQUESTS: Record<
  AiProviderKey,
  {
    url: string | ((settings: AiRuntimeSettings) => string);
    shape: ProviderRequestShape;
    /**
     * Extra top-level request fields sent **only when `jsonMode` is on**, for
     * an `openai-compatible` provider whose routing needs telling that the
     * `response_format` it is being sent is a requirement rather than a hint.
     * See the `openrouter` entry.
     */
    jsonModeBody?: AiRequestBody;
    /**
     * The retries to make, in order, after an answer came back with no
     * content and either `finish_reason: "length"` or a populated `reasoning`
     * field -- a reasoning model that spent its answer thinking. Each entry
     * is the extra top-level request fields for **one** retry, added to the
     * original request rather than to the previous retry's. See the
     * `openrouter` entry. Absent means such an answer is a plain failure.
     */
    reasoningExhaustedRetryBodies?: readonly AiRequestBody[];
  }
> = {
  openai: {
    // `?.trim() || DEFAULT`, matching `testOpenaiKey()` in `./openai` --
    // `??` alone does not catch an *empty* stored `openaiApiUrl` (an operator
    // who cleared the field rather than leaving it untouched), which would
    // otherwise send every request to `https://` with nothing after it.
    url: (settings) => settings.openaiApiUrl?.trim() || OPENAI_DEFAULT_API_URL,
    shape: "openai-compatible",
  },
  anthropic: { url: "https://api.anthropic.com/v1/messages", shape: "anthropic" },
  // `GEMINI_API_BASE_URL` is the *base* -- `callGemini()` appends
  // `/<model>:generateContent?key=<apiKey>` to whatever this resolves to. It
  // used to be a second, independent copy of the same host string
  // (`callGemini()` hardcoded it directly, and this table carried a third,
  // unread copy purely to satisfy the shared `{ url, shape }` shape) -- now
  // there is exactly one literal, in `./providers`, and both this table and
  // `./gemini`'s probe import it.
  gemini: { url: GEMINI_API_BASE_URL, shape: "gemini" },
  mistral: { url: MISTRAL_API_URL, shape: "openai-compatible" },
  qwen: { url: QWEN_API_URL, shape: "openai-compatible" },
  deepseek: { url: DEEPSEEK_API_URL, shape: "openai-compatible" },
  openrouter: {
    url: OPENROUTER_API_URL,
    shape: "openai-compatible",
    // OpenRouter **drops** a request parameter the routed-to model does not
    // support rather than refusing the request, and its `openrouter/free`
    // default picks a different free model per request -- so a `jsonMode`
    // request landed on a model with no `response_format` support answered
    // in prose and the whole paid attempt died in `parseJsonAnswer()` as
    // `invalidJson` ("User Safety: safe..." was one real answer). Its
    // provider-routing option `require_parameters` restricts routing to
    // endpoints that honour every parameter sent, so `response_format` is
    // either obeyed or the request is refused outright (a 404 whose
    // `error.message` names the unsupported parameter, which
    // `requestWithRetry()` now logs). Sent only in `jsonMode`: the plain
    // request carries nothing a model could lack, and a pinned model without
    // `temperature` support must keep working on `POST /api/v1/ai/prompt`.
    jsonModeBody: { provider: { require_parameters: true } },
    // A reasoning model behind OpenRouter can answer with nothing but
    // `reasoning`, in two ways: it runs out of output budget mid-thought
    // (`finish_reason: "length"`), or it thinks briefly and simply stops
    // (`"stop"`) without ever writing an answer. Every retry raises
    // `max_tokens` (`REASONING_RETRY_MIN_OUTPUT_TOKENS`), which helps only the
    // first. What helps the second is **not letting the model think**, and
    // that is why `THINKING_OFF` leads: production saw
    // `nvidia/nemotron-3.5-super-vl:free` stop after ~100 tokens of thinking on
    // a capped retry, a plain one and an unstructured one alike. `effort:
    // "low"` still asks for thinking, and leaving the field out gets the
    // model's default, so none of those three ever changed the thing that was
    // failing. "A fresh routing draw" does not help either when the operator
    // pinned the model.
    //
    // In order:
    // 1. Thinking off, still structured.
    // 2. Thinking off, unstructured -- `response_format` plus
    //    `require_parameters` being the only other suspect for such a model.
    //    The prompt still asks for JSON and `parseJsonAnswer()` reads an
    //    object out of prose.
    // 3. Thinking capped, for a model whose reasoning is **mandatory**: it
    //    refuses 1 and 2 outright (400), which moves on to the next retry
    //    rather than ending the chain -- see `RequestRefusedError`.
    //    `effort: "low"` is about a fifth of the raised budget.
    // 4. Unstructured with no `reasoning` field, which with `openrouter/free`
    //    is the widest routing draw and no model can refuse.
    //
    // Only on a retry, never on the first request: with `require_parameters`
    // a `reasoning` field narrows routing to reasoning-capable endpoints.
    // Outside `jsonMode`, 2 repeats 1 and `callOpenaiCompatible()` skips it.
    reasoningExhaustedRetryBodies: [
      THINKING_OFF,
      { ...THINKING_OFF, ...UNSTRUCTURED_RETRY },
      { reasoning: { effort: "low" } },
      UNSTRUCTURED_RETRY,
    ],
  },
};

export class AIClient {
  private settings: AiRuntimeSettings;
  private provider: AiProviderKey | "";
  private onLog?: (message: string) => void;

  constructor(settings: AiRuntimeSettings, onLog?: (message: string) => void) {
    this.settings = settings || {};
    // **Routed through `activeProvider()`, not the raw `activeAiProvider`
    // column.** That function (`./columns`, re-exported from `./queries` for
    // `/ai` and `POST /api/v1/ai/prompt`) is documented as "the *only* place
    // this decision is made" -- it requires the provider's own probe-derived
    // `*Enabled` flag to agree with the stored preference, which a bare
    // truthiness read on the column does not. Without this, a re-probe that
    // classified a key `unauthorized`, or an operator pressing Remove -- both
    // of which deliberately leave `activeAiProvider` in place -- left `/ai`
    // correctly reporting no active provider while this client still passed
    // its guard, dispatched, hit the provider's own `!enabled` check and
    // reported `providerError`: "the provider failed" for a request that was
    // never sent.
    this.provider = activeProvider(this.settings);
    this.onLog = onLog;
  }

  /** Every AI-side failure/retry goes through here so it reaches both the
   * server log and (when set) the triggering job's own output -- otherwise a
   * provider rate limit or outage was indistinguishable from AI silently
   * doing nothing. */
  private warn(message: string): void {
    console.warn(message);
    this.onLog?.(message);
  }

  /**
   * A step this client is recovering from on its own -- a retry about to be
   * made. It belongs in the job log, where an operator reads why a run was
   * slow, but it is not a failure, so it does not go out as a warning; the
   * failure, if the recovery does not work, is reported by {@link warn}.
   */
  private note(message: string): void {
    console.info(message);
    this.onLog?.(message);
  }

  /**
   * POSTs `data` and returns the **parsed JSON body**, or `null` when no usable
   * answer came back after every retry.
   *
   * **The body is read in here, inside the retry loop, and that placement is
   * the point.** `AbortSignal.timeout()` covers the body as well as the
   * headers (see the `signal` comment below), and on a rewrite request the
   * slow part is not the headers -- it is the model streaming a whole article
   * back -- so the deadline fires *during* `response.json()`. While each
   * `callXxx()` shape read the body itself, after this method had returned,
   * that rejection escaped straight to `generateResponse()`'s catch as
   * "AI API call failed: The operation was aborted due to timeout" and was
   * never retried, while the one failure this loop did retry (a 429) is the
   * one a slow free-tier model never produces. Measured against OpenRouter's
   * `openrouter/free`: the first attempt at a Reddit article timed out
   * mid-body and the retry budget was never consulted.
   *
   * What is retried, up to `aiMaxRetries` times: a 429, with exponential
   * back-off under `MAX_RETRY_TIME_SECONDS`; and any transient rejection from
   * the request or its body read (`isTransientRequestError()` -- the deadline
   * firing, or a transport failure), with no sleep, since the time was
   * already spent waiting. A timeout retry is deliberately **not** charged to
   * `MAX_RETRY_TIME_SECONDS`: that budget bounds back-off *sleeps*, and
   * charging the request's own `aiRequestTimeout` against it would make a
   * timeout unretryable at exactly the timeouts an operator raises it to
   * (120s, twice the budget) to give a slow model room. The bound on that
   * path is `(aiMaxRetries + 1) * aiRequestTimeout` instead, both of them
   * operator-set.
   *
   * Not retried: a 401/403 (thrown as `ProviderUnauthorizedError`); any other
   * status, logged with the provider's own `error.message` when the body
   * carries one, so OpenRouter's 404 "No endpoints found that support the
   * requested parameters" reaches the job log as that and not as "Not
   * Found"; and a 2xx body that is not JSON.
   *
   * `refusalIsRecoverable` says the caller has a differently shaped request to
   * make next, so a 400/404 is a note and a {@link RequestRefusedError} rather
   * than a warning and `null`.
   */
  private async requestWithRetry(
    url: string,
    headers: Record<string, string>,
    data: AiRequestBody,
    timeoutSeconds: number,
    refusalIsRecoverable = false,
  ): Promise<unknown> {
    const maxRetries = this.settings.aiMaxRetries ?? 3;
    const retryDelay = this.settings.aiRetryDelay ?? 2;
    const maxRetryTime = MAX_RETRY_TIME_SECONDS;

    const startTime = Date.now();
    let deadlineSeconds = timeoutSeconds;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(data),
          // Same reasoning as the probe's fetch in `openai.ts`: `url` can carry
          // an operator-supplied `openaiApiUrl`, and `fetch`'s default
          // `redirect: "follow"` would let a malicious gateway redirect this
          // call past whatever host validation exists. No real provider
          // endpoint redirects a POST.
          redirect: "error",
          // `AbortSignal.timeout()`, as every probe already does, rather than
          // a hand-rolled `AbortController` + `setTimeout` pair. That
          // combination had two problems: `clearTimeout` was skipped whenever
          // `fetch` threw, leaving an armed timer behind on every failed
          // attempt, and it only ever bounded the headers -- `clearTimeout`
          // fired the moment `fetch()` resolved, before the body was read, so
          // a provider that sent headers and then stalled the body could hang
          // the job indefinitely. A self-cleaning, self-expiring signal fixes
          // both: nothing to leak on a throw, and the deadline still covers
          // the body, since aborting the signal after `fetch()` resolves but
          // before the body is fully read aborts that read too -- which is
          // why that read happens below, inside this loop.
          signal: AbortSignal.timeout(deadlineSeconds * 1000),
        });
      } catch (err: unknown) {
        // A `fetch()` rejection is a `TypeError` (undici's `"fetch failed"`,
        // carrying the real transport cause) or a `DOMException` from
        // `AbortSignal.timeout()` firing -- neither ever carries a `.status`,
        // which only exists on a `Response`, so there is no 429 to look for
        // here (the code that used to was a literal port of Python
        // `requests`' `raise_for_status()` idiom, where a non-2xx response
        // *is* a raised exception). Both are transient, so both retry.
        if (isTransientRequestError(err) && attempt < maxRetries) {
          if (isTimeoutError(err)) deadlineSeconds = extendedDeadline(deadlineSeconds);
          this.note(
            `AI API request error: ${describeError(err)}; retrying with a ${deadlineSeconds}s deadline (attempt ${attempt + 1}/${maxRetries})`,
          );
          continue;
        }
        this.warn(`AI API request error: ${describeError(err)}`);
        return null;
      }

      if (response.ok) {
        try {
          return await response.json();
        } catch (err: unknown) {
          if (isTransientRequestError(err) && attempt < maxRetries) {
            if (isTimeoutError(err)) deadlineSeconds = extendedDeadline(deadlineSeconds);
            this.note(
              `AI API response body could not be read: ${describeError(err)}; retrying with a ${deadlineSeconds}s deadline (attempt ${attempt + 1}/${maxRetries})`,
            );
            continue;
          }
          this.warn(`AI API response body could not be read: ${describeError(err)}`);
          return null;
        }
      }

      if (response.status === 429 && attempt < maxRetries) {
        const waitSeconds = retryDelay ? retryDelay * Math.pow(2, attempt) : 0;
        const elapsedSeconds = (Date.now() - startTime) / 1000;

        if (waitSeconds > 0 && elapsedSeconds + waitSeconds > maxRetryTime) {
          this.warn(
            `Rate limited (429), but retrying would exceed time budget (${Math.round(
              elapsedSeconds,
            )}s elapsed, ${waitSeconds}s wait, ${maxRetryTime}s max). Giving up.`,
          );
          return null;
        }

        this.warn(
          `Rate limited (429), retrying in ${waitSeconds}s (attempt ${attempt + 1}/${maxRetries})`,
        );

        if (waitSeconds > 0) {
          await sleep(waitSeconds * 1000);
        }
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new ProviderUnauthorizedError(
          `AI provider rejected the credentials (status ${response.status}).`,
        );
      }

      const detail = await this.readErrorDetail(response);
      const message = `AI API call failed with status ${response.status}: ${detail ?? response.statusText}`;
      if (refusalIsRecoverable && (response.status === 400 || response.status === 404)) {
        this.note(message);
        throw new RequestRefusedError(message);
      }
      this.warn(message);
      return null;
    }

    return null;
  }

  /**
   * The provider's own `error.message` out of a failing response, when its
   * body is JSON and carries one. Never throws and never retries: a body that
   * cannot be read here just leaves the status line to speak for itself, and
   * it must not be mistaken for a transient failure of the request proper.
   */
  private async readErrorDetail(response: Response): Promise<string | null> {
    try {
      return providerErrorIn(await response.json());
    } catch {
      return null;
    }
  }

  /**
   * **There is no request cap in front of this, by design.** A per-user
   * daily/monthly counter used to gate every call here, and it was removed on
   * the owner's explicit instruction: when AI is switched on it is expected to
   * run without a quota refusing it. Cost control is the caller's job instead,
   * and it is structural rather than a ceiling -- `handleAggregateJob()`'s
   * `contentHash` comparison never reaches this for an article the feed already
   * has unchanged, and `applyAiToBlocks()` below asks only for the fields the
   * feed's options actually need. A cap only ever refused work that had already
   * been decided to be worth doing; not asking in the first place costs
   * nothing.
   *
   * The same reasoning removed `aiMaxTokens`, and that one was worse than a
   * ceiling nobody wanted: guessed low it truncated the JSON envelope this
   * stage asks for, so the whole paid request was spent on an unparseable
   * answer. Every provider branch below now sends no output cap at all, except
   * Anthropic's, whose API requires the field (`ANTHROPIC_MAX_TOKENS`).
   *
   * Do not reintroduce either without that decision being revisited.
   */
  public async generateResponse(
    prompt: string,
    jsonMode = false,
    jsonSchema?: Record<string, unknown>,
  ): Promise<AiGenerationResult> {
    const provider = this.provider;
    if (!provider) {
      this.warn("No AI provider selected.");
      return { ok: false, reason: "noProvider" };
    }

    try {
      const text = await this.callProvider(provider, prompt, jsonMode, jsonSchema);
      return text === null ? { ok: false, reason: "providerError" } : { ok: true, text };
    } catch (e: unknown) {
      if (e instanceof ProviderUnauthorizedError) {
        this.warn(`AI provider rejected the stored credentials: ${describeError(e)}`);
        return { ok: false, reason: "providerUnauthorized" };
      }
      this.warn(`AI API call failed: ${describeError(e)}`);
      return { ok: false, reason: "providerError" };
    }
  }

  /**
   * Dispatches to the one provider `generateResponse()` already confirmed is
   * active, reading everything provider-specific -- its enabled flag, its
   * credential column, its model column, and which request URL and envelope
   * it uses -- out of {@link PROVIDER_REQUESTS} and `AI_COLUMNS`
   * (`./columns`) rather than out of seven near-identical methods.
   *
   * **Anthropic and Gemini keep their own request/response envelopes**
   * (`callAnthropic`/`callGemini`, below) -- neither speaks the shared
   * `/chat/completions` shape -- but both read their column names and base
   * URL from this same table, so a provider cannot end up with its enabled
   * flag checked against one column and its API key against another's.
   */
  private async callProvider(
    key: AiProviderKey,
    prompt: string,
    jsonMode: boolean,
    jsonSchema?: Record<string, unknown>,
  ): Promise<string | null> {
    const provider = providerByKey(key);
    const entry = PROVIDER_REQUESTS[key];
    if (!provider || !entry) {
      this.warn(`Unknown AI provider: ${key}`);
      return null;
    }

    const columns = AI_COLUMNS[key];
    const enabled = Boolean(this.settings[columns.enabled]);
    const apiKey = this.settings[columns.apiKey];
    if (!enabled || !apiKey) {
      this.warn(`${provider.label} is not enabled or configured.`);
      return null;
    }

    const model = resolveModel(provider, this.settings[columns.model] ?? "");
    const timeout = this.settings.aiRequestTimeout ?? 30;
    // Resolved once, not once per branch: every shape reads its base URL
    // from this same `entry.url`, whether that entry is a fixed string
    // (every provider but OpenAI) or a function of the settings (OpenAI's
    // operator-configurable `openaiApiUrl`).
    const baseUrl = typeof entry.url === "function" ? entry.url(this.settings) : entry.url;

    switch (entry.shape) {
      case "anthropic":
        return this.callAnthropic(baseUrl, apiKey, model, prompt, timeout);
      case "gemini":
        return this.callGemini(baseUrl, apiKey, model, prompt, jsonMode, jsonSchema, timeout);
      case "openai-compatible":
        return this.callOpenaiCompatible(
          baseUrl,
          apiKey,
          model,
          prompt,
          jsonMode,
          timeout,
          entry.jsonModeBody,
          entry.reasoningExhaustedRetryBodies,
        );
    }
  }

  /**
   * The `/chat/completions` request/response shape every OpenAI-compatible
   * provider shares -- OpenAI itself, plus Mistral, Qwen, DeepSeek and
   * OpenRouter, all five routed here by {@link callProvider} through
   * {@link PROVIDER_REQUESTS}.
   */
  private async callOpenaiCompatible(
    baseUrl: string,
    apiKey: string,
    model: string,
    prompt: string,
    jsonMode: boolean,
    timeout: number,
    jsonModeBody?: AiRequestBody,
    reasoningExhaustedRetryBodies: readonly AiRequestBody[] = [],
  ): Promise<string | null> {
    const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    const temperature = this.settings.aiTemperature ?? 0.7;

    // No `max_tokens`. Every OpenAI-compatible provider treats it as optional
    // and defaults to "as much as the model can answer with", which is the
    // only correct ceiling for a request whose output length is the article's
    // length: the setting this replaced defaulted to 1000, and the moment the
    // stage asked for a rewritten document back, a longer article came back
    // truncated mid-JSON, failed to parse, and the whole paid request was
    // spent on an `invalidJson` failure. A cap cannot be set correctly here
    // without knowing the answer's length in advance, so none is sent.
    const data: AiRequestBody = {
      model,
      messages: [{ role: "user", content: prompt }],
      temperature,
    };
    if (jsonMode) {
      data.response_format = { type: "json_object" };
      Object.assign(data, jsonModeBody);
    }

    // A model that spent its answer reasoning tends to do so again, so each
    // retry changes what the previous request asked for (see the `openrouter`
    // entry) and the list bounds how many are paid for. A reasoning-only
    // answer is logged as a note while a retry is still to come -- that is the
    // client fixing it on its own -- and as a warning once none is.
    //
    // Every retry also sends `max_tokens`: see
    // `REASONING_RETRY_MIN_OUTPUT_TOKENS` for why the endpoint's default
    // budget is the thing to raise, and why never below what was spent.
    //
    // A retry that would send exactly what an earlier attempt sent is skipped:
    // `UNSTRUCTURED_RETRY` changes nothing on a request that never carried
    // `response_format`, and paying twice for the same request buys nothing.
    const seen = new Set<string>();
    // (Every retry also gains `max_tokens`, so the key marks which is a retry:
    // one that changes nothing else is still the original plus that budget.)
    const attempts = [{}, ...reasoningExhaustedRetryBodies].filter((extra, index) => {
      const key = JSON.stringify({ ...data, ...extra, retry: index > 0 });
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let spentTokens = 0;
    for (const [index, extra] of attempts.entries()) {
      if (index > 0) {
        this.note(
          "Retrying after a reasoning-only answer " +
            `(${index} of ${attempts.length - 1}), ${describeRetry(extra)}.`,
        );
      }
      const budget =
        index > 0
          ? { max_tokens: Math.max(REASONING_RETRY_MIN_OUTPUT_TOKENS, spentTokens * 2) }
          : {};
      const answer = await this.readChatCompletion(
        url,
        headers,
        { ...data, ...extra, ...budget },
        timeout,
        jsonMode,
        index < attempts.length - 1,
        index > 0,
      );
      if (answer.content !== null) return answer.content;
      if (!answer.tryNextShape) return null;
      spentTokens = Math.max(spentTokens, answer.completionTokens ?? 0);
    }
    return null;
  }

  /**
   * One `/chat/completions` exchange, through {@link requestWithRetry}, read
   * down to its message `content` -- or `null` with the reason logged.
   * `tryNextShape` marks the empty answers a changed request can fix:
   * no content, and either `finish_reason: "length"` (the budget ran out
   * mid-thought) or a populated `reasoning` field (the model finished --
   * `finish_reason: "stop"` -- but everything it produced was classified as
   * reasoning, which production has shown on its own as well). A **retry**
   * (`isRetry`) whose changed parameters were refused counts too, as long as
   * another retry follows; the first request being refused does not, since no
   * retry shape was made for that.
   *
   * In `jsonMode`, a `reasoning` field that is itself the JSON object asked
   * for *is* the answer, filed under the wrong field by the provider, and is
   * returned as the content -- see {@link jsonAnswerInReasoning}.
   *
   * `retryFollows` says whether the caller will retry such an answer. When it
   * will, that empty answer is logged through {@link note} rather than
   * {@link warn}: it is a step the client recovers from by itself, and
   * warning on it reported every recovered article as an ERROR in production
   * monitoring. Every other empty answer -- and a reasoning-only one with no
   * retry to come -- is a failure and still warns.
   */
  private async readChatCompletion(
    url: string,
    headers: Record<string, string>,
    data: AiRequestBody,
    timeout: number,
    jsonMode: boolean,
    retryFollows: boolean,
    isRetry: boolean,
  ): Promise<{ content: string | null; tryNextShape: boolean; completionTokens?: number }> {
    let body: unknown;
    try {
      body = await this.requestWithRetry(url, headers, data, timeout, isRetry && retryFollows);
    } catch (err: unknown) {
      if (err instanceof RequestRefusedError) return { content: null, tryNextShape: true };
      throw err;
    }
    if (body === null) return { content: null, tryNextShape: false };

    // **A 200 is not an answer until it has a message in it.** Both of these
    // used to collapse into `result?.choices?.[0]?.message?.content ?? null`
    // -- a bare `providerError` with nothing in the job log to say why, which
    // is what made a failing `openrouter/free` article a guessing game.
    // OpenRouter reports an upstream model's failure as a **200** carrying
    // `{ error: { code, message } }` and no `choices` at all; and some
    // reasoning models answer with an empty `content` beside a populated
    // `reasoning` field, or with `finish_reason: "length"` and nothing
    // after it. Each is named in the log; the reason stays `providerError`,
    // since none of them is this stage's fault or the credential's.
    const inBodyError = providerErrorIn(body);
    if (inBodyError !== null) {
      this.warn(`AI provider answered 200 but reported an error: ${inBodyError}`);
      return { content: null, tryNextShape: false };
    }
    const choice = (body as ChatCompletionBody).choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
      const finishReason = choice?.finish_reason;
      const misfiled = jsonMode
        ? jsonAnswerInReasoning(choice?.message?.reasoning, finishReason)
        : null;
      if (misfiled !== null) {
        this.note("AI provider returned its JSON answer in the 'reasoning' field; using it.");
        return { content: misfiled, tryNextShape: false };
      }
      const reasoning =
        typeof choice?.message?.reasoning === "string" && choice.message.reasoning.length > 0;
      const spentOnReasoning = finishReason === "length" || reasoning;
      // Which model answered, and how much it spent: with `openrouter/free`
      // every attempt is a different draw, and without these a failure gave
      // no way to tell one model's habit from a budget that was simply small.
      const { model, usage } = body as ChatCompletionBody;
      const completionTokens =
        typeof usage?.completion_tokens === "number" ? usage.completion_tokens : undefined;
      const details = [
        typeof finishReason === "string" ? `finish_reason: ${finishReason}` : null,
        typeof model === "string" && model ? `model: ${model}` : null,
        completionTokens !== undefined ? `${completionTokens} completion tokens` : null,
        reasoning ? `${(choice?.message?.reasoning as string).length} reasoning chars` : null,
      ].filter((part) => part !== null);
      const message =
        "AI provider answered with no message content" +
        (details.length > 0 ? ` (${details.join(", ")})` : "") +
        (reasoning ? "; the answer carried only a 'reasoning' field" : "") +
        ".";
      if (spentOnReasoning && retryFollows) {
        this.note(message);
      } else {
        // What the model thought instead of answering is the one clue to why,
        // and a length alone never told anyone. A line of its own, at info:
        // monitoring groups the warning above by its text.
        if (reasoning) {
          const thought = (choice?.message?.reasoning as string).replace(/\s+/g, " ").trim();
          this.note(`The unanswered reasoning: "${thought.slice(0, MAX_LOGGED_REASONING_CHARS)}"`);
        }
        this.warn(message);
      }
      return { content: null, tryNextShape: spentOnReasoning, completionTokens };
    }
    return { content, tryNextShape: false };
  }

  /** Anthropic's Messages API envelope -- distinct from every other provider's. */
  private async callAnthropic(
    url: string,
    apiKey: string,
    model: string,
    prompt: string,
    timeout: number,
  ): Promise<string | null> {
    const headers = {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    };

    const temperature = this.settings.aiTemperature ?? 0.7;

    const data = {
      model,
      messages: [{ role: "user", content: prompt }],
      // The one provider that cannot be sent without a ceiling: Anthropic's
      // Messages API declares `max_tokens` **required**, so unlike every
      // OpenAI-compatible branch and Gemini's -- which simply omit theirs --
      // this one has to name a number. It is a constant rather than a setting
      // for the reason the setting was removed: an operator cannot know an
      // article's answer length in advance, and guessing low truncates the
      // JSON envelope and wastes the whole request.
      max_tokens: ANTHROPIC_MAX_TOKENS,
      temperature,
    };

    const body = await this.requestWithRetry(url, headers, data, timeout);
    if (body === null) return null;
    const text = (body as { content?: Array<{ text?: unknown }> }).content?.[0]?.text;
    return typeof text === "string" ? text : null;
  }

  /**
   * Gemini's `generateContent` envelope -- distinct from every other
   * provider's. `baseUrl` is `entry.url` resolved by `callProvider()`
   * (`GEMINI_API_BASE_URL` from `./providers`), not a second, independently
   * hardcoded copy of the host -- that duplication (this method, the table
   * entry, and the characterisation test all carrying their own copy of the
   * same string) is exactly the class of drift Task 4 exists to remove.
   */
  private async callGemini(
    baseUrl: string,
    apiKey: string,
    model: string,
    prompt: string,
    jsonMode: boolean,
    jsonSchema: Record<string, unknown> | undefined,
    timeout: number,
  ): Promise<string | null> {
    const url = `${baseUrl}/${model}:generateContent?key=${apiKey}`;
    const headers = {
      "Content-Type": "application/json",
    };

    const temperature = this.settings.aiTemperature ?? 0.7;

    // No `maxOutputTokens`, for the reason spelled out in
    // `callOpenaiCompatible()`: omitted, Gemini answers up to the model's own
    // output limit, which is the only ceiling that cannot truncate a document
    // this stage asked for in full.
    const generationConfig: Record<string, unknown> = {
      temperature,
    };

    if (jsonMode) {
      generationConfig.responseMimeType = "application/json";
      if (jsonSchema) {
        generationConfig.responseSchema = jsonSchema;
      }
    }

    const data = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig,
    };

    const result = await this.requestWithRetry(url, headers, data, timeout);
    if (result === null) return null;
    const text = (
      result as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }
    ).candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof text !== "string") {
      this.warn(`Unexpected Gemini response format: ${JSON.stringify(result)}`);
      return null;
    }
    return text;
  }
}

/**
 * What the AI stage actually did, distinct from the block tree it returns -- a
 * caller that asked for AI processing (a feed's
 * summarize/improve-writing/translate options) and didn't get it needs to be
 * able to tell that apart from "no AI options were configured at all," which
 * is a normal, silent no-op rather than a failure.
 *
 * **`degraded` is a fourth arm, not a footnote on `failed`.** `failed` means
 * `blocks`/`title` on the result are `input` verbatim -- every `unchanged()`
 * return below is exactly that. `missingSummary` breaks that rule on purpose
 * when a rewrite was also requested and *did* come back (see the doc comment
 * where it is returned): the tree is a genuine, applied rewrite, just missing
 * the summary the feed also asked for. That distinction used to live only in
 * a comment, which is exactly why the two callers disagreed about it --
 * `aggregate.ts` discarded the kept rewrite along with every real failure, and
 * `reload.ts` wrote it and then failed the job over the one missing field,
 * mailing the owner a failure notice for a run that was mostly a success.
 * `degraded` makes the distinction something a caller has to handle rather
 * than infer: treat it as a stored, successful write with a caveat, never as
 * the "write nothing at all" case `failed` is.
 */
export type ApplyAiOutcome =
  | { status: "skipped" }
  | { status: "applied" }
  | { status: "degraded"; reason: string }
  | { status: "failed"; reason: string };

/**
 * The notation spec the model is given, once per request.
 *
 * Short on purpose: it is paid for on every article, and every line of it is a
 * rule the parser actually enforces. `[[M<n>]]` and `(L<n>)` are the two that
 * matter most -- they are the reason a rewrite cannot corrupt an image ref, an
 * embed, a line of code or a URL, because none of those is in the document to
 * corrupt.
 */
const NOTATION_SPEC = [
  "The document uses this notation. Answer in the same notation, and nothing else:",
  "- A blank line separates blocks.",
  '- "# " to "###### " begin a heading. "- " begins a list item, "1. " an ordered one. "> " begins a quoted line.',
  "- Inline styles are <b>bold</b>, <i>italic</i>, <s>struck</s>, <code>code</code>. Never use Markdown styling such as **bold**, *italic* or `code`.",
  '- "[label](L3)" is a link. Rewrite the label, never the "(L3)", and never invent an index.',
  '- "[[M7]]" stands for an image, video, embed or code block. Reproduce every one of them exactly, on its own line. You may move them; never edit, duplicate or drop one.',
  "- A backslash escapes the character after it.",
].join("\n");

/** A tolerant read of a model's JSON answer: bare, fenced, or embedded. */
function parseJsonAnswer(raw: string): Record<string, unknown> | null {
  const attempt = (text: string): Record<string, unknown> | null => {
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const direct = attempt(raw);
  if (direct) return direct;

  const fenced = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/.exec(raw);
  if (fenced) {
    const parsed = attempt(fenced[1]);
    if (parsed) return parsed;
  }

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return attempt(raw.substring(start, end + 1));
  }
  return null;
}

/** The article's lead media: block 0, when it is an image or an embed. */
function leadMediaOf(blocks: Block[]): Block | null {
  const first = blocks[0];
  return first && (first.kind === "image" || first.kind === "embed") ? first : null;
}

/**
 * Whether two opaque blocks are the same piece of media, **by content rather
 * than by reference**.
 *
 * The distinction is the whole point. `textToBlocks()` returns the *same object*
 * for an embed but a **fresh** one for an image, because an image's caption is
 * prose a rewrite may have changed (`{ ...block, caption }` in `./block-text`).
 * So an identity test -- which is what this used to do -- was always false for
 * an image: the lead was prepended *and* the model's copy stayed, and every AI
 * rewrite of an article with a lead image stored that image twice. Reproduced
 * against the real module (one image in, two out) before this existed, and
 * missed by the three lead-media tests because each asserted only `blocks[0]`.
 */
function sameMedia(a: Block, b: Block): boolean {
  if (a.kind === "image" && b.kind === "image") return a.ref === b.ref;
  if (a.kind === "embed" && b.kind === "embed") {
    return a.externalUrl === b.externalUrl && a.thumbnailRef === b.thumbnailRef;
  }
  return false;
}

/**
 * Put the article's lead media back at index 0, exactly once.
 *
 * Restructuring is prose freedom, not licence to move the article's thumbnail:
 * clients hoist block 0 when it is an image (`ArticleBlockView.leadImageRef`),
 * so a relocated, dropped **or duplicated** lead image silently changes what a
 * timeline shows. Every case collapses to the same rule -- drop every copy the
 * answer contains, then prepend the one from the input -- which is also why a
 * model that emits `[[M0]]` twice cannot produce two lead images.
 *
 * The *input's* block is the one kept, not the answer's: only the input's is
 * guaranteed to carry the ref this article actually stores.
 */
function pinLeadMedia(lead: Block, blocks: Block[]): Block[] {
  return [lead, ...blocks.filter((block) => !sameMedia(block, lead))];
}

/**
 * Turn the model's summary prose into the `summary` block, placed after the
 * lead media when there is one and first otherwise.
 *
 * The prose is split on blank lines into paragraphs *inside* the one block --
 * the shape `SummaryBlock` exists for, so a two-paragraph answer does not push
 * the article down the document.
 */
function withSummary(blocks: Block[], summary: string): Block[] {
  const paragraphs = summary
    .split(/\n\s*\n|\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return blocks;

  const block: Block = {
    kind: "summary",
    blocks: paragraphs.map((text) => ({
      kind: "paragraph" as const,
      runs: [{ text, bold: false, italic: false, code: false, strikethrough: false, link: "" }],
    })),
  };

  const at = leadMediaOf(blocks) ? 1 : 0;
  return [...blocks.slice(0, at), block, ...blocks.slice(at)];
}

/** What the AI stage was given, and what it hands back. */
export interface AiBlockDocument {
  title: string;
  blocks: Block[];
}

export interface AiBlockResult extends AiBlockDocument {
  outcome: ApplyAiOutcome;
  /**
   * Whether a provider request was actually issued.
   *
   * The caller paces its inter-request delay on this rather than on "did this
   * article reach the stage": three arms return without touching the network
   * (no AI options, no active provider, an article with no blocks), and pacing
   * on article count slept two seconds before each of them -- ~100s per run on
   * a 50-article feed whose provider was simply not configured.
   */
  requested: boolean;
  /**
   * Whether the model dropped a media/code placeholder from the rewrite
   * (`textToBlocks()`'s `droppedOpaque`). `false` on every arm that returns
   * `input.blocks` untouched, and on a summarize-only request, which never
   * serializes the document at all.
   *
   * This is what `handleAggregateJob()` reads to withhold the `contentHash`
   * write even though the article and its (possibly degraded) blocks are
   * still stored: the hash is a fingerprint of the unchanged *source*, so
   * writing it here would make the next cycle match, skip, and leave the
   * dropped media gone for the life of that source article. Withholding it
   * costs a retry (and, if the model drops the same media reliably, a
   * recurring provider request on every cycle) rather than a permanent loss.
   */
  droppedMedia: boolean;
}

/**
 * Run a feed's AI options over an article's **block tree**, not its HTML.
 *
 * The block tree is what gets stored -- there is no `articles.content` column
 * -- so this is the format the stage should always have worked in.
 * `blocksToText()` (`./block-text`) renders it as compact prose in which every
 * URL and every non-prose block is an opaque index, and `textToBlocks()` reads
 * the answer back. Three things follow, and each was a real failure mode of the
 * HTML round trip this replaces:
 *
 * - **The model can restructure.** Merging, splitting and reordering blocks is
 *   allowed and expected for an improve-writing request, because the answer is
 *   read on its own terms rather than checked against the shape that went out.
 *   The HTML form forbade it in the prompt ("the exact same structure as the
 *   input") and had no way to enforce it.
 * - **It cannot damage what it cannot see.** An image ref, an embed, a line of
 *   code and every URL are indices, so a rewrite cannot alter one, and a
 *   truncated answer cannot produce unparseable markup -- the parser is total.
 * - **It costs a fraction as much.** Measured on real pages, the document is
 *   12-19% the size of the HTML it replaces, in *and* out.
 *
 * **The lead media stays the lead media.** Restructuring is prose freedom, not
 * licence to move the article's thumbnail: clients hoist block 0 when it is an
 * image (`ArticleBlockView.leadImageRef`), so an image the model relocated or
 * dropped would silently change what a timeline shows. If the input led with
 * one, the output does too.
 */
/**
 * Whether a feed's options ask for AI at all.
 *
 * Exported because `handleAggregateJob()` needs the same answer to pace its
 * inter-request delay, and it used to carry its own copy -- under a comment
 * asserting there was no second copy to drift from. The two already disagreed:
 * a custom prompt of only whitespace is truthy there and `.trim()`-empty here,
 * so the handler slept `aiRequestDelay` per article for requests it never made.
 */
export function wantsAi(options?: Record<string, unknown> | null): boolean {
  const opts = options ?? {};
  return Boolean(
    opts.ai_summarize ||
    opts.ai_improve_writing ||
    opts.ai_translate ||
    (opts.ai_custom_prompt &&
      typeof opts.ai_custom_prompt_text === "string" &&
      opts.ai_custom_prompt_text.trim()),
  );
}

export async function applyAiToBlocks(
  input: AiBlockDocument,
  options?: Record<string, unknown> | null,
  userSettings?: AiRuntimeSettings,
  onLog?: (message: string) => void,
): Promise<AiBlockResult> {
  const unchanged = (outcome: ApplyAiOutcome, requested = false): AiBlockResult => ({
    ...input,
    outcome,
    requested,
    droppedMedia: false,
  });

  const opts = options || {};
  /**
   * The feed's own extra instruction (`ai_custom_prompt` +
   * `ai_custom_prompt_text` in `src/lib/aggregators/specs.ts`). Both halves are
   * required: a checked box with empty text is a no-op rather than a failure,
   * the same as an unchecked one, because there is nothing to ask the provider.
   */
  const customPrompt =
    opts.ai_custom_prompt && typeof opts.ai_custom_prompt_text === "string"
      ? opts.ai_custom_prompt_text.trim()
      : "";
  const wantsSummary = Boolean(opts.ai_summarize);
  /**
   * Whether the article body has to come back at all. Only three options
   * rewrite it -- improve-writing, translate, and a custom instruction, which
   * is free-form and so has to be assumed to. `ai_summarize` alone needs
   * nothing but the summary, so it sends plain text and gets three sentences
   * back rather than paying for a copy of a document we already hold.
   */
  const wantsRewrite = Boolean(opts.ai_improve_writing || opts.ai_translate || customPrompt);

  /** What this feed asked for, for the log line on the applied path below. */
  const asked = [
    opts.ai_summarize ? "summarize" : null,
    opts.ai_improve_writing ? "improve" : null,
    opts.ai_translate ? "translate" : null,
    customPrompt ? "custom" : null,
  ].filter((label): label is string => label !== null);

  if (!wantsSummary && !wantsRewrite) {
    return unchanged({ status: "skipped" });
  }

  if (!userSettings) {
    console.warn("No userSettings provided for AI processing.");
    return unchanged({ status: "failed", reason: "noProvider" });
  }
  // Routed through `activeProvider()`, the same function `AIClient`'s
  // constructor now uses, rather than a bare truthiness read of
  // `activeAiProvider` -- the raw column agrees with this function everywhere
  // except the one state it exists to catch: a stored preference whose
  // provider has since been probed as unauthorized, or explicitly removed
  // (both leave the preference in place, see `activeProvider()`'s doc comment
  // in `./columns`). In that state the raw-column check here used to pass
  // (the column is still truthy), `AIClient` would dispatch anyway and hit
  // the provider's own `!enabled` guard, and the article was reported
  // `{ status: "failed", reason: "providerError" }` -- "the provider failed"
  // for a request that never left this process, one layer above the
  // identical bug in `AIClient` itself.
  if (!activeProvider(userSettings)) {
    console.warn("No active AI provider selected.");
    return unchanged({ status: "failed", reason: "noProvider" });
  }
  if (input.blocks.length === 0) {
    return unchanged({ status: "skipped" });
  }

  const client = new AIClient(userSettings, onLog);
  const document = blocksToText(input.blocks);

  const promptParts: string[] = [];
  const responseKeys = [
    ...(wantsRewrite ? ["'title'", "'document'"] : []),
    ...(wantsSummary ? ["'summary'"] : []),
  ];

  promptParts.push(
    "You are an AI assistant that processes article content. " +
      `You must answer with a JSON object with ${responseKeys.length > 1 ? "keys" : "the key"} ` +
      responseKeys.join(" and ") +
      ". Do not wrap it in markdown fences; return the raw JSON.",
  );

  if (wantsSummary) {
    promptParts.push(
      "Write a concise summary of the article, 2-3 sentences, into the 'summary' field. " +
        "Plain prose only: no notation, no markdown, no leading label." +
        (wantsRewrite ? "" : " Return the summary only; do not reproduce the article."),
    );
  }

  if (wantsRewrite) {
    promptParts.push(NOTATION_SPEC);

    if (opts.ai_improve_writing) {
      promptParts.push(
        "Rewrite the document to improve clarity, flow and style. " +
          "You may merge, split and reorder blocks where that reads better -- the structure is " +
          "yours to change. Keep every link label meaningful and keep every [[M...]] placeholder.",
      );
    }

    if (opts.ai_translate) {
      const targetLang =
        typeof opts.ai_translate_language === "string" ? opts.ai_translate_language : "English";
      // Spelled out to the point of redundancy, and every clause is here
      // because the short version ("Translate the title and document to X")
      // produced answers that translated the title and handed the document
      // back untouched -- reported by a user for a Reddit article, whose
      // document is long and mostly quoted comments, which is exactly the
      // shape a model shortcuts on. The notation spec above is seven lines of
      // "keep this exactly", so the one line asking for a *changed* document
      // has to say so unmistakably, and has to name the parts a model
      // otherwise skips: a quoted line looks like a citation to leave alone.
      promptParts.push(
        `Translate the title${wantsSummary ? ", the summary" : ""} and the whole document into ` +
          `${targetLang}. Every line of the document must come back in ${targetLang}: headings, ` +
          "list items, quoted lines and image captions included. Translate link labels too, but " +
          "never the (L...) index inside them, and never the [[M...]] placeholders. Returning " +
          "the document in its original language is not an acceptable answer.",
      );
    }

    if (customPrompt) {
      // Delimited and labelled as the user's own text, and placed before the
      // closing contract below: the JSON/notation shape the parser depends on
      // has to be the final word, or a custom prompt (deliberately or not)
      // reshapes the output into something unreadable.
      promptParts.push(
        "The user of this feed has supplied the following additional instruction. " +
          "Follow it where it does not conflict with the output format required below:\n" +
          `"""\n${customPrompt}\n"""`,
      );
    }

    promptParts.push(
      "Put the rewritten document in the 'document' field, in the notation described above, " +
        "and the article title in 'title'.",
    );
  }

  const payload = wantsRewrite
    ? { title: input.title, document: document.text }
    : { title: input.title, text: plainTextOf(input.blocks) };

  const jsonSchema = {
    type: "OBJECT",
    properties: {
      ...(wantsRewrite ? { title: { type: "STRING" }, document: { type: "STRING" } } : {}),
      ...(wantsSummary ? { summary: { type: "STRING" } } : {}),
    },
    required: [
      ...(wantsRewrite ? ["title", "document"] : []),
      ...(wantsSummary ? ["summary"] : []),
    ],
  };

  const generation = await client.generateResponse(
    promptParts.join("\n") + "\n\nInput:\n" + JSON.stringify(payload),
    true,
    jsonSchema,
  );

  if (!generation.ok) {
    const message = `AI processing failed for article '${input.title}' (${generation.reason}). Keeping original content.`;
    console.warn(message);
    onLog?.(message);
    return unchanged({ status: "failed", reason: generation.reason }, true);
  }

  const answer = parseJsonAnswer(generation.text);
  if (!answer) {
    const message = `AI returned invalid JSON for article '${input.title}': ${generation.text.slice(0, 100)}...`;
    console.warn(message);
    onLog?.(message);
    return unchanged({ status: "failed", reason: "invalidJson" }, true);
  }

  let title = input.title;
  // Not canonicalized here: on the rewrite path this value is always either
  // overwritten by the actual rewritten blocks (once the model's answer
  // parses) or bypassed entirely by an early `unchanged()` return, so a
  // canonicalized copy assigned here would never be read -- a dead full-tree
  // copy on every rewritten article. `canonicalBlocks()` is still what makes
  // `textToBlocks(answer.document)` comparable against the sent document (see
  // the `echoed` check below), it is just never applied to *this* variable.
  let blocks = input.blocks;
  /** How many blocks the rewrite came back as, before any summary block. */
  let rewrittenCount = blocks.length;
  /** See `AiBlockResult.droppedMedia` -- set below when the rewrite dropped one. */
  let droppedMedia = false;

  if (wantsRewrite) {
    let rewritten: Block[] | null = null;

    if (typeof answer.document === "string") {
      const parsed = textToBlocks(answer.document, document);
      if (parsed.blocks.length > 0) {
        // **Did the model change anything at all?** Asked in the one place it
        // can be asked cheaply and exactly: `blocksToText()` of the answer's
        // tree is byte-identical to what was sent precisely when the answer is
        // the input echoed back, because the notation is a normal form (the
        // round-trip contract in `./block-text`). Comparing the serialized
        // forms rather than the trees is deliberate -- a deep compare would
        // have to know that `canonicalBlocks()` and `textToBlocks()` build
        // their objects with different key order, and would miss an echo whose
        // whitespace differed.
        //
        // A model that reproduces the document instead of rewriting it is not
        // a hypothetical: it is what a user saw as "reload only translates the
        // title", with the (unchanged) English body stored over the English
        // body, the title stored translated, and the job green. An echo parses
        // perfectly, so nothing downstream could tell.
        const echoed =
          plainTextOf(input.blocks).trim() !== "" &&
          blocksToText(parsed.blocks).text === document.text;

        if (echoed && opts.ai_translate) {
          // For a translation this is not a judgement call: a document
          // identical to the one sent is, by definition, not translated. Fails
          // rather than warns, for the same reason `missingDocument` does --
          // a translated title over an untranslated body is the broken article
          // this whole arm exists to stop storing.
          //
          // The one false positive is a feed whose source is *already* in the
          // target language, where an unchanged document is the right answer.
          // The message says so, because the fix there is to turn translation
          // off for that feed rather than to make this quieter.
          const message =
            `AI returned the document unchanged for article '${input.title}', so it was not ` +
            `translated. Nothing was stored. (If this feed's articles are already in the ` +
            `target language, turn translation off for it.)`;
          console.warn(message);
          onLog?.(message);
          return unchanged({ status: "failed", reason: "documentUnchanged" }, true);
        }

        if (echoed) {
          // Improve-writing and a custom instruction are a different matter:
          // "this reads fine as it is" is a legitimate answer, so this is a
          // note in the job's own log rather than a failure.
          const message = `AI returned the document unchanged for article '${input.title}'.`;
          console.warn(message);
          onLog?.(message);
        }

        rewritten = parsed.blocks;

        const lead = leadMediaOf(input.blocks);
        if (lead) {
          rewritten = pinLeadMedia(lead, rewritten);
        }

        // **Whether the model's handling of the lead media -- dropped,
        // duplicated or caption-cleared -- still counts as a real loss
        // excludes the lead itself, and `droppedOpaque`/`clearedCaptions`
        // share this one exclusion rather than each recomputing it.**
        // `pinLeadMedia()` above unconditionally throws away whatever the
        // model returned for the lead slot -- caption included -- and
        // substitutes the *input's* own lead block verbatim. So a model that
        // omits the lead placeholder entirely (which the notation spec does
        // not forbid any more strictly than dropping any other placeholder,
        // and is common enough in practice) or reproduces it with its
        // caption stripped ends up with a fully correct, fully captioned
        // document anyway: nothing the model did to that one slot survives
        // into what is actually stored. Counting either as a real loss would
        // be wrong in both directions -- it would withhold the content
        // fingerprint (see `AiBlockResult.droppedMedia`) on an article that
        // is not actually missing anything, and it would log a caption loss
        // for a caption that is, in the stored article, fully intact. A
        // *non*-lead placeholder has no such recovery, so it is the only
        // thing either report still counts.
        const leadIndex = lead ? document.opaque.findIndex((block) => sameMedia(block, lead)) : -1;

        if (parsed.droppedOpaque.length > 0) {
          if (parsed.droppedOpaque.some((index) => index !== leadIndex)) {
            droppedMedia = true;
          }

          const message =
            `AI dropped ${parsed.droppedOpaque.length} media/code block(s) from article ` +
            `'${input.title}'; the rest of the rewrite was kept.` +
            (droppedMedia
              ? " The content fingerprint will be withheld so the next aggregation run " +
                "retries this article."
              : "");
          console.warn(message);
          onLog?.(message);
        }

        if (parsed.duplicatedOpaque.length > 0) {
          // Only the first occurrence made it into `rewritten` (see
          // `parseLines()` in `./block-text`); this is purely a report that the
          // model repeated a placeholder rather than moving it.
          const message =
            `AI repeated ${parsed.duplicatedOpaque.length} media/code placeholder(s) in ` +
            `article '${input.title}'; only the first occurrence was kept.`;
          console.warn(message);
          onLog?.(message);
        }

        const reportableClearedCaptions = parsed.clearedCaptions.filter(
          (index) => index !== leadIndex,
        );
        if (reportableClearedCaptions.length > 0) {
          const message =
            `AI dropped the caption on ${reportableClearedCaptions.length} image(s) in ` +
            `article '${input.title}'; the image itself was kept.`;
          console.warn(message);
          onLog?.(message);
        }
      }
    }

    if (!rewritten) {
      // A rewrite was asked for and the document did not come back -- absent,
      // not a string, empty, or notation that read as no blocks at all.
      //
      // **Reported, and the title left alone with it.** This arm used to fall
      // through: the answer's `title` was applied and the source blocks were
      // stored beside it, on an outcome of `applied`. That is a translated
      // title over an untranslated body -- the article a user reported after
      // reloading a Reddit post -- stored silently, with the job green and
      // nothing in its log. A title and a body are one answer to one rewrite
      // request, so half of it is not partial success: the article stays wholly
      // as the source has it, the job reports the failure, and (in
      // `handleAggregateJob`) no `contentHash` is stored, so the next cycle
      // tries again. Deliberately *not* symmetrical with `missingSummary`
      // below, which keeps a rewrite that did come back: a summary is an
      // addition an article reads fine without, where a rewritten title over an
      // untouched body is a visibly broken article.
      const message = `AI returned no rewritten document for article '${input.title}'.`;
      console.warn(message);
      onLog?.(message);
      return unchanged({ status: "failed", reason: "missingDocument" }, true);
    }

    blocks = rewritten;
    rewrittenCount = rewritten.length;

    // Only a request that asked for a rewrite may change the title. A model
    // that volunteers one for a summarize-only request is renaming an article
    // nobody asked to have renamed.
    if (typeof answer.title === "string" && answer.title.trim()) {
      title = answer.title;
    }
  }

  if (wantsSummary) {
    if (typeof answer.summary === "string" && answer.summary.trim()) {
      blocks = withSummary(blocks, answer.summary);
    } else {
      // Summarization was asked for and did not happen. Reported rather than
      // swallowed, for the reason every other arm here is: AI features failing
      // silently are indistinguishable from AI never having run. A rewrite that
      // did come back is still applied; a summarize-only request has nothing
      // else to keep, so it is returned untouched.
      const message = `AI returned no summary for article '${title}'.`;
      console.warn(message);
      onLog?.(message);
      // `degraded`, not `failed`, when a rewrite came back: `blocks`/`title`
      // here are the applied rewrite, not `input` echoed back, and a caller
      // that treated this like `missingDocument` (write nothing, fail the
      // job) would throw away a good rewrite and mail the owner a failure
      // notice for a run that was mostly a success. With no rewrite requested
      // there is nothing to keep, so that case still reports plain `failed`
      // with `input` untouched, via `unchanged()`.
      return wantsRewrite
        ? {
            title,
            blocks,
            outcome: { status: "degraded", reason: "missingSummary" },
            requested: true,
            droppedMedia,
          }
        : unchanged({ status: "failed", reason: "missingSummary" }, true);
    }
  }

  // **One line on the applied path, and it is worth its space.** Every failure
  // arm above logs; success logged nothing at all -- so a reload whose job log
  // read "reloaded article content" and nothing else was indistinguishable
  // between "this feed never asked for AI", "the provider was never called"
  // and "the model answered and its answer changed nothing". That ambiguity is
  // what made the "reload only translates the title" report take a round of
  // guessing to place: the one question the log could not answer was whether
  // the stage had run. It can now, per article, in one line.
  onLog?.(
    `AI (${asked.join("+")}) applied to '${input.title}': ` +
      (wantsRewrite
        ? `document ${input.blocks.length} -> ${rewrittenCount} blocks, ` +
          `title ${title === input.title ? "unchanged" : "rewritten"}`
        : "summary only") +
      (wantsSummary ? ", summary added" : ""),
  );

  return { title, blocks, outcome: { status: "applied" }, requested: true, droppedMedia };
}

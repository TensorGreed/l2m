---
title: "Retries, backoff and timeouts for LLM API calls"
sidebarTitle: "Retries and timeouts"
description: "Which LLM API errors to retry, how long to wait (Retry-After, exponential backoff, full jitter), and how to bound a call with timeouts and a deadline."
level: intermediate
about: rate-limit
related: [rate-limit, idempotency, circuit-breaker]
---

# Retries, backoff and timeouts for LLM calls

Retry an LLM API call only when the error can pass by itself (a rate limit, an overloaded or failing server, a timeout, a dropped connection) and only when sending the request again does no harm. Before each retry, wait as long as the server's `Retry-After` header asks, or else a random time up to an exponentially growing, capped limit ("full jitter"). Put a timeout on each attempt and one deadline on the whole call, so retries cannot run on for minutes, and stop at once when the provider says not to retry.

Provider facts below are from the OpenAI and Anthropic docs as read on 22 December 2026; they change.

## Which errors to retry

Errors fall into two groups. Some say the request itself is wrong: sending it again gets the same answer. Others say the service could not handle it right now. Only the second group is worth a retry.

| Response | Retry? | What the provider docs say |
|---|---|---|
| 400, 401, 403, 404, 413 | No | The request, the key or the permissions are wrong (Anthropic also uses 400 for a spend limit you set). Fix the cause. |
| 408 | Yes | Anthropic's SDK retries 408. |
| 409 | Not blindly | Anthropic: "Resolve the conflict, then retry the request." Its SDK still retries 409. |
| 429 rate limit | Yes, after the wait | Both providers: follow `retry-after` when present. |
| 429 spend or quota limit | No | Anthropic's spend-cap 429 "has no `retry-after` header and keeps failing until access resumes". OpenAI: "Retrying billing, spend, or quota errors won't restore API access." |
| 500, 502, 503, 504 | Yes | OpenAI's 503 `server_is_overloaded`: "retry only requests safe to repeat". Anthropic's 504 is `timeout_error`. |
| 529 | Yes | Anthropic: `overloaded_error`, "The API is temporarily overloaded." |
| Timeout, connection reset | Only if safe to repeat | The request may have reached the server. |

**Read the error code, not only the status.** The same 429 can mean a rate limit or a spent budget. Anthropic, on the Messages API, puts a code in `error.details.error_code`, such as `enforced_spend_limit_reached`, and OpenAI in `error.code`, such as `organization_spend_limit_exceeded`. A retry loop should treat spend and quota codes as final.

**Obey `x-should-retry`.** Both providers send this header. Anthropic's errors page says its SDKs follow it when present: "If the response has an `x-should-retry` header (`true` or `false`), the SDK follows it." OpenAI's rate limit guide: "Stop on `x-should-retry: false`, even with a delay."

## How long to wait

### Retry-After

The server may say how long to wait. RFC 9110, section 10.2.3, defines the `Retry-After` header as "either an HTTP-date or a number of seconds to delay after receiving the response", and gives two examples: `Retry-After: Fri, 31 Dec 1999 23:59:59 GMT` and `Retry-After: 120`. RFC 6585 says a 429 response "MAY include a Retry-After header indicating how long to wait before making a new request".

OpenAI also sends `retry-after-ms`, a delay in milliseconds, and its guide says to prefer it: "prefer a valid `retry-after-ms` in milliseconds, then `Retry-After` in seconds or as an HTTP date." Anthropic's rate limits page describes `retry-after` as "The number of seconds to wait until you can retry the request. Earlier retries might fail."

### Exponential backoff with jitter

When there is no header, wait longer after each failure, and add randomness. Marc Brooker's post "Exponential Backoff and Jitter" on the AWS Architecture Blog (4 March 2015) explains why with a simulation of many clients that collide on one resource. Capped exponential backoff on its own waits

```text
sleep = min(cap, base * 2 ** attempt)
```

but the clients still retry at the same moments: "there are still clusters of calls." The post's fix is to randomise the whole wait, which it calls "Full Jitter":

```text
sleep = random_between(0, min(cap, base * 2 ** attempt))
```

It also compares "Equal Jitter" (keep half the wait, randomise the other half) and "Decorrelated Jitter". In its simulation, "The no-jitter exponential backoff approach is the clear loser", and full jitter "uses less work, but slightly more time" than decorrelated jitter. Those results come from that simulation of optimistic concurrency control, not from a model API, but the reason carries over: when many workers hit the same rate limit at once, jitter spreads their retries out.

The cap matters too. Without it, with the 0.5-second base used below, the ninth retry could wait over two minutes (0.5 s × 2^8 = 128 s).

## Timeouts and deadlines

There are two different limits, and you need both:

- **A per-attempt timeout** stops one request that hangs. Without it, a stuck connection waits forever.
- **A deadline** bounds the whole call, retries and waits included. Without it, four attempts with 60-second timeouts can take four minutes, plus the waits.

OpenAI's guide is explicit: "A per-attempt timeout doesn't bound the whole operation." It also says what to do when the server asks for longer than you have: "If the wait would reach or pass your deadline, return the error or defer the work. For example, if you have 10 seconds left and the server asks you to wait 90 seconds, don't retry early."

Streams need extra care. Anthropic's errors page says "The SDK doesn't retry an error in a stream", and OpenAI's guide says "Never replay a stream you've already started reading." For a stream, use an idle timeout that fires when no data has arrived for a while, since a long answer can stream for minutes.

## Only retry what is safe to repeat

A timeout or a dropped connection does not tell you whether the server did the work. RFC 9110, section 9.2.2, says "A client SHOULD NOT automatically retry a request with a non-idempotent method unless it has some means to know that the request semantics are actually idempotent, regardless of the method, or some means to detect that the original request was never applied." The same section adds "A client SHOULD NOT automatically retry a failed automatic retry." Anthropic's SDKs retry connection errors up to twice (see below), so if you retry them as well, cap the attempts and only repeat what is safe. OpenAI's overload steps say the same for model calls: "Retry only if the request is safe to repeat", and "If an attempt may have succeeded, check your job record. Don't retry while the outcome is unknown."

A completion request whose only effect is the answer is safe to repeat in that sense: a repeat costs tokens, but changes nothing twice. A call that starts a background job or runs a tool with side effects is not, unless you can check whether the first attempt took effect ([idempotency](/glossary/idempotency)).

## Do not stack retry layers

The official SDKs already retry. Anthropic's errors page: "By default, the SDK retries a failed request up to two times (three attempts in all)", retrying "connection errors, timeouts, and the statuses 408, 409, 429, and 500 and above", waiting for `retry-after` when present and otherwise using "exponential backoff from 0.5 to 8 seconds". OpenAI's rate limit guide lists two default retries for its Python, TypeScript, Go, Java and Ruby SDKs and three for .NET.

If your own code also retries, the attempts multiply. OpenAI's guide gives the arithmetic: "three attempts in a worker with two SDK retries each can send nine requests." Pick one layer. If you schedule retries yourself, set the SDK's retry count to 0 (`maxRetries: 0` in the TypeScript SDKs, `max_retries=0` in Python).

For longer outages, a <Term id="circuit-breaker">circuit breaker</Term> stops calling for a while and fails fast instead.

## A retry function you can test

`retry.mjs` below puts the rules together in plain JavaScript for Node.js 24, with no packages. It retries 408, 429, 500, 502, 503, 504 and 529 and any error `fetch` throws (timeouts, dropped or refused connections), and no other status; it follows `x-should-retry`, waits for `retry-after-ms` or `Retry-After` or else uses capped full jitter, and retries only when the caller passes `safeToRepeat: true`. It does not read error bodies, so a spend or quota 429 is retried until the attempt limit; to stop at once, read `error.code` (OpenAI) or `error.details.error_code` (Anthropic Messages API) before you retry.

The attempt timeout also covers reading the body after `fetch` returns, so for streaming responses use an idle timeout instead, as above.

```js
// retry.mjs: retry an HTTP call with capped full jitter, Retry-After,
// a per-attempt timeout and one deadline for the whole call. Node.js 24, no packages.

// A starting set. Check your provider's error docs and adjust it.
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

export class RetryError extends Error {
  constructor(message, { attempts, cause }) {
    super(message, { cause });
    this.attempts = attempts;
  }
}

// The server's wait in ms: retry-after-ms first, then Retry-After as
// delay-seconds or an HTTP-date. undefined when neither is usable.
export function serverDelayMs(headers, now = Date.now()) {
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Number(ms);
  const value = headers.get('retry-after');
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

export async function fetchWithRetry(url, init = {}, {
  safeToRepeat = false,  // only true if sending the request twice does no harm
  maxAttempts = 4,       // the first send counts
  baseMs = 500,
  capMs = 8_000,
  attemptTimeoutMs = 30_000,
  deadlineMs = 60_000,   // for all attempts and waits together
  signal,                // the caller's own cancel signal
  random = Math.random,
  onRetry = () => {}
} = {}) {
  const deadline = Date.now() + deadlineMs;
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(attemptTimeoutMs, deadline - Date.now())));
    let response;
    let failure;
    try {
      response = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (err) {
      if (signal?.aborted) throw err; // the caller cancelled: never retry
      failure = err;
    }
    if (response?.ok) return response;

    let wait;
    if (response) {
      const hint = response.headers.get('x-should-retry');
      const retryable = hint === null ? RETRYABLE_STATUS.has(response.status) : hint === 'true';
      if (!retryable) return response; // 400, 401, 404 and the like: the caller handles them
      wait = serverDelayMs(response.headers);
    }
    const reason = response ? `status ${response.status}` : failure.name;
    const giveUp = (why) => {
      if (response) return response;
      throw new RetryError(`${why} after ${attempt} attempt(s): ${reason}`, { attempts: attempt, cause: failure });
    };
    if (!safeToRepeat) return giveUp('not safe to repeat');
    if (attempt >= maxAttempts) return giveUp('attempt limit');

    // Full jitter: a random wait between 0 and the capped exponential step.
    wait ??= random() * Math.min(capMs, baseMs * 2 ** (attempt - 1));
    if (Date.now() + wait >= deadline) return giveUp('deadline');
    await response?.body?.cancel(); // free the connection before waiting
    onRetry({ attempt, reason, waitMs: Math.round(wait) });
    await sleep(wait, signal);
  }
}
```

The test starts a fake provider with `node:http` on `127.0.0.1`, on a free port that the operating system picks (`listen(0)`), and closes it at the end. Nothing leaves the machine. Run it with `node --test` in the folder with both files.

```js
// retry.test.mjs: run with `node --test`. A fake provider on 127.0.0.1, on a port the OS picks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fetchWithRetry, serverDelayMs, RetryError } from './retry.mjs';

const hits = {};
const script = {
  '/flaky': (n) => (n <= 2 ? [503] : [200]),
  '/rate-limited': (n) => (n === 1 ? [429, { 'retry-after': '1' }] : [200]),
  '/bad-request': () => [400],
  '/do-not-retry': () => [500, { 'x-should-retry': 'false' }],
  '/long-wait': () => [429, { 'retry-after': '30' }],
  '/slow': () => null // never answers
};
const server = createServer((req, res) => {
  hits[req.url] = (hits[req.url] ?? 0) + 1;
  const reply = script[req.url](hits[req.url]);
  if (!reply) return; // hang until the client gives up
  res.writeHead(reply[0], { 'content-type': 'application/json', ...reply[1] });
  res.end(JSON.stringify({ status: reply[0] }));
});
let base;
before(() => new Promise((ok) => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  ok();
})));
after(() => { server.closeAllConnections(); server.close(); });

const fast = { safeToRepeat: true, baseMs: 50, random: () => 1, onRetry: (r) => console.log('  retry', r) };
const call = (path, opts = {}) => fetchWithRetry(base + path, { method: 'POST' }, { ...fast, ...opts });

test('retries 503 twice, then succeeds', async () => {
  const res = await call('/flaky');
  assert.equal(res.status, 200);
  assert.equal(hits['/flaky'], 3);
});

test('waits as long as Retry-After says', async () => {
  const t0 = Date.now();
  const res = await call('/rate-limited');
  assert.equal(res.status, 200);
  assert.ok(Date.now() - t0 >= 1000);
});

test('does not retry a 400', async () => {
  assert.equal((await call('/bad-request')).status, 400);
  assert.equal(hits['/bad-request'], 1);
});

test('stops on x-should-retry: false', async () => {
  assert.equal((await call('/do-not-retry')).status, 500);
  assert.equal(hits['/do-not-retry'], 1);
});

test('gives up at once when Retry-After passes the deadline', async () => {
  const t0 = Date.now();
  assert.equal((await call('/long-wait', { deadlineMs: 5_000 })).status, 429);
  assert.equal(hits['/long-wait'], 1);
  assert.ok(Date.now() - t0 < 1000);
});

test('times out each attempt, then stops at the attempt limit', async () => {
  await assert.rejects(call('/slow', { attemptTimeoutMs: 200, maxAttempts: 3 }), (err) => {
    console.log(' ', err.message);
    return err instanceof RetryError && err.attempts === 3;
  });
});

test('never retries a request that is not safe to repeat', async () => {
  hits['/flaky'] = 0;
  assert.equal((await call('/flaky', { safeToRepeat: false })).status, 503);
  assert.equal(hits['/flaky'], 1);
});

test('the caller can cancel during a wait', async () => {
  hits['/flaky'] = 0;
  const signal = AbortSignal.timeout(20);
  await assert.rejects(call('/flaky', { baseMs: 1000, signal }), { name: 'TimeoutError' });
  assert.equal(hits['/flaky'], 1);
});

test('reads Retry-After as seconds or as an HTTP-date', () => {
  const now = Date.parse('Tue, 22 Dec 2026 10:00:00 GMT');
  assert.equal(serverDelayMs(new Headers({ 'retry-after': '120' }), now), 120_000);
  assert.equal(serverDelayMs(new Headers({ 'retry-after': 'Tue, 22 Dec 2026 10:00:05 GMT' }), now), 5_000);
  assert.equal(serverDelayMs(new Headers({ 'retry-after-ms': '250', 'retry-after': '1' }), now), 250);
  assert.equal(serverDelayMs(new Headers({ 'retry-after': 'soon' }), now), undefined);
});
```

It prints (the durations differ from run to run):

```text
  retry { attempt: 1, reason: 'status 503', waitMs: 50 }
  retry { attempt: 2, reason: 'status 503', waitMs: 100 }
✔ retries 503 twice, then succeeds (166.036996ms)
  retry { attempt: 1, reason: 'status 429', waitMs: 1000 }
✔ waits as long as Retry-After says (1003.276463ms)
✔ does not retry a 400 (1.017376ms)
✔ stops on x-should-retry: false (0.723901ms)
✔ gives up at once when Retry-After passes the deadline (0.738478ms)
  retry { attempt: 1, reason: 'TimeoutError', waitMs: 50 }
  retry { attempt: 2, reason: 'TimeoutError', waitMs: 100 }
  attempt limit after 3 attempt(s): TimeoutError
✔ times out each attempt, then stops at the attempt limit (755.410333ms)
✔ never retries a request that is not safe to repeat (1.831442ms)
  retry { attempt: 1, reason: 'status 503', waitMs: 1000 }
✔ the caller can cancel during a wait (20.917032ms)
✔ reads Retry-After as seconds or as an HTTP-date (0.378168ms)
ℹ tests 9
ℹ suites 0
ℹ pass 9
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 2010.539633
```

What to notice:

- **The waits double.** `random: () => 1` takes the top of each jitter window (50, then 100 ms) so the output repeats; `Math.random()` spreads them out.
- **`Retry-After` wins over backoff**, and a server asking for 30 seconds with 5 left gets no retry: the 429 comes back at once.
- **A hanging server costs three 200 ms attempts**, and the error says why the loop stopped.
- **Without `safeToRepeat`, the failure is sent once**, and the caller's signal ends a wait early with no second request.

## In L2M

L2M's model adapters (OpenAI, OpenAI-compatible, Azure OpenAI, Anthropic, Gemini and Ollama) send their calls through one retry wrapper. It retries network errors, attempt timeouts and the statuses 408, 429, 500, 502, 503, 504 and 529 (Anthropic's `overloaded_error`), by default up to 3 times after the first attempt. The waits are 1, 2 and 4 seconds, each plus up to 0.5 seconds of random jitter; for a 429, 503 or 529 with a `Retry-After` header, it waits that long instead, at most 2 minutes for a 429; the waits a 503 or 529 asks for count toward the same 60-second share per call as Gemini's delays below, and past it the call fails at once. For Gemini's `429 RESOURCE_EXHAUSTED`, the structured error details decide, not the message text, because Gemini's text mentions quota and billing even for a per-minute limit: a per-minute limit is retried after the `RetryInfo` delay, for at most 60 seconds of such waits per call (a longer delay fails the call at once and passes the delay on), while a per-day quota or a quota of 0 is not retried. For other providers, a 429 whose body mentions quota or billing is not retried. A refused connection is not retried either. On top of that, an agent tries a failed model call again up to twice (a rate-limited one once, after the delay the provider asked for, and not when that delay is over a minute), and a node's retries wait at least the provider's delay and fail at once when it is longer than the node's maximum retry delay; a spent quota, and for OpenAI-style errors any message naming `rate_limit_exceeded`, is not retried at those levels. A reply cut off at Max Tokens while it holds a tool call is never run: the agent stops with an error that says to raise Max Tokens. Each attempt has a timeout for the response to start (60 seconds by default, 120 seconds for streamed OpenAI-style calls), and cancelling the run stops a wait at once.

## Further reading

- [Error codes](https://developers.openai.com/api/docs/guides/error-codes) and [Rate limits](https://developers.openai.com/api/docs/guides/rate-limits) (OpenAI)
- [Claude API errors](https://platform.claude.com/docs/en/api/errors) and [Rate limits](https://platform.claude.com/docs/en/api/rate-limits) (Anthropic)
- [RFC 9110, section 10.2.3: Retry-After](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) and [section 9.2.2: Idempotent Methods](https://www.rfc-editor.org/rfc/rfc9110#section-9.2.2) (rfc-editor.org)
- [RFC 6585, section 4: 429 Too Many Requests](https://www.rfc-editor.org/rfc/rfc6585#section-4) (rfc-editor.org)
- [Exponential Backoff and Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) (AWS Architecture Blog)
- [AbortSignal.timeout()](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static) (MDN)
- Related guides: [LLM cost control](/learn/operations/llm-cost-control), [Parallel LLM calls](/learn/patterns/parallel-llm-calls), [MCP "Request timed out"](/learn/troubleshooting/mcp-request-timed-out), [Production checklist for AI agents](/learn/operations/production-checklist-for-ai-agents)

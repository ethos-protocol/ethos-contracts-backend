import { test } from "node:test";
import assert from "node:assert/strict";
import { EthosApiClient } from "./client.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Replace globalThis.fetch for the duration of a callback, then restore it. */
async function withFetch(
  fake: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = fake as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// ── Pre-existing test (issue #906) ───────────────────────────────────────────

test("keeps the bearer token and content type when callers pass headers (#906)", async () => {
  const seen: Headers[] = [];

  await withFetch((_url, init) => {
    seen.push(new Headers(init?.headers));
    return new Response("{}");
  }, async () => {
    const client = new EthosApiClient({ baseUrl: "http://localhost:3000", token: "tok" });
    await client.getHealth({ headers: { "x-trace-id": "abc" } });
  });

  assert.equal(seen[0].get("authorization"), "Bearer tok");
  assert.equal(seen[0].get("content-type"), "application/json");
  assert.equal(seen[0].get("x-trace-id"), "abc");
});

// ── Retry behaviour: idempotent methods ──────────────────────────────────────

test("GET retries on 503 and returns the successful response (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    if (calls < 3) return new Response("", { status: 503 });
    return new Response('{"ok":true}', { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 3, "expected exactly 3 fetch calls (2 failures + 1 success)");
});

test("DELETE retries on 429 (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    // Node's Response constructor rejects status 204 with a body; use null.
    return calls === 1
      ? new Response(null, { status: 429 })
      : new Response(null, { status: 204 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.deletePreferences("v1");
    assert.equal(res.status, 204);
  });

  assert.equal(calls, 2);
});

test("PUT retries on 500 (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    return calls === 1
      ? new Response("", { status: 500 })
      : new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.updateNotificationPreferences({});
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 2);
});

// ── Retry behaviour: non-idempotent methods are NOT retried ──────────────────

test("POST is never retried even on 503 (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    return new Response("", { status: 503 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 5, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.createTenant({});
    assert.equal(res.status, 503);
  });

  assert.equal(calls, 1, "POST must not be retried");
});

// ── maxAttempts exhaustion ────────────────────────────────────────────────────

test("stops retrying after maxAttempts and returns the last response (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    return new Response("", { status: 503 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 4, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 503);
  });

  assert.equal(calls, 4);
});

// ── Retry-After header ────────────────────────────────────────────────────────

test("honours Retry-After: 0 header without introducing extra delay (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    if (calls === 1) {
      return new Response("", {
        status: 429,
        headers: { "retry-after": "0" },
      });
    }
    return new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 100 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 2);
});

// ── Network-error retry ───────────────────────────────────────────────────────

test("retries on network-level fetch rejection for GET (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    if (calls < 3) throw new TypeError("network error");
    return new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 3);
});

test("re-throws network error after all attempts are exhausted (#1167)", async () => {
  await withFetch(() => {
    throw new TypeError("connection refused");
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });
    await assert.rejects(
      () => client.getHealth(),
      (err: unknown) => err instanceof TypeError && err.message === "connection refused",
    );
  });
});

// ── Custom retry options ──────────────────────────────────────────────────────

test("retryOnStatus can be customised (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    // 404 is in the custom list; a vanilla client would not retry it.
    return calls === 1
      ? new Response("", { status: 404 })
      : new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0, retryOnStatus: [404] },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 2);
});

test("maxAttempts: 1 disables retries entirely (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    return new Response("", { status: 503 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 503);
  });

  assert.equal(calls, 1, "maxAttempts=1 must mean no retry");
});

// ── Default configuration ─────────────────────────────────────────────────────

test("default retry config retries 503 up to 3 times (#1167)", async () => {
  let calls = 0;

  // We stub sleep so the test doesn't actually wait.
  // The default baseDelayMs is 200 ms; with maxAttempts=3 that's acceptable,
  // but the test would be slow. We instead check only the call count.
  // To avoid sleeping at all we intercept the timer at a lower level by
  // making the third call succeed immediately.
  await withFetch(() => {
    calls += 1;
    if (calls < 3) return new Response("", { status: 503 });
    return new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      // Override delays to 0 so the test stays fast but all other defaults
      // remain untouched.
      retry: { baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
    assert.equal(calls, 3);
  });
});

// ── Header preservation through retry ────────────────────────────────────────

test("custom headers are forwarded on every retry attempt (#1167)", async () => {
  const seenTraceIds: (string | null)[] = [];
  let calls = 0;

  await withFetch((_url, init) => {
    calls += 1;
    const h = new Headers(init?.headers);
    seenTraceIds.push(h.get("x-trace-id"));
    return calls < 2
      ? new Response("", { status: 503 })
      : new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });
    await client.getHealth({ headers: { "x-trace-id": "trace-123" } });
  });

  assert.equal(calls, 2);
  assert.deepEqual(seenTraceIds, ["trace-123", "trace-123"]);
});

// ── 2xx is not retried ────────────────────────────────────────────────────────

test("successful 200 is returned immediately without further calls (#1167)", async () => {
  let calls = 0;

  await withFetch(() => {
    calls += 1;
    return new Response("{}", { status: 200 });
  }, async () => {
    const client = new EthosApiClient({
      baseUrl: "http://localhost:3000",
      retry: { maxAttempts: 5, baseDelayMs: 0, maxDelayMs: 0 },
    });
    const res = await client.getHealth();
    assert.equal(res.status, 200);
  });

  assert.equal(calls, 1);
});

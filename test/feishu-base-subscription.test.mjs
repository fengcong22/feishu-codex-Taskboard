import assert from "node:assert/strict";
import test from "node:test";

import { createFeishuBaseSubscriptionClient as createThrottledClient } from "../src/feishu-base-subscription.mjs";

// These tests cover caching and error mapping, not request pacing.
function createFeishuBaseSubscriptionClient(options) {
  return createThrottledClient({ minRequestIntervalMs: 0, ...options });
}

function fixture({ subscribed = false } = {}) {
  const calls = [];
  const client = {
    drive: {
      v1: {
        file: {
          async getSubscribe(request) {
            calls.push({ operation: "get", request });
            return { code: 0, data: { is_subscribe: subscribed } };
          },
          async subscribe(request) {
            calls.push({ operation: "subscribe", request });
            subscribed = true;
            return { code: 0, data: {} };
          },
          async deleteSubscribe(request) {
            calls.push({ operation: "unsubscribe", request });
            subscribed = false;
            return { code: 0, data: {} };
          },
        },
      },
    },
  };
  return { client, calls };
}

const sdkRequest = {
  path: { file_token: "bas_demo" },
  params: { file_type: "bitable" },
};

test("reads and verifies a Base event subscription after each mutation", async () => {
  const data = fixture();
  const subscriptions = createFeishuBaseSubscriptionClient({ client: data.client });

  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: false });
  assert.deepEqual(await subscriptions.subscribe("bas_demo"), { subscribed: true });
  assert.deepEqual(await subscriptions.unsubscribe("bas_demo"), { subscribed: false });

  assert.deepEqual(data.calls, [
    { operation: "get", request: sdkRequest },
    { operation: "subscribe", request: sdkRequest },
    { operation: "get", request: sdkRequest },
    { operation: "unsubscribe", request: sdkRequest },
    { operation: "get", request: sdkRequest },
  ]);
});

test("rejects invalid Base tokens and malformed SDK results without exposing remote details", async () => {
  const data = fixture();
  const subscriptions = createFeishuBaseSubscriptionClient({ client: data.client });
  await assert.rejects(subscriptions.get("invalid/token"), { code: "INVALID_BASE_TOKEN", status: 400 });

  data.client.drive.v1.file.getSubscribe = async () => ({ code: 999, msg: "private remote detail" });
  const failedRead = createFeishuBaseSubscriptionClient({ client: data.client });
  await assert.rejects(failedRead.get("bas_demo"), { code: "FEISHU_SUBSCRIPTION_READ_FAILED", status: 502 });
});

test("serves cached reads within the TTL and refreshes after expiry", async () => {
  const data = fixture({ subscribed: true });
  let clock = 1_000;
  const subscriptions = createFeishuBaseSubscriptionClient({
    client: data.client, now: () => clock, cacheTtlMs: 10_000,
  });

  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
  clock += 9_999;
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
  assert.equal(data.calls.length, 1);
  clock += 1;
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
  assert.equal(data.calls.length, 2);
});

test("merges concurrent reads for one Base into a single Feishu request", async () => {
  const data = fixture({ subscribed: false });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const original = data.client.drive.v1.file.getSubscribe;
  data.client.drive.v1.file.getSubscribe = async (request) => {
    await gate;
    return original(request);
  };
  const subscriptions = createFeishuBaseSubscriptionClient({ client: data.client });

  const reads = [subscriptions.get("bas_demo"), subscriptions.get("bas_demo"), subscriptions.get("bas_other")];
  release();
  assert.deepEqual(await Promise.all(reads), [{ subscribed: false }, { subscribed: false }, { subscribed: false }]);
  assert.deepEqual(data.calls.map((call) => call.request.path.file_token), ["bas_demo", "bas_other"]);
});

test("updates the cache from the verified result after subscribe and unsubscribe", async () => {
  const data = fixture({ subscribed: false });
  const subscriptions = createFeishuBaseSubscriptionClient({ client: data.client });

  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: false });
  assert.deepEqual(await subscriptions.subscribe("bas_demo"), { subscribed: true });
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
  assert.deepEqual(await subscriptions.unsubscribe("bas_demo"), { subscribed: false });
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: false });
  assert.deepEqual(data.calls.map((call) => call.operation), ["get", "subscribe", "get", "unsubscribe", "get"]);
});

test("does not let an older in-flight read overwrite the verified mutation result", async () => {
  const data = fixture({ subscribed: false });
  let releaseStale;
  const staleGate = new Promise((resolve) => { releaseStale = resolve; });
  let first = true;
  const original = data.client.drive.v1.file.getSubscribe;
  data.client.drive.v1.file.getSubscribe = async (request) => {
    if (first) {
      first = false;
      await staleGate;
      return { code: 0, data: { is_subscribe: false } };
    }
    return original(request);
  };
  const subscriptions = createFeishuBaseSubscriptionClient({ client: data.client });

  const staleRead = subscriptions.get("bas_demo");
  assert.deepEqual(await subscriptions.subscribe("bas_demo"), { subscribed: true });
  releaseStale();
  assert.deepEqual(await staleRead, { subscribed: false });
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
});

test("maps Feishu rate limits to a distinct safe code and logs only numeric codes", async () => {
  const warnings = [];
  const logger = { warn: (message) => warnings.push(message) };
  let clock = 0;
  const data = fixture();
  let calls = 0;
  let limited = true;
  data.client.drive.v1.file.getSubscribe = async () => {
    calls += 1;
    if (!limited) return { code: 0, data: { is_subscribe: true } };
    const error = new Error("Request failed with status code 429 tenant_access_token=t-secret");
    error.code = "ERR_BAD_REQUEST";
    error.response = { status: 429, data: { code: 99991400, msg: "request trigger frequency limit" } };
    throw error;
  };
  const subscriptions = createFeishuBaseSubscriptionClient({
    client: data.client, logger, now: () => clock, rateLimitCooldownMs: 60_000,
  });

  await assert.rejects(subscriptions.get("bas_demo"), (error) => {
    assert.equal(error.code, "FEISHU_SUBSCRIPTION_RATE_LIMITED");
    assert.equal(error.status, 429);
    assert.equal(error.feishuCode, 99991400);
    assert.doesNotMatch(error.message, /secret|frequency/u);
    return true;
  });
  assert.deepEqual(warnings, [
    "Feishu subscription request failed: code=FEISHU_SUBSCRIPTION_RATE_LIMITED feishuCode=99991400 httpStatus=429",
  ]);

  // During the cooldown other Bases fail fast without calling Feishu again.
  await assert.rejects(subscriptions.get("bas_other"), { code: "FEISHU_SUBSCRIPTION_RATE_LIMITED", status: 429 });
  assert.equal(calls, 1);
  clock = 60_000;
  limited = false;
  assert.deepEqual(await subscriptions.get("bas_other"), { subscribed: true });
});

test("recognizes rate-limit codes in non-zero SDK responses and logs other Feishu codes", async () => {
  const warnings = [];
  const data = fixture();
  data.client.drive.v1.file.getSubscribe = async () => ({ code: 99991400, msg: "private remote detail" });
  const limited = createFeishuBaseSubscriptionClient({ client: data.client, logger: { warn: (m) => warnings.push(m) } });
  await assert.rejects(limited.get("bas_demo"), { code: "FEISHU_SUBSCRIPTION_RATE_LIMITED", status: 429 });

  data.client.drive.v1.file.getSubscribe = async () => ({ code: 1061004, msg: "private remote detail" });
  const forbidden = createFeishuBaseSubscriptionClient({ client: data.client, logger: { warn: (m) => warnings.push(m) } });
  await assert.rejects(forbidden.get("bas_demo"), { code: "FEISHU_SUBSCRIPTION_READ_FAILED", status: 502 });
  assert.deepEqual(warnings, [
    "Feishu subscription request failed: code=FEISHU_SUBSCRIPTION_RATE_LIMITED feishuCode=99991400",
    "Feishu subscription request failed: code=FEISHU_SUBSCRIPTION_READ_FAILED feishuCode=1061004",
  ]);
});

function fakeTime() {
  const time = { clock: 0, sleeps: [] };
  time.now = () => time.clock;
  // Yield a macrotask first so requests already sent settle before time moves on.
  time.sleep = async (ms) => {
    time.sleeps.push(ms);
    await new Promise((resolve) => { setImmediate(resolve); });
    time.clock += ms;
  };
  return time;
}

function rateLimitError() {
  const error = new Error("Request failed with status code 400");
  error.response = { status: 400, data: { code: 99991400, msg: "request trigger frequency limit" } };
  return error;
}

test("spaces Feishu subscription requests for different Bases by the minimum interval", async () => {
  const time = fakeTime();
  const data = fixture({ subscribed: true });
  const startedAt = [];
  const original = data.client.drive.v1.file.getSubscribe;
  data.client.drive.v1.file.getSubscribe = async (request) => {
    startedAt.push([request.path.file_token, time.clock]);
    return original(request);
  };
  const subscriptions = createThrottledClient({
    client: data.client, now: time.now, sleep: time.sleep, minRequestIntervalMs: 6_000,
  });

  const results = await Promise.all(["bas_a", "bas_b", "bas_c"].map((token) => subscriptions.get(token)));
  assert.deepEqual(results, [{ subscribed: true }, { subscribed: true }, { subscribed: true }]);
  assert.deepEqual(startedAt, [["bas_a", 0], ["bas_b", 6_000], ["bas_c", 12_000]]);
  assert.deepEqual(time.sleeps, [6_000, 6_000]);
});

test("doubles the rate-limit cooldown on consecutive limits up to the cap and resets it after a success", async () => {
  const time = fakeTime();
  const data = fixture();
  let calls = 0;
  let limited = true;
  data.client.drive.v1.file.getSubscribe = async () => {
    calls += 1;
    if (limited) throw rateLimitError();
    return { code: 0, data: { is_subscribe: true } };
  };
  const subscriptions = createThrottledClient({
    client: data.client, now: time.now, sleep: time.sleep,
    minRequestIntervalMs: 0, rateLimitCooldownMs: 60_000, maxRateLimitCooldownMs: 240_000,
  });
  const limitedRead = (token) => assert.rejects(
    subscriptions.get(token),
    { code: "FEISHU_SUBSCRIPTION_RATE_LIMITED", status: 429 },
  );

  await limitedRead("bas_demo"); // t=0 -> cooldown 60s
  assert.equal(calls, 1);
  time.clock = 59_999; await limitedRead("bas_demo"); assert.equal(calls, 1);
  time.clock = 60_000; await limitedRead("bas_demo"); assert.equal(calls, 2); // -> 120s
  time.clock = 179_999; await limitedRead("bas_demo"); assert.equal(calls, 2);
  time.clock = 180_000; await limitedRead("bas_demo"); assert.equal(calls, 3); // -> 240s (cap)
  time.clock = 419_999; await limitedRead("bas_demo"); assert.equal(calls, 3);
  time.clock = 420_000; await limitedRead("bas_demo"); assert.equal(calls, 4); // stays 240s
  time.clock = 659_999; await limitedRead("bas_demo"); assert.equal(calls, 4);

  time.clock = 660_000;
  limited = false;
  assert.deepEqual(await subscriptions.get("bas_demo"), { subscribed: true });
  assert.equal(calls, 5);

  // After a success the next limit starts again at the base cooldown.
  limited = true;
  await limitedRead("bas_other"); assert.equal(calls, 6); // -> 60s
  time.clock = 719_999; await limitedRead("bas_other"); assert.equal(calls, 6);
  time.clock = 720_000; await limitedRead("bas_other"); assert.equal(calls, 7);
});

test("a request queued behind one that hits the rate limit fails fast instead of reaching Feishu", async () => {
  const time = fakeTime();
  const warnings = [];
  const data = fixture();
  const requested = [];
  data.client.drive.v1.file.getSubscribe = async (request) => {
    requested.push(request.path.file_token);
    throw rateLimitError();
  };
  const subscriptions = createThrottledClient({
    client: data.client, logger: { warn: (message) => warnings.push(message) },
    now: time.now, sleep: time.sleep, minRequestIntervalMs: 6_000, rateLimitCooldownMs: 60_000,
  });

  const results = await Promise.allSettled(["bas_a", "bas_b", "bas_c"].map((token) => subscriptions.get(token)));
  assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected", "rejected"]);
  for (const result of results) {
    assert.equal(result.reason.code, "FEISHU_SUBSCRIPTION_RATE_LIMITED");
    assert.equal(result.reason.status, 429);
  }
  assert.deepEqual(requested, ["bas_a"]);
  assert.equal(warnings.length, 1);
});

test("subscribe and unsubscribe are still sent, paced, during a rate-limit cooldown; only the verification read fails fast", async () => {
  const time = fakeTime();
  const data = fixture();
  const reads = [];
  const mutations = [];
  data.client.drive.v1.file.getSubscribe = async (request) => {
    reads.push([request.path.file_token, time.clock]);
    throw rateLimitError();
  };
  data.client.drive.v1.file.subscribe = async (request) => {
    mutations.push(["subscribe", request.path.file_token, time.clock]);
    return { code: 0, data: {} };
  };
  data.client.drive.v1.file.deleteSubscribe = async (request) => {
    mutations.push(["unsubscribe", request.path.file_token, time.clock]);
    return { code: 0, data: {} };
  };
  const subscriptions = createThrottledClient({
    client: data.client, now: time.now, sleep: time.sleep, minRequestIntervalMs: 6_000, rateLimitCooldownMs: 60_000,
  });
  const rateLimited = { code: "FEISHU_SUBSCRIPTION_RATE_LIMITED", status: 429 };

  // t=0: a read hits the limit and starts a 60s cooldown.
  await assert.rejects(subscriptions.get("bas_a"), rateLimited);

  const results = await Promise.allSettled([subscriptions.subscribe("bas_b"), subscriptions.unsubscribe("bas_c")]);
  // Mutations change remote state, so the cooldown does not block them; they still take turns at the shared gate.
  assert.deepEqual(mutations, [["subscribe", "bas_b", 6_000], ["unsubscribe", "bas_c", 12_000]]);
  assert.deepEqual(time.sleeps, [6_000, 6_000]);
  // The follow-up verification reads are still inside the cooldown and fail fast without reaching Feishu.
  assert.deepEqual(reads, [["bas_a", 0]]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.code, rateLimited.code);
    assert.equal(result.reason.status, rateLimited.status);
  }
});

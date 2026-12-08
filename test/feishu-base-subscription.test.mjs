import assert from "node:assert/strict";
import test from "node:test";

import { createFeishuBaseSubscriptionClient } from "../src/feishu-base-subscription.mjs";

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

const BASE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;

/** Successful reads stay valid this long; Feishu limits getSubscribe to roughly 10 calls per minute. */
export const DEFAULT_SUBSCRIPTION_CACHE_TTL_MS = 10 * 60_000;
/** After Feishu reports a rate limit, reads fail fast for this long instead of extending the limit window. */
export const DEFAULT_SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** Consecutive rate limits double the cooldown up to this cap; any successful request resets it. */
export const DEFAULT_SUBSCRIPTION_MAX_RATE_LIMIT_COOLDOWN_MS = 10 * 60_000;
/**
 * Every Feishu subscription request, for any Base, starts at least this long after the previous one.
 * Without this, all uncached Bases fire together when a cooldown ends, exhaust the ~10/min quota at
 * once and immediately trigger the next cooldown.
 */
export const DEFAULT_SUBSCRIPTION_MIN_REQUEST_INTERVAL_MS = 6_000;

// Feishu Open Platform "request trigger frequency limit" codes.
const FEISHU_RATE_LIMIT_CODES = new Set([99991400]);
const RATE_LIMITED = "FEISHU_SUBSCRIPTION_RATE_LIMITED";

function failure(message, code, status = 502) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function rateLimitedFailure() {
  return failure("Feishu subscription request was rate limited", RATE_LIMITED, 429);
}

function baseToken(value) {
  if (typeof value !== "string" || !BASE_TOKEN_PATTERN.test(value.trim())) {
    throw failure("Base token is invalid", "INVALID_BASE_TOKEN", 400);
  }
  return value.trim();
}

function operation(client, name) {
  const method = client?.drive?.v1?.file?.[name];
  if (typeof method !== "function") {
    throw failure("Feishu subscription client is unavailable", "FEISHU_SUBSCRIPTION_UNAVAILABLE", 503);
  }
  return method.bind(client.drive.v1.file);
}

function numericCode(value) {
  const number = typeof value === "string" && /^\d{1,12}$/u.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) ? number : null;
}

/** Extracts only the numeric Feishu code and HTTP status from a response or SDK/axios error. */
function remoteDetails(source) {
  const response = source?.response;
  const httpStatus = Number.isInteger(response?.status) ? response.status
    : Number.isInteger(source?.status) ? source.status : null;
  const feishuCode = numericCode(response?.data?.code) ?? numericCode(source?.code);
  return { httpStatus, feishuCode };
}

function isRateLimited({ httpStatus, feishuCode }) {
  return httpStatus === 429 || (feishuCode !== null && FEISHU_RATE_LIMIT_CODES.has(feishuCode));
}

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function nonNegative(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Access one Base's record-change event subscription through the official SDK. */
export function createFeishuBaseSubscriptionClient({
  client,
  logger = null,
  now = Date.now,
  sleep = defaultSleep,
  cacheTtlMs = DEFAULT_SUBSCRIPTION_CACHE_TTL_MS,
  rateLimitCooldownMs = DEFAULT_SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS,
  maxRateLimitCooldownMs = DEFAULT_SUBSCRIPTION_MAX_RATE_LIMIT_COOLDOWN_MS,
  minRequestIntervalMs = DEFAULT_SUBSCRIPTION_MIN_REQUEST_INTERVAL_MS,
} = {}) {
  const getSubscribe = operation(client, "getSubscribe");
  const subscribe = operation(client, "subscribe");
  const deleteSubscribe = operation(client, "deleteSubscribe");
  const cache = new Map();
  const inflight = new Map();

  const baseCooldownMs = nonNegative(rateLimitCooldownMs, DEFAULT_SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS);
  const cooldownCapMs = Math.max(
    baseCooldownMs,
    nonNegative(maxRateLimitCooldownMs, DEFAULT_SUBSCRIPTION_MAX_RATE_LIMIT_COOLDOWN_MS),
  );
  const requestIntervalMs = nonNegative(minRequestIntervalMs, DEFAULT_SUBSCRIPTION_MIN_REQUEST_INTERVAL_MS);

  let rateLimitedUntil = 0;
  let consecutiveRateLimits = 0;

  function inCooldown() {
    return now() < rateLimitedUntil;
  }

  function noteRateLimited() {
    const cooldown = Math.min(cooldownCapMs, baseCooldownMs * (2 ** consecutiveRateLimits));
    consecutiveRateLimits += 1;
    rateLimitedUntil = now() + cooldown;
  }

  // One start-time gate shared by every Base. It only spaces out when requests
  // are sent; it never waits for an earlier request to finish.
  let nextRequestAt = 0;
  let gate = Promise.resolve();
  function acquireRequestSlot() {
    const slot = gate.then(async () => {
      const wait = nextRequestAt - now();
      if (wait > 0) await sleep(wait);
      nextRequestAt = now() + requestIntervalMs;
    });
    gate = slot.catch(() => {});
    return slot;
  }

  function report(code, details) {
    if (typeof logger?.warn !== "function") return;
    const parts = [`code=${code}`];
    if (details.feishuCode !== null) parts.push(`feishuCode=${details.feishuCode}`);
    if (details.httpStatus !== null) parts.push(`httpStatus=${details.httpStatus}`);
    logger.warn(`Feishu subscription request failed: ${parts.join(" ")}`);
  }

  function remoteFailure(details, code, cause) {
    const rateLimited = isRateLimited(details);
    const safeCode = rateLimited ? RATE_LIMITED : code;
    if (rateLimited) noteRateLimited();
    report(safeCode, details);
    const error = rateLimited
      ? rateLimitedFailure()
      : failure("Feishu subscription request failed", code);
    Object.defineProperty(error, "feishuCode", { value: details.feishuCode, enumerable: false });
    if (cause !== undefined) Object.defineProperty(error, "cause", { value: cause, enumerable: false });
    return error;
  }

  async function call(method, request, code, { respectCooldown = false } = {}) {
    await acquireRequestSlot();
    // A request that queued behind one which hit the limit must not be sent.
    if (respectCooldown && inCooldown()) throw rateLimitedFailure();
    let response;
    try {
      response = await method(request);
    } catch (cause) {
      throw remoteFailure(remoteDetails(cause), code, cause);
    }
    if (!response || response.code !== 0) {
      throw remoteFailure(remoteDetails(response), code);
    }
    consecutiveRateLimits = 0;
    return response;
  }

  function requestFor(token) {
    return {
      path: { file_token: token },
      params: { file_type: "bitable" },
    };
  }

  async function fetchSubscription(token) {
    if (inCooldown()) throw rateLimitedFailure();
    const response = await call(
      getSubscribe,
      requestFor(token),
      "FEISHU_SUBSCRIPTION_READ_FAILED",
      { respectCooldown: true },
    );
    if (typeof response.data?.is_subscribe !== "boolean") {
      throw failure("Feishu subscription response is invalid", "FEISHU_SUBSCRIPTION_INVALID_RESPONSE");
    }
    return { subscribed: response.data.is_subscribe };
  }

  // Concurrent reads for one Base share a single Feishu request. A mutation
  // bumps the generation so an older in-flight read cannot overwrite the
  // verified post-mutation state in the cache.
  const generations = new Map();
  function read(token) {
    const pending = inflight.get(token);
    if (pending) return pending;
    const generation = generations.get(token) ?? 0;
    const promise = fetchSubscription(token)
      .then((result) => {
        if ((generations.get(token) ?? 0) === generation) {
          cache.set(token, { subscribed: result.subscribed, expiresAt: now() + cacheTtlMs });
        }
        return result;
      })
      .finally(() => {
        if (inflight.get(token) === promise) inflight.delete(token);
      });
    inflight.set(token, promise);
    return promise;
  }

  async function get(value) {
    const token = baseToken(value);
    const cached = cache.get(token);
    if (cached && cached.expiresAt > now()) return { subscribed: cached.subscribed };
    const result = await read(token);
    return { subscribed: result.subscribed };
  }

  async function mutate(value, method, expected) {
    const token = baseToken(value);
    generations.set(token, (generations.get(token) ?? 0) + 1);
    cache.delete(token);
    inflight.delete(token);
    await call(method, requestFor(token), "FEISHU_SUBSCRIPTION_MUTATION_FAILED");
    const result = await read(token);
    if (result.subscribed !== expected) {
      throw failure("Feishu subscription verification failed", "FEISHU_SUBSCRIPTION_VERIFY_FAILED");
    }
    return { subscribed: result.subscribed };
  }

  return Object.freeze({
    get,
    subscribe: (value) => mutate(value, subscribe, true),
    unsubscribe: (value) => mutate(value, deleteSubscribe, false),
  });
}

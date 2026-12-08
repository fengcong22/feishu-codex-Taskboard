const BASE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;

/** Successful reads stay valid this long; Feishu limits getSubscribe to roughly 10 calls per minute. */
export const DEFAULT_SUBSCRIPTION_CACHE_TTL_MS = 10 * 60_000;
/** After Feishu reports a rate limit, reads fail fast for this long instead of extending the limit window. */
export const DEFAULT_SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS = 60_000;

// Feishu Open Platform "request trigger frequency limit" codes.
const FEISHU_RATE_LIMIT_CODES = new Set([99991400]);
const RATE_LIMITED = "FEISHU_SUBSCRIPTION_RATE_LIMITED";

function failure(message, code, status = 502) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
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

/** Access one Base's record-change event subscription through the official SDK. */
export function createFeishuBaseSubscriptionClient({
  client,
  logger = null,
  now = Date.now,
  cacheTtlMs = DEFAULT_SUBSCRIPTION_CACHE_TTL_MS,
  rateLimitCooldownMs = DEFAULT_SUBSCRIPTION_RATE_LIMIT_COOLDOWN_MS,
} = {}) {
  const getSubscribe = operation(client, "getSubscribe");
  const subscribe = operation(client, "subscribe");
  const deleteSubscribe = operation(client, "deleteSubscribe");
  const cache = new Map();
  const inflight = new Map();
  let rateLimitedUntil = 0;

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
    if (rateLimited) rateLimitedUntil = now() + rateLimitCooldownMs;
    report(safeCode, details);
    const error = rateLimited
      ? failure("Feishu subscription request was rate limited", RATE_LIMITED, 429)
      : failure("Feishu subscription request failed", code);
    Object.defineProperty(error, "feishuCode", { value: details.feishuCode, enumerable: false });
    if (cause !== undefined) Object.defineProperty(error, "cause", { value: cause, enumerable: false });
    return error;
  }

  async function call(method, request, code) {
    let response;
    try {
      response = await method(request);
    } catch (cause) {
      throw remoteFailure(remoteDetails(cause), code, cause);
    }
    if (!response || response.code !== 0) {
      throw remoteFailure(remoteDetails(response), code);
    }
    return response;
  }

  function requestFor(token) {
    return {
      path: { file_token: token },
      params: { file_type: "bitable" },
    };
  }

  async function fetchSubscription(token) {
    if (now() < rateLimitedUntil) {
      throw failure("Feishu subscription request was rate limited", RATE_LIMITED, 429);
    }
    const response = await call(getSubscribe, requestFor(token), "FEISHU_SUBSCRIPTION_READ_FAILED");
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

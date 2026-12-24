/**
 * Bounded async worker pool used by batch research operations.
 *
 * Results keep input order and callers retain error handling. Default concurrency
 * is one so existing sequential behavior is preserved unless a caller opts in.
 */
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** True for provider throttling errors that are safe to retry with backoff. */
export function isRateLimitError(error) {
  if (!error) return false;
  if (error.status === 429 || error.statusCode === 429 || error.code === 429) return true;
  return /(?:\b429\b|rate.?limit|too many requests|overloaded)/i.test(String(error.message ?? error));
}

/** Retry a single rate-limited call with bounded exponential-ish backoff. */
export async function retryOnRateLimit(task, { retries = 2, baseDelayMs = 150, signal } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await task();
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted || !isRateLimitError(error) || attempt >= retries) throw error;
      attempt += 1;
      await new Promise((resolve, reject) => {
        let timer;
        let onAbort;
        const cleanup = () => {
          clearTimeout(timer);
          if (onAbort) signal?.removeEventListener('abort', onAbort);
        };
        timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(1, baseDelayMs) * attempt);
        if (!signal) return;
        onAbort = () => { cleanup(); reject(abortError()); };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

export async function mapConcurrent(items, worker, { concurrency = 1, signal, maxCalls = 0 } = {}) {
  const list = Array.from(items ?? []);
  if (!list.length) return [];
  const limit = Math.max(1, Math.min(list.length, Math.trunc(Number(concurrency)) || 1));
  const callLimit = Number.isFinite(Number(maxCalls)) ? Math.max(0, Math.trunc(Number(maxCalls))) : 0;
  let launched = 0;
  const runOne = async (item, index) => {
    // Preserve the pre-aborted single-call contract while stopping later lanes.
    if (signal?.aborted && launched > 0) throw abortError();
    if (callLimit && launched >= callLimit) {
      throw Object.assign(new Error(`scheduler call budget exhausted (${callLimit})`), { name: 'BudgetError', code: 'BUDGET' });
    }
    launched += 1;
    return worker(item, index);
  };

  if (limit === 1) {
    const results = [];
    for (const item of list) results.push(await runOne(item));
    return results;
  }

  const results = new Array(list.length);
  let next = 0;
  let failure = null;
  const lanes = Array.from({ length: limit }, async () => {
    for (;;) {
      if (failure) return;
      const index = next;
      next += 1;
      if (index >= list.length) return;
      try {
        results[index] = await runOne(list[index], index);
      } catch (error) {
        if (!failure) failure = error;
        return;
      }
    }
  });
  await Promise.all(lanes);
  if (failure) throw failure;
  return results;
}

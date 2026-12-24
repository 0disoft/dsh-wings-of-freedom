/**
 * Bounded async worker pool used by batch research operations.
 *
 * Results keep input order and callers retain error handling. Default concurrency
 * is one so existing sequential behavior is preserved unless a caller opts in.
 */
export async function mapConcurrent(items, worker, { concurrency = 1 } = {}) {
  const list = Array.from(items ?? []);
  if (!list.length) return [];
  const limit = Math.max(1, Math.min(list.length, Math.trunc(Number(concurrency)) || 1));

  if (limit === 1) {
    const results = [];
    for (const item of list) results.push(await worker(item));
    return results;
  }

  const results = new Array(list.length);
  let next = 0;
  const lanes = Array.from({ length: limit }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

/**
 * Runs synchronous code as a promise: a throw becomes a rejection. In-memory adapters use it
 * to honour async ports exactly like their database counterparts (errors never escape
 * synchronously, results are never shared by reference).
 */
export function defer<T>(fn: () => T): Promise<T> {
  return new Promise((resolve) => {
    resolve(fn());
  });
}

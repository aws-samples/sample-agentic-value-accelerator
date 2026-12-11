/**
 * Seeded deterministic PRNG for ILLUSTRATIVE (mock) series.
 *
 * Mock trends used to call Math.random() at render/module time, so charts
 * jittered and two reads of the same screen disagreed. Values from here are
 * identical on every render and reload for a given seed, but they are still
 * illustrative, NOT measured. Never relabel them as live data; keep the
 * MockDataBadge on anything that consumes them.
 */

/** FNV-1a string hash -> 32-bit seed. */
export function hashSeed(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: returns a function yielding floats in [0, 1), like Math.random. */
export function seededRandom(key: string | number): () => number {
  let a = typeof key === 'string' ? hashSeed(key) : key >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

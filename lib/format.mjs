// Shared formatting, percentile, and numeric helpers (zero dependencies).

export function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

export function round(n, digits = 1) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = clamp(p, 0, 1) * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

export function summarizeNumbers(values) {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { count: 0, min: 0, median: 0, avg: 0, p90: 0, max: 0, sum: 0 };
  }
  let sum = 0;
  for (const v of clean) sum += v;
  return {
    count: clean.length,
    min: clean[0],
    median: percentile(clean, 0.5),
    avg: sum / clean.length,
    p90: percentile(clean, 0.9),
    max: clean[clean.length - 1],
    sum,
  };
}

export function parsePositiveInt(val, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

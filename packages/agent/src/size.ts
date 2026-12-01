/**
 * Estimates a message's size without serializing it.
 * Approximates the JSON size (strings counted in characters, binaries in bytes).
 *
 * Bounded cost whatever the data (it may come from a client):
 * depth and node count are capped, the walk stops as soon as the budget is spent
 * (even in the middle of a huge array or object), cyclic structures are cut by depth.
 * Never throws: a getter or a Proxy that fails yields a partial estimate.
 */

const MAX_DEPTH = 8;
const MAX_NODES = 2000;

interface Budget {
  nodes: number;
}

export function estimateSize(args: readonly unknown[]): number {
  const budget: Budget = { nodes: 0 };
  let total = 2; // array brackets
  try {
    for (const a of args) {
      if (typeof a === "function") continue; // acknowledgement callback
      total += walk(a, 0, budget) + 1;
      if (budget.nodes > MAX_NODES) break;
    }
  } catch {
    /* partial estimate: never pass an error up to the game */
  }
  return total;
}

function walk(v: unknown, depth: number, budget: Budget): number {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH) return 0;
  switch (typeof v) {
    case "string":
      return v.length + 2;
    case "number":
      return 8;
    case "boolean":
      return v ? 4 : 5;
    case "bigint":
      return 8;
    case "undefined":
    case "function":
    case "symbol":
      return 0;
  }
  if (v === null) return 4;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  if (v instanceof ArrayBuffer) return v.byteLength;
  if (Array.isArray(v)) {
    let s = 2;
    for (let i = 0; i < v.length; i++) {
      s += walk(v[i], depth + 1, budget) + 1;
      if (budget.nodes > MAX_NODES) break;
    }
    return s;
  }
  if (v instanceof Date) return 26;
  let s = 2;
  for (const key in v as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
    s += key.length + 4 + walk((v as Record<string, unknown>)[key], depth + 1, budget);
    if (budget.nodes > MAX_NODES) break;
  }
  return s;
}

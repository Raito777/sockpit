/**
 * Estimation de la taille d'un message, sans le sérialiser.
 * Approximation de la taille JSON (chaînes comptées en caractères, binaires en octets).
 * Plafonnée en profondeur et en nombre de nœuds pour garder un coût borné.
 */

const MAX_DEPTH = 8;
const MAX_NODES = 2000;

export function estimateSize(args: readonly unknown[]): number {
  const budget = { nodes: 0 };
  let total = 2; // crochets du tableau
  for (const a of args) {
    if (typeof a === "function") continue; // callback d'accusé de réception
    total += walk(a, 0, budget) + 1;
  }
  return total;
}

function walk(v: unknown, depth: number, budget: { nodes: number }): number {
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
    for (const x of v) s += walk(x, depth + 1, budget) + 1;
    return s;
  }
  if (v instanceof Date) return 26;
  let s = 2;
  for (const key in v as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
    s += key.length + 4 + walk((v as Record<string, unknown>)[key], depth + 1, budget);
  }
  return s;
}

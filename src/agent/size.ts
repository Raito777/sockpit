/**
 * Estimation de la taille d'un message, sans le sérialiser.
 * Approximation de la taille JSON (chaînes comptées en caractères, binaires en octets).
 *
 * Coût borné quelles que soient les données (elles peuvent venir d'un client) :
 * profondeur et nombre de nœuds plafonnés, parcours arrêté dès que le budget est épuisé
 * (même au milieu d'un énorme tableau ou objet), structures cycliques coupées par la profondeur.
 * Ne lève jamais d'erreur : un accesseur (getter) ou un Proxy qui échoue donne une estimation partielle.
 */

const MAX_DEPTH = 8;
const MAX_NODES = 2000;

interface Budget {
  nodes: number;
}

export function estimateSize(args: readonly unknown[]): number {
  const budget: Budget = { nodes: 0 };
  let total = 2; // crochets du tableau
  try {
    for (const a of args) {
      if (typeof a === "function") continue; // callback d'accusé de réception
      total += walk(a, 0, budget) + 1;
      if (budget.nodes > MAX_NODES) break;
    }
  } catch {
    /* estimation partielle : ne jamais remonter d'erreur au jeu */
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

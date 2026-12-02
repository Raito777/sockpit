/**
 * Tokens read from TypeScript, for what CSS can't style: the map's Canvas and the uPlot timeline.
 * tokens.css is the source; the fallbacks below are used when it isn't loaded (tests), and a test
 * checks that they match it.
 */

export const TOKEN_FALLBACKS = {
  "--color-bg": "#0e1319",
  "--color-surface": "#151c25",
  "--color-surface-raised": "#1b2430",
  "--color-border": "#26313e",
  "--color-border-strong": "#5c6b7d",
  "--color-track": "#202b38",
  "--color-text": "#e6ebf1",
  "--color-text-secondary": "#b7c3d1",
  "--color-text-muted": "#93a1b3",
  "--color-text-faint": "#7a8a9e",
  "--color-selected-border": "#4a78b8",
  "--color-link": "#8dbbff",
  "--color-live": "#6bd38a",
  "--color-error": "#ff6a1a",
  "--color-error-text": "#ff8a4c",
  "--kind-in": "#6aa9ff",
  "--kind-out": "#b59bff",
  "--kind-bcast": "#4fd6b8",
  "--kind-group": "#b7d86a",
  "--kind-wire": "#ff7ab0",
  "--kind-trigger": "#ff8a4c",
  "--kind-off": "#7a8a9e",
  "--font-sans": '"Barlow", system-ui, -apple-system, "Segoe UI", sans-serif',
  "--font-mono": '"Red Hat Mono", ui-monospace, "Cascadia Mono", Consolas, monospace',
} as const;

export type TokenName = keyof typeof TOKEN_FALLBACKS;

const cache = new Map<TokenName, string>();

/** Resolved value of a token (cached: the theme doesn't change while the page is open). */
export function token(name: TokenName): string {
  let v = cache.get(name);
  if (v !== undefined) return v;
  v = "";
  if (typeof document !== "undefined") v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!v) v = TOKEN_FALLBACKS[name];
  cache.set(name, v);
  return v;
}

/** Same colour with an alpha (hex colours only: the tokens are hex). */
export function alpha(hex: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

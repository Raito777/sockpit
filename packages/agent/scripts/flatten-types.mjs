/**
 * Format v1 types copied into the published package (decision Q3: zero dependencies).
 *
 * @sockpit/protocol types are inferred from TypeBox schemas (`Static<typeof …>`):
 * re-exporting them as is would force users to install @sockpit/protocol and typebox to
 * get the types. This script asks TypeScript for the expanded form of each type and writes it
 * to dist/protocol.d.ts; dist/types.d.ts then points to that file. Finally, it checks
 * that each copied type is identical to the original (assignable both ways).
 *
 *   node scripts/flatten-types.mjs      (after tsc, via npm run build)
 */

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const NAMES = ["AgentInfo", "AgentMode", "Batch", "CollectorReply", "Counters", "ObsEvent", "ObsEventKind", "Shed", "Snapshot", "TriggerSource", "TypeCounter"];

const options = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  customConditions: ["@sockpit/source"],
  strict: true,
  noEmit: true,
  skipLibCheck: true,
};

function program(files) {
  return ts.createProgram(files, options);
}

const tmp = mkdtempSync(join(root, ".flatten-"));
try {
  // 1. Expanded form of each type.
  const probe = join(tmp, "probe.ts");
  writeFileSync(probe, `import type { ${NAMES.join(", ")} } from "@sockpit/protocol";\n${NAMES.map((n) => `export type __${n} = ${n};`).join("\n")}\n`);
  let p = program([probe]);
  const checker = p.getTypeChecker();
  const sf = p.getSourceFile(probe);
  const flags = ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.InTypeAlias | ts.NodeBuilderFlags.MultilineObjectLiterals | ts.NodeBuilderFlags.IgnoreErrors;
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const out = [];
  for (const stmt of sf.statements) {
    if (!ts.isTypeAliasDeclaration(stmt)) continue;
    const name = stmt.name.text.slice(2);
    const node = checker.typeToTypeNode(checker.getTypeAtLocation(stmt.name), undefined, flags);
    const text = printer.printNode(ts.EmitHint.Unspecified, node, sf);
    if (/\bStatic\b|typebox|import\(/.test(text)) throw new Error(`${name}: form not expanded (${text.slice(0, 80)}…)`);
    out.push(`export type ${name} = ${text};`);
  }
  const header = `/**\n * Sockpit event format v1 (frozen on November 30, 2026), copied from @sockpit/protocol\n * at build time (scripts/flatten-types.mjs): no dependencies, not even for types.\n * Generated file: do not edit.\n */\n\n`;
  const protocolDts = header + out.join("\n\n") + "\n";
  writeFileSync(join(dist, "protocol.d.ts"), protocolDts);

  // 2. dist/types.d.ts points to the copy.
  const typesPath = join(dist, "types.d.ts");
  const types = readFileSync(typesPath, "utf8");
  const replaced = types.replace(/from "@sockpit\/protocol"/, 'from "./protocol.js"');
  if (replaced === types) throw new Error("dist/types.d.ts : import de @sockpit/protocol introuvable");
  writeFileSync(typesPath, replaced);
  for (const f of ["index.d.ts", "register.d.ts", "size.d.ts", "types.d.ts", "protocol.d.ts"]) {
    if (readFileSync(join(dist, f), "utf8").includes("@sockpit/protocol\"")) throw new Error(`dist/${f} still depends on @sockpit/protocol`);
  }

  // 3. Check: copy and original assignable both ways.
  const check = join(tmp, "check.ts");
  writeFileSync(join(tmp, "protocol.d.ts"), protocolDts);
  writeFileSync(check, `import type * as O from "@sockpit/protocol";\nimport type * as C from "./protocol.js";\n` +
    `type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;\n` +
    NAMES.map((n) => `const _${n}: Same<O.${n}, C.${n}> = true;`).join("\n") + "\n");
  p = program([check]);
  const diags = ts.getPreEmitDiagnostics(p);
  if (diags.length) {
    throw new Error("copied types differ from the original:\n" + ts.formatDiagnostics(diags, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => root, getNewLine: () => "\n" }));
  }
  console.log(`[flatten-types] ${NAMES.length} types copied to dist/protocol.d.ts, identical to @sockpit/protocol`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/**
 * Types du format v1 recopiés dans le paquet publié (décision Q3 : zéro dépendance).
 *
 * Les types de @sockpit/protocol sont déduits de schémas TypeBox (`Static<typeof …>`) : les
 * réexporter tels quels obligerait l'utilisateur à installer @sockpit/protocol et typebox pour
 * avoir les types. Ce script demande à TypeScript la forme développée de chaque type et l'écrit
 * dans dist/protocol.d.ts ; dist/types.d.ts pointe ensuite vers ce fichier. Il vérifie enfin
 * que chaque type recopié est identique à l'original (assignable dans les deux sens).
 *
 *   node scripts/flatten-types.mjs      (après tsc, par npm run build)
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
  // 1. Forme développée de chaque type.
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
    if (/\bStatic\b|typebox|import\(/.test(text)) throw new Error(`${name} : forme non développée (${text.slice(0, 80)}…)`);
    out.push(`export type ${name} = ${text};`);
  }
  const header = `/**\n * Format d'événement v1 de Sockpit (figé le 30 novembre 2026), recopié de @sockpit/protocol\n * à la compilation (scripts/flatten-types.mjs) : aucune dépendance, même pour les types.\n * Fichier produit : ne pas modifier.\n */\n\n`;
  const protocolDts = header + out.join("\n\n") + "\n";
  writeFileSync(join(dist, "protocol.d.ts"), protocolDts);

  // 2. dist/types.d.ts pointe vers la copie.
  const typesPath = join(dist, "types.d.ts");
  const types = readFileSync(typesPath, "utf8");
  const replaced = types.replace(/from "@sockpit\/protocol"/, 'from "./protocol.js"');
  if (replaced === types) throw new Error("dist/types.d.ts : import de @sockpit/protocol introuvable");
  writeFileSync(typesPath, replaced);
  for (const f of ["index.d.ts", "register.d.ts", "size.d.ts", "types.d.ts", "protocol.d.ts"]) {
    if (readFileSync(join(dist, f), "utf8").includes("@sockpit/protocol\"")) throw new Error(`dist/${f} dépend encore de @sockpit/protocol`);
  }

  // 3. Vérification : copie et original assignables dans les deux sens.
  const check = join(tmp, "check.ts");
  writeFileSync(join(tmp, "protocol.d.ts"), protocolDts);
  writeFileSync(check, `import type * as O from "@sockpit/protocol";\nimport type * as C from "./protocol.js";\n` +
    `type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;\n` +
    NAMES.map((n) => `const _${n}: Same<O.${n}, C.${n}> = true;`).join("\n") + "\n");
  p = program([check]);
  const diags = ts.getPreEmitDiagnostics(p);
  if (diags.length) {
    throw new Error("types recopiés différents de l'original :\n" + ts.formatDiagnostics(diags, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => root, getNewLine: () => "\n" }));
  }
  console.log(`[flatten-types] ${NAMES.length} types recopiés dans dist/protocol.d.ts, identiques à @sockpit/protocol`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

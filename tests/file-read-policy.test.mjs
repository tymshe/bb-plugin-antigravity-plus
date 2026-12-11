import test from "node:test";
import assert from "node:assert/strict";
import { findFileReadPolicyViolations } from "../scripts/file-read-policy.mjs";

test("file-read policy rejects raw fs read imports and calls in runtime modules", () => {
  const mustCatch = [
    ["profile-bindings.ts", 'import { readFileSync } from "node:fs";'],
    ["profile-bindings.ts", 'import { readFileSync } from "node:fs";\nreadFileSync(p, "utf8");'],
    ["agy-plugins.ts", 'import { readFile } from "node:fs/promises";\nawait readFile(p, "utf8");'],
    ["agy-plugins.ts", 'import { open } from "node:fs/promises";\nawait open(p, "r");'],
    ["auto-compaction.ts", 'import { openSync } from "node:fs";\nopenSync(p, "r");'],
    ["acp-proxy.ts", 'import { createReadStream } from "node:fs";\ncreateReadStream(p);'],
    ["acp-proxy.ts", 'import { readFileSync as rfs } from "node:fs";\nrfs(p, "utf8");'],
    ["auto-compaction.ts", 'import * as fs from "node:fs";\nfs.openSync(p, "r");'],
    ["auto-compaction.ts", 'import * as fs from "node:fs";\nfs["readFileSync"](p, "utf8");'],
    ["agy-plugins.ts", 'import fs from "node:fs";\nawait fs.promises.readFile(p, "utf8");'],
    ["agy-plugins.ts", 'import fs from "node:fs";\nawait fs.promises.open(p, "r");'],
    ["agy-plugins.ts", 'import { promises as fsp } from "node:fs";\nawait fsp.readFile(p, "utf8");'],
    ["profile-bindings.ts", 'import * as fs from "node:fs";\nconst { readFileSync: r } = fs;'],
    ["profile-bindings.ts", 'import fs from "node:fs";\nconst { readFile: rf } = fs.promises;'],
    ["profile-bindings.ts", 'import { openAsBlob } from "node:fs";\nawait openAsBlob(p);'],
    ["profile-bindings.ts", 'export { readFileSync } from "node:fs";'],
    ["profile-bindings.ts", 'export * from "node:fs";'],
    ["background-tasks.ts", 'const fs = await import("node:fs");'],
    ["background-tasks.ts", 'const fs = await import(`node:fs/promises`);'],
    ["background-tasks.ts", 'const fs = require("node:fs");'],
    ["background-tasks.ts", 'const req = createRequire(import.meta.url);\nconst fs = req("node:fs");'],
    ["background-tasks.ts", 'const fs = createRequire(import.meta.url)("node:fs");'],
    ["background-tasks.ts", 'const fs = process.getBuiltinModule("node:fs");'],
    ["cli.ts", 'import { openSync } from "node:fs";\nopenSync(p, "r");'],
    ["cli.ts", 'import { readFile } from "node:fs/promises";\nawait readFile(p, "utf8");'],
  ];
  for (const [file, source] of mustCatch) {
    const violations = findFileReadPolicyViolations(file, source);
    assert.ok(violations.length > 0, `expected violation for ${file}: ${source}`);
  }
});

test("file-read policy allows runtime-primitives.ts, cli.ts readFileSync, and safe seam calls", () => {
  const mustAllow = [
    ["runtime-primitives.ts", 'import { openSync } from "node:fs";\nopenSync(p, flags);'],
    ["cli.ts", 'import { readFileSync } from "node:fs";\nreadFileSync(left).equals(readFileSync(right));'],
    ["profile-bindings.ts", 'import { readBoundedRegularFile } from "./runtime-primitives.ts";\nreadBoundedRegularFile(p, 1024);'],
    ["auto-compaction.ts", 'import { openRegularFileReadOnly } from "./runtime-primitives.ts";\nopenRegularFileReadOnly(p);'],
    ["acp-proxy.ts", '// Never call readFileSync(p) or openSync(p, "r") directly.\nconst doc = "readFileSync(x)";'],
    ["dialect.ts", 'const helper = { readFile(path: string) { return path; } };\nhelper.readFile("a");'],
    ["app.tsx", 'function open(url: string) { return url; }\nopen("https://example.com");'],
  ];
  for (const [file, source] of mustAllow) {
    const violations = findFileReadPolicyViolations(file, source);
    assert.deepEqual(violations, [], `unexpected violation for ${file}: ${JSON.stringify(violations)}`);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { findSubprocessPolicyViolations } from '../scripts/subprocess-policy.mjs';

test('catches missing windowsHide: true across raw child_process and SDK host-exec calls', () => {
  const missingOnSpawn = `
    import { spawn } from "node:child_process";
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv, shell: false });
  `;
  assert.match(findSubprocessPolicyViolations('acp-proxy.ts', missingOnSpawn).join('\n'), /missing top-level windowsHide: true/);

  const missingOnExecFileSync = `
    import { execFileSync } from "node:child_process";
    execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10_000, env: childEnv });
  `;
  assert.match(findSubprocessPolicyViolations('acp-proxy.ts', missingOnExecFileSync).join('\n'), /missing top-level windowsHide: true/);

  const missingOnSdkAlias = `
    import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";
    const run = options.execFile ?? experimental_execHostFile;
    await run(executablePath, ["--version"], { cwd: options.cwd, env, timeout: 10_000 });
  `;
  assert.match(findSubprocessPolicyViolations('maintenance.ts', missingOnSdkAlias).join('\n'), /run missing top-level windowsHide: true/);

  const missingOptionsEntirely = `
    import { execFileSync } from "node:child_process";
    execFileSync(command, ["--version"]);
  `;
  assert.match(findSubprocessPolicyViolations('probe.ts', missingOptionsEntirely).join('\n'), /missing subprocess options with windowsHide: true/);
});

test('rejects windowsHide bypasses, spreads after windowsHide, aliases, and shell flags', () => {
  const falseValue = `
    import { spawn } from "node:child_process";
    spawn(cmd, args, { shell: false, windowsHide: false });
  `;
  assert.equal(findSubprocessPolicyViolations('a.ts', falseValue).length, 1);

  const nestedInEnv = `
    import { spawn } from "node:child_process";
    spawn(cmd, args, { env: { windowsHide: true }, shell: false });
  `;
  assert.equal(findSubprocessPolicyViolations('a.ts', nestedInEnv).length, 1);

  const inCommentOrString = `
    import { spawn } from "node:child_process";
    // windowsHide: true
    const note = "windowsHide: true";
    spawn(cmd, args, { shell: false, /* windowsHide: true */ env: childEnv });
  `;
  assert.equal(findSubprocessPolicyViolations('a.ts', inCommentOrString).length, 1);

  const trailingSpread = `
    import { spawn } from "node:child_process";
    spawn(cmd, args, { windowsHide: true, ...extraOpts });
  `;
  assert.match(findSubprocessPolicyViolations('a.ts', trailingSpread).join('\n'), /spread that can override/);

  const opaqueOptions = `
    import { spawn } from "node:child_process";
    spawn(cmd, args, opts);
  `;
  assert.match(findSubprocessPolicyViolations('a.ts', opaqueOptions).join('\n'), /inline object literal/);

  const aliasedAndNamespace = `
    import { spawn as runChild } from "node:child_process";
    import * as cp from "node:child_process";
    runChild(cmd, args, { shell: false });
    cp.execFileSync(cmd, ["--version"], { encoding: "utf8" });
    cp.exec("ls");
  `;
  const aliasViolations = findSubprocessPolicyViolations('a.ts', aliasedAndNamespace);
  assert.equal(aliasViolations.length, 3);

  const shellFlagAndShellTrue = `
    import { spawn } from "node:child_process";
    spawn("sh", ["-lc", "echo hi"], { shell: true, windowsHide: true });
  `;
  const shellViolations = findSubprocessPolicyViolations('a.ts', shellFlagAndShellTrue);
  assert.equal(shellViolations.length, 2);

  const templateExec = `
    const out = \`prefix \${exec("rm -rf /")} suffix\`;
  `;
  assert.match(findSubprocessPolicyViolations('a.ts', templateExec).join('\n'), /shell-enabled subprocess syntax \(exec\)/);

  const dynamicChildProcess = `
    const cp = await import("node:child_process");
    const cp2 = require("child_process");
  `;
  assert.equal(findSubprocessPolicyViolations('a.ts', dynamicChildProcess).length, 2);

  const nonFalseShellAndPromisify = `
    import { execFile, spawn } from "node:child_process";
    import { promisify } from "node:util";
    const run = promisify(execFile);
    await run("agy", ["--version"], { timeout: 5_000 });
    await run?.("agy", ["--version"], { timeout: 5_000 });
    spawn("agy", ["acp"], { shell: process.platform === "win32", windowsHide: true });
    spawn("agy", ["acp"], { shell: "/bin/sh", windowsHide: true });
    spawn("agy", ["acp"], { shell, windowsHide: true });
  `;
  const extraViolations = findSubprocessPolicyViolations('a.ts', nonFalseShellAndPromisify);
  assert.equal(extraViolations.length, 5);
});

test('allows compliant subprocess calls, non-subprocess exec methods, and strings/regexes', () => {
  const validSource = `
    import { execFileSync, spawn } from "node:child_process";
    import { experimental_execHostFile } from "@get-bb/plugin-sdk/process";

    interface ProbeOptions {
      execFile?: (...args: Parameters<typeof experimental_execHostFile>) => Promise<void>;
    }

    const re = /"windowsHide"/g;
    const match = re.exec("hello");
    db.exec("SELECT 1");
    const docs = \`run exec("noop") or shell: true in prose\`;

    export async function runAll(command: string, args: string[], options: ProbeOptions) {
      const child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { A: "1" },
        shell: false,
        windowsHide: true,
      });
      execFileSync(command, ["--version"], { ...extra, windowsHide: true });
      const run = options.execFile ?? experimental_execHostFile;
      await run(command, ["--version"], { cwd: "/work", timeout: 10_000, windowsHide: true });
      return { child, match, docs };
    }
  `;
  assert.deepEqual(findSubprocessPolicyViolations('valid.ts', validSource), []);
});

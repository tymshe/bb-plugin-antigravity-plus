import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export function defaultPluginDataDir(): string {
  return process.env.BB_ANTIGRAVITY_TASK_STATE_DIR?.trim() ||
    join(homedir(), ".bb", "plugin-data", "bb-plugin-antigravity-plus");
}

const PROXY_STATE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeProxyStateId(value: unknown): value is string {
  return typeof value === "string" && PROXY_STATE_ID_PATTERN.test(value);
}

export function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  { dirMode = 0o700, fileMode = 0o600 }: { dirMode?: number; fileMode?: number } = {},
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", fileMode);
  try {
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    renameSync(temp, filePath);
  } finally {
    try { unlinkSync(temp); } catch { /* The rename may have moved the file. */ }
  }
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export interface RegularFileHandle {
  readonly fd: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export type OpenRegularFileResult =
  | { readonly ok: true; readonly handle: RegularFileHandle }
  | { readonly ok: false; readonly reason: "missing" | "not-regular-file" | "error" };

/**
 * Opens a regular file read-only without blocking on POSIX FIFOs or named pipes.
 * Closes the descriptor immediately and returns `not-regular-file` for directories, sockets,
 * pipes, or (when `noFollow` is true) symlinks.
 */
export function openRegularFileReadOnly(
  filePath: string,
  { noFollow = false }: { noFollow?: boolean } = {},
): OpenRegularFileResult {
  if (noFollow && typeof fsConstants.O_NOFOLLOW !== "number") {
    let linkStat;
    try {
      linkStat = lstatSync(filePath);
    } catch (error) {
      return { ok: false, reason: hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR") ? "missing" : "error" };
    }
    if (!linkStat.isFile()) return { ok: false, reason: "not-regular-file" };
  }

  let flags = fsConstants.O_RDONLY;
  if (process.platform !== "win32") {
    if (typeof fsConstants.O_NONBLOCK === "number") flags |= fsConstants.O_NONBLOCK;
    if (noFollow && typeof fsConstants.O_NOFOLLOW === "number") flags |= fsConstants.O_NOFOLLOW;
  }

  let fd: number | null = null;
  try {
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      fd = null;
      return { ok: false, reason: "not-regular-file" };
    }
    return {
      ok: true,
      handle: { fd, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs },
    };
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* Best-effort close. */ }
    }
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return { ok: false, reason: "missing" };
    if (hasCode(error, "ELOOP") || hasCode(error, "EISDIR") || hasCode(error, "ENXIO")) {
      return { ok: false, reason: "not-regular-file" };
    }
    return { ok: false, reason: "error" };
  }
}

export type BoundedFileReadResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: "missing" | "too-large" | "not-regular-file" | "error" };

/**
 * Reads a regular UTF-8 file up to `maxBytes` without blocking on FIFOs.
 * Rejects symlinks by default unless `followSymlinks: true` is passed explicitly.
 */
export function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  { followSymlinks = false }: { followSymlinks?: boolean } = {},
): BoundedFileReadResult {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative integer, received ${String(maxBytes)}`);
  }
  const opened = openRegularFileReadOnly(filePath, { noFollow: !followSymlinks });
  if (!opened.ok) return opened;
  const { fd, size } = opened.handle;
  try {
    if (size > maxBytes) return { ok: false, reason: "too-large" };
    const capacity = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(65_536, capacity));
    for (;;) {
      const remaining = capacity - total;
      if (remaining <= 0) break;
      const count = readSync(fd, scratch, 0, Math.min(scratch.length, remaining), null);
      if (count <= 0) break;
      total += count;
      if (total > maxBytes) return { ok: false, reason: "too-large" };
      chunks.push(Buffer.from(scratch.subarray(0, count)));
    }
    return { ok: true, content: Buffer.concat(chunks, total).toString("utf8") };
  } catch {
    return { ok: false, reason: "error" };
  } finally {
    try { closeSync(fd); } catch { /* Best-effort close. */ }
  }
}

export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  { staleMs = 5_000, waitMs = 150, dirMode = 0o700 }: { staleMs?: number; waitMs?: number; dirMode?: number } = {},
): T {
  mkdirSync(dirname(lockPath), { recursive: true, mode: dirMode });
  const deadline = performance.now() + waitMs;
  let fd: number;
  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("Plugin state is locked");
    try {
      const lock = lstatSync(lockPath);
      if (Date.now() - lock.mtimeMs > staleMs) {
        unlinkSync(lockPath);
        continue;
      }
    } catch (error) {
      if (hasCode(error, "ENOENT")) continue;
      throw error;
    }
    Atomics.wait(lockWait, 0, 0, Math.min(5, remaining));
  }
  try {
    return fn();
  } finally {
    try {
      const held = fstatSync(fd);
      const current = lstatSync(lockPath);
      if (held.dev === current.dev && held.ino === current.ino) unlinkSync(lockPath);
    } catch { /* The lock may have been reclaimed. */ }
    closeSync(fd);
  }
}

export function sanitizeSubprocessEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] =>
      entry[0] !== "ELECTRON_RUN_AS_NODE" && typeof entry[1] === "string"),
  );
}

/**
 * Splits a readable stream strictly on `\n` (stripping optional trailing `\r`) so JSON-RPC
 * lines containing Unicode U+2028 or U+2029 separators stay intact.
 */
export function readNewlineLines(
  input: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): () => void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const emit = (raw: string) => {
    onLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  };
  const drainComplete = () => {
    let end = pending.indexOf("\n");
    while (end !== -1) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      emit(line);
      end = pending.indexOf("\n");
    }
  };
  const onData = (chunk: Buffer | string) => {
    pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainComplete();
  };
  const onEnd = () => {
    pending += decoder.end();
    drainComplete();
    if (pending.length > 0) {
      const tail = pending;
      pending = "";
      emit(tail);
    }
  };
  input.on("data", onData);
  input.on("end", onEnd);
  return () => {
    input.off("data", onData);
    input.off("end", onEnd);
  };
}

export class BoundedMap<K, V> extends Map<K, V> {
  private readonly maxSize: number;

  constructor(maxSize: number) {
    super();
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new RangeError("BoundedMap maxSize must be a positive safe integer");
    }
    this.maxSize = maxSize;
  }

  touch(key: K): boolean {
    if (!super.has(key)) return false;
    const value = super.get(key) as V;
    super.delete(key);
    super.set(key, value);
    return true;
  }

  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    if (this.size > this.maxSize) {
      const oldest = this.keys().next();
      if (!oldest.done) super.delete(oldest.value);
    }
    return this;
  }
}

export class BoundedSet<T> extends Set<T> {
  private readonly maxSize: number;

  constructor(maxSize: number) {
    super();
    if (!Number.isSafeInteger(maxSize) || maxSize < 1) {
      throw new RangeError("BoundedSet maxSize must be a positive safe integer");
    }
    this.maxSize = maxSize;
  }

  override add(value: T): this {
    super.delete(value);
    super.add(value);
    if (this.size > this.maxSize) {
      const oldest = this.values().next();
      if (!oldest.done) super.delete(oldest.value);
    }
    return this;
  }
}

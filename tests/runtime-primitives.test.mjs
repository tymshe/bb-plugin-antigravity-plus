import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { atomicWriteFile, BoundedMap, BoundedSet, openRegularFileReadOnly, readBoundedRegularFile, readNewlineLines, sanitizeSubprocessEnv, withFileLock } from '../runtime-primitives.ts';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('atomic writes replace a symlink with an owned private file and preserve its target', { skip: process.platform === 'win32' }, t => {
  const dir = tempDir(t);
  const destination = join(dir, 'state.json');
  const target = join(dir, 'untouched');
  writeFileSync(target, 'original');
  symlinkSync(target, destination);
  atomicWriteFile(destination, new Uint8Array([65]));
  const stat = lstatSync(destination);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(readFileSync(destination, 'utf8'), 'A');
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.deepEqual(readdirSync(dir).sort(), ['state.json', 'untouched']);
});

test('lock eviction uses the symlink age independently of its target and releases on error', { skip: process.platform === 'win32' }, t => {
  const dir = tempDir(t);
  const lock = join(dir, 'state.lock');
  const target = join(dir, 'untouched');
  writeFileSync(target, 'original');
  symlinkSync(target, lock);
  const old = new Date(Date.now() - 60_000);
  lutimesSync(lock, old, old);
  const marker = new Error('callback failed');
  assert.throws(() => withFileLock(lock, () => {
    const held = lstatSync(lock);
    assert.ok(held.isFile());
    assert.equal(held.mode & 0o777, 0o600);
    throw marker;
  }), marker);
  assert.equal(existsSync(lock), false);
  assert.equal(readFileSync(target, 'utf8'), 'original');

  writeFileSync(lock, 'held');
  utimesSync(lock, old, old);
  assert.equal(withFileLock(lock, () => 42), 42);
  assert.equal(existsSync(lock), false);

  // Release must not unlink a lockfile that another owner replaced mid-callback.
  withFileLock(lock, () => {
    unlinkSync(lock);
    writeFileSync(lock, 'next-owner');
  });
  assert.equal(readFileSync(lock, 'utf8'), 'next-owner');
});

test('bounded collections keep reads non-mutating, promote on touch/write, and reject invalid sizes', () => {
  const map = new BoundedMap(2).set(undefined, 'old').set('one', 'one');
  assert.equal(map.get(undefined), 'old');
  // get() does not promote recency, so setting 'two' evicts the oldest key (undefined).
  map.set('two', 'two');
  assert.deepEqual([...map.keys()], ['one', 'two']);
  assert.equal(map.touch('one'), true);
  assert.equal(map.touch('missing'), false);
  map.set('three', 'three');
  assert.deepEqual([...map], [['one', 'one'], ['three', 'three']]);
  map.set('one', 'updated').set('four', 'four');
  assert.deepEqual([...map], [['one', 'updated'], ['four', 'four']]);

  const set = new BoundedSet(2).add('one').add('two');
  // Calling has() while iterating must terminate and not mutate insertion order.
  const visited = [];
  for (const item of set) {
    assert.equal(set.has(item), true);
    visited.push(item);
    assert.ok(visited.length <= 2, 'for..of with has() must not loop');
  }
  assert.deepEqual(visited, ['one', 'two']);
  set.add('three');
  assert.deepEqual([...set], ['two', 'three']);
  set.add('two').add('four');
  assert.deepEqual([...set], ['two', 'four']);

  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new BoundedMap(invalid), RangeError);
    assert.throws(() => new BoundedSet(invalid), RangeError);
  }
});

test('subprocess environment drops the Electron flag and nonstrings from a copy', () => {
  const env = { ELECTRON_RUN_AS_NODE: '1', PATH: '/bin', EMPTY: '', MISSING: undefined, NUMBER: 1 };
  assert.deepEqual(sanitizeSubprocessEnv(env), { PATH: '/bin', EMPTY: '' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('readNewlineLines splits strictly on LF/CRLF, preserves U+2028/U+2029 across split UTF-8 chunks, flushes tail, and detaches on dispose', async () => {
  const stream = new PassThrough();
  const seen = [];
  const dispose = readNewlineLines(stream, line => seen.push(line));
  const ended = once(stream, 'end');
  const sepBytes = Buffer.from('a\u2028b\u2029c\r\n', 'utf8');
  stream.write(sepBytes.subarray(0, 3));
  stream.write(sepBytes.subarray(3, 7));
  stream.write(sepBytes.subarray(7));
  stream.write(Buffer.from('second\r'));
  stream.write(Buffer.from('\ntail-without-newline'));
  stream.end();
  await ended;
  assert.deepEqual(seen, ['a\u2028b\u2029c', 'second', 'tail-without-newline']);
  dispose();

  const detached = new PassThrough();
  const afterDispose = [];
  const stop = readNewlineLines(detached, line => afterDispose.push(line));
  const detachedEnded = once(detached, 'end');
  detached.write('before\n');
  stop();
  detached.write('after\n');
  detached.end();
  await detachedEnded;
  assert.deepEqual(afterDispose, ['before']);

  const truncated = new PassThrough();
  const truncatedLines = [];
  readNewlineLines(truncated, line => truncatedLines.push(line));
  const truncatedEnded = once(truncated, 'end');
  truncated.write(Buffer.from([0xe2, 0x80]));
  truncated.end();
  await truncatedEnded;
  assert.deepEqual(truncatedLines, ['\ufffd']);
});

test('readBoundedRegularFile bounds size and rejects symlinks, directories, and FIFOs without hanging', t => {
  const dir = tempDir(t);
  const file = join(dir, 'ok.txt');
  writeFileSync(file, 'hello');
  assert.deepEqual(readBoundedRegularFile(file, 5), { ok: true, content: 'hello' });
  assert.deepEqual(readBoundedRegularFile(file, 4), { ok: false, reason: 'too-large' });
  assert.deepEqual(readBoundedRegularFile(join(dir, 'absent.txt'), 10), { ok: false, reason: 'missing' });
  const sub = join(dir, 'subdir');
  mkdirSync(sub);
  assert.deepEqual(readBoundedRegularFile(sub, 10), { ok: false, reason: 'not-regular-file' });
  assert.throws(() => readBoundedRegularFile(file, -1), RangeError);

  if (process.platform !== 'win32') {
    const link = join(dir, 'link.txt');
    symlinkSync(file, link);
    assert.deepEqual(readBoundedRegularFile(link, 10), { ok: false, reason: 'not-regular-file' });
    assert.deepEqual(readBoundedRegularFile(link, 10, { followSymlinks: true }), { ok: true, content: 'hello' });

    const openedNoFollow = openRegularFileReadOnly(link, { noFollow: true });
    assert.deepEqual(openedNoFollow, { ok: false, reason: 'not-regular-file' });
    const openedFollow = openRegularFileReadOnly(link, { noFollow: false });
    assert.equal(openedFollow.ok, true);
    if (openedFollow.ok) {
      assert.equal(openedFollow.handle.size, 5);
      closeSync(openedFollow.handle.fd);
    }

    const fifo = join(dir, 'state.fifo');
    execFileSync('mkfifo', [fifo]);
    assert.deepEqual(openRegularFileReadOnly(fifo), { ok: false, reason: 'not-regular-file' });
    assert.deepEqual(readBoundedRegularFile(fifo, 1024), { ok: false, reason: 'not-regular-file' });
  }
});

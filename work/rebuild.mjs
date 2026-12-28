#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  createHash,
} from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const delivery = join(root, 'delivery');
const scratch = join(root, 'test', 'scratch');
const files = [
  'delivery/freeze.json',
  'delivery/tessera-job-6.1.bundle',
  'delivery/tessera-job-6.1.patch',
  'work/rebuild.mjs',
];
const baseCommit = '041155b02966ef9fd45548c729a893211d680340';
const baseTree = '35bcdf9966b84b0db7e899870f8592387299f377';
const branch = 'refs/heads/tessera-job-6.1-frozen';
const bundleName = 'tessera-job-6.1.bundle';
const patchName = 'tessera-job-6.1.patch';

function git(args, cwd = root, options = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkFiles() {
  const freezePath = join(delivery, 'freeze.json');
  const sumPath = join(delivery, 'SHA256SUMS');
  const freeze = JSON.parse(readFileSync(freezePath, 'utf8'));
  assert(freeze.parent === baseCommit, 'freeze parent is not the pinned base');
  assert(freeze.baseTree === baseTree, 'freeze base tree is not pinned');
  assert(/^[0-9a-f]{40}$/.test(freeze.commit), 'invalid frozen commit');
  assert(/^[0-9a-f]{40}$/.test(freeze.tree), 'invalid frozen tree');
  assert(freeze.ref === branch, 'unexpected frozen ref');
  assert(freeze.commit !== baseCommit, 'frozen commit must contain product changes');

  const sums = new Map();
  for (const line of readFileSync(sumPath, 'utf8').trim().split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    assert(match, `malformed SHA256SUMS row: ${line}`);
    assert(!sums.has(match[2]), `duplicate checksum entry: ${match[2]}`);
    sums.set(match[2], match[1]);
  }
  const required = ['delivery/freeze.json', 'delivery/tessera-job-6.1.bundle',
    'delivery/tessera-job-6.1.patch', 'work/rebuild.mjs'];
  assert(sums.size === required.length, 'SHA256SUMS has unexpected entries');
  for (const name of required) {
    assert(sums.has(name), `SHA256SUMS missing ${name}`);
    assert(sums.get(name) === sha256(join(root, name)), `SHA-256 mismatch: ${name}`);
  }

  const heads = git(['bundle', 'list-heads', join(delivery, bundleName)], root)
    .split(/\r?\n/).map(line => line.split(/\s+/));
  assert(heads.some(([commit, ref]) => commit === freeze.commit && ref === branch),
    'bundle does not advertise the frozen commit at the named ref');
  console.log(`files verified: ${freeze.commit} ${freeze.tree}`);
  return freeze;
}

function initBaseCheckout(path) {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  git(['init', '--quiet', '--initial-branch=main', path]);
  git(['fetch', '--quiet', '--depth=1', 'https://github.com/khaed1/Tessera.git', baseCommit], path);
  git(['checkout', '--quiet', '--detach', baseCommit], path);
  assert(git(['rev-parse', 'HEAD^{tree}'], path) === baseTree,
    'fetched base tree does not match pin');
}

function reconstruct(freeze) {
  mkdirSync(scratch, { recursive: true });
  const frozen = join(scratch, 'frozen');
  initBaseCheckout(frozen);
  git(['fetch', '--quiet', join(delivery, bundleName), `${branch}:${branch}`], frozen);
  git(['checkout', '--quiet', '--detach', freeze.commit], frozen);
  assert(git(['rev-parse', 'HEAD^'], frozen) === baseCommit, 'bundle commit parent mismatch');
  const bundleTree = git(['rev-parse', 'HEAD^{tree}'], frozen);
  assert(bundleTree === freeze.tree, 'bundle checkout tree mismatch');

  const patchTreeDir = join(scratch, 'patch-base');
  initBaseCheckout(patchTreeDir);
  execFileSync('git', ['apply', '--binary', '--index', join(delivery, patchName)], {
    cwd: patchTreeDir,
    stdio: 'inherit',
  });
  const patchTree = git(['write-tree'], patchTreeDir);
  assert(patchTree === freeze.tree, 'patch index tree mismatch');
  console.log(`reconstruction verified: bundle=${bundleTree} patch=${patchTree}`);
}

try {
  const freeze = checkFiles();
  if (process.argv.slice(2).includes('--check-files')) process.exit(0);
  assert(process.argv.length === 2, 'usage: node work/rebuild.mjs [--check-files]');
  reconstruct(freeze);
} catch (error) {
  console.error(error?.stderr?.toString() || error.message || String(error));
  process.exitCode = 1;
}

// Run from the sparse trunk root. Requires Node, curl, tar and Git.
// Move any previous test/scratch/product aside before recomposing.
import { execFileSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, renameSync, rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const base = {
  repo: 'khaed1/Tessera',
  commit: '041155b02966ef9fd45548c729a893211d680340',
  tree: '35bcdf9966b84b0db7e899870f8592387299f377',
  count: 490,
};
const prior = {
  repo: 'identity-md-launches/goal-3943-tessera-job-6',
  commit: '3a046f3e94b17fdabca11180d2457cbc52837a8b',
  tree: 'fb569a97f82672c5e62fde54b9aedd2c3f29db1c',
  count: 30,
};
const initial = { tree: '8a55a16a0813266f0831651023d6a5e122908c4a', count: 505 };
const roots = ['src', 'schemas', 'test'];
const scratch = resolve('test/scratch');
const product = join(scratch, 'product');
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function directory(path) {
  if (!stat(path)) mkdirSync(path);
  if (!stat(path).isDirectory()) throw new Error(`Expected real directory: ${path}`);
}

function requireFresh() {
  if (stat(product)) throw new Error('Move existing test/scratch/product aside before composing');
}

// No shared index, no checkout metadata in the output. Force inclusion of
// ignored files (including the base's offline npm tarballs).
function snapshot(dir, label, expected) {
  const db = join(tmp, label + '.git');
  execFileSync('git', ['init', '--bare', '--quiet', '--object-format=sha1', db]);
  const git = (...args) => execFileSync('git', [
    '--git-dir', db, '--work-tree', dir, '-c', 'core.autocrlf=false',
    '-c', 'core.filemode=true', ...args,
  ], { cwd: dir, encoding: 'utf8' });
  git('add', '-f', '--', '.');
  const tree = git('write-tree').trim();
  const count = git('ls-files', '-z').split('\0').length - 1;
  console.log(`${label}: ${tree} (${count} files)`);
  if (expected && (tree !== expected.tree || count !== expected.count)) {
    throw new Error(`${label} does not match pinned tree and count`);
  }
}

function unpack(pin, label) {
  const dir = join(tmp, label);
  mkdirSync(dir);
  const archive = join(tmp, label + '.tgz');
  execFileSync('curl', ['-q', '-fsSL', '--proto', '=https', '--retry', '2',
    '-o', archive, `https://codeload.github.com/${pin.repo}/tar.gz/${pin.commit}`]);
  const input = gunzipSync(readFileSync(archive));
  const commit = execFileSync('git', ['get-tar-commit-id'], {
    input: input.subarray(0, 1024), encoding: 'utf8',
  }).trim();
  if (commit !== pin.commit) throw new Error(`Wrong commit for ${pin.repo}`);
  console.log(pin.repo, commit);
  execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dir]);
  snapshot(dir, label, pin);
  return dir;
}

function overlay(from, to, paths) {
  let count = 0;
  function visit(rel) {
    const source = join(from, rel);
    if (source === scratch) return;
    const target = join(to, rel);
    const info = lstatSync(source);
    if (info.isDirectory()) {
      directory(target);
      for (const name of readdirSync(source)) {
        if (name === '.git') throw new Error(`Nested repository in ${rel}`);
        visit(join(rel, name));
      }
      return;
    }
    if (!info.isFile() || (stat(target) && !stat(target).isFile())) {
      throw new Error(`Expected regular file: ${rel}`);
    }
    copyFileSync(source, target);
    chmodSync(target, info.mode & 0o777);
    count++;
  }
  for (const path of paths) if (stat(join(from, path))) visit(path);
  return count;
}

directory('test');
directory(scratch);
requireFresh();
const tmp = mkdtempSync(join(scratch, 'compose-'));
try {
  const dir = unpack(base, 'base');
  const job6 = unpack(prior, 'job6');
  if (overlay(job6, dir, roots) !== 24) throw new Error('Expected 24 Job 6 files');
  snapshot(dir, 'initial', initial);
  const count = overlay(process.cwd(), dir, [...roots, 'scripts']);
  console.log(`Applied ${count} trunk files`);
  snapshot(dir, 'result');
  requireFresh();
  renameSync(dir, product);
  console.log('Assembled test/scratch/product');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

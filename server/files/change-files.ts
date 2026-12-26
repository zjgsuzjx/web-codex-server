import ignore from 'ignore';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProtocolRecord } from '../../shared/contracts/protocol.ts';
import { openSafe, relativePath, safePath } from './files.ts';

const execute = promisify(execFile);
// These defaults apply to untracked files; versioned project files take precedence.
const generatedDirectories = new Set([
  '.work',
  '.deploy',
  '.deploy-state',
  '.deploy-releases',
  '.cache',
  '.pytest_cache',
  '__pycache__',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'dist',
  'build',
  'coverage',
  'test-results',
  'bin',
  'obj',
  'tmp',
  'temp',
  'Library',
  'Temp',
  'Logs',
]);
const generatedExtension = /\.(?:dll|exe|pdb|obj|o|class|pyc|pyo|tmp|temp|bak|swp|swo|log)$/i;
const hardExcluded = new Set(['.git', 'node_modules', '.venv']);

export function generatedChangePath(value: string) {
  return (
    value.split('/').some((part: any) => generatedDirectories.has(part)) ||
    generatedExtension.test(value) ||
    /(?:^|\/)\.~|~$/.test(value)
  );
}

async function ignoreRules(root: any, directory: any) {
  let opened;
  try {
    opened = await openSafe(root, directory ? `${directory}/.gitignore` : '.gitignore');
    if (opened.stat.size > 256 * 1024) return null;
    const bytes = Buffer.alloc(opened.stat.size + 1);
    const { bytesRead } = await opened.handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > opened.stat.size) return null;
    return ignore().add(bytes.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return null;
  } finally {
    await opened?.handle.close();
  }
}

async function gitFiles(root: string, directory: string) {
  // Git is used only for file names. File contents always go through openSafe.
  // Disable fsmonitor hooks and inherited Git configuration/environment overrides.
  try {
    const gitPath = directory ? `${directory}/.git` : '.git';
    const gitDir = await safePath(root, gitPath),
      stat = await fs.lstat(gitDir);
    if (!stat.isDirectory() && !stat.isFile()) return null;
    const repo = path.join(root, directory),
      env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
      );
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    });
    const args = [
      '--no-optional-locks',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      `safe.directory=${repo}`,
      `--git-dir=${gitDir}`,
      `--work-tree=${repo}`,
      'ls-files',
      '-z',
    ];
    const results = await Promise.all([
      execute('git', [...args, '--cached', '--'], {
        cwd: repo,
        env,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }),
      execute('git', [...args, '--others', '--exclude-standard', '--'], {
        cwd: repo,
        env,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }),
    ]);
    const parse = (output: string) =>
      new Set(
        output.split('\0').filter((value) => {
          try {
            relativePath(value, false);
            return true;
          } catch {
            return false;
          }
        }),
      );
    const tracked = parse(results[0].stdout),
      untracked = parse(results[1].stdout.replace(/\/\0/g, '\0'));
    return {
      directory,
      tracked,
      files: new Set(
        [...tracked, ...untracked].filter(
          (file) => tracked.has(file) || !generatedChangePath(file),
        ),
      ),
    };
  } catch {
    return null;
  } // Uploaded folders still use .gitignore below.
}

function parents(files: Set<string>) {
  const dirs = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    parts.pop();
    while (parts.length) {
      dirs.add(parts.join('/'));
      parts.pop();
    }
  }
  return dirs;
}

export async function changeFileFilter(root: string, baseline: ProtocolRecord | undefined) {
  const policies = new Map(),
    preserved = new Set<string>(baseline?.files.keys() || []),
    preservedDirs = parents(preserved);
  async function enter(
    directory: string,
    parent?: ProtocolRecord,
    items?: import('node:fs').Dirent[],
  ) {
    const has = (name: string) => !items || items.some((item) => item.name === name);
    const repo: ProtocolRecord | null = has('.git') ? await gitFiles(root, directory) : null;
    if (repo) repo.dirs = parents(repo.files);
    const policy = { repo: repo || parent?.repo, rules: [...(parent?.rules || [])] };
    const rules = has('.gitignore') ? await ignoreRules(root, directory) : null;
    if (rules) policy.rules.push({ directory, rules });
    policies.set(directory, policy);
    return policy;
  }
  async function enterDirectory(name: string, items: import('node:fs').Dirent[]) {
    if (!policies.has(name))
      await enter(name, policies.get(name.split('/').slice(0, -1).join('/')), items);
  }
  async function filter(name: string, isDirectory: boolean) {
    const parts = name.split('/');
    if (parts.some((part: any) => hardExcluded.has(part))) return false;
    const parent = parts.slice(0, -1).join('/'),
      policy = policies.get(parent);
    const kept = isDirectory ? preservedDirs.has(name) : preserved.has(name);
    const rel = policy.repo?.directory ? name.slice(policy.repo.directory.length + 1) : name;
    const versioned =
      policy.repo &&
      (isDirectory
        ? policy.repo.dirs.has(rel) || policy.repo.tracked.has(rel)
        : policy.repo.tracked.has(rel));
    if (!kept && !versioned && generatedChangePath(name)) return false;
    if (
      !kept &&
      policy.repo &&
      isDirectory &&
      !policy.repo.dirs.has(rel) &&
      !policy.repo.files.has(rel)
    )
      return false;
    if (kept) return true;
    if (policy.repo) {
      if (!isDirectory) return policy.repo.files.has(rel);
      if (policy.repo.dirs.has(rel)) return true;
      return (await enter(name, policy)).repo?.directory === name;
    }
    let ignored = false;
    for (const { directory, rules } of policy.rules) {
      const result = rules.test(
        (directory ? name.slice(directory.length + 1) : name) + (isDirectory ? '/' : ''),
      );
      if (result.ignored || result.unignored) ignored = result.ignored;
    }
    // Nested repositories can override an uploaded folder's ignore rules.
    return !ignored || (isDirectory && (await enter(name, policy)).repo?.directory === name);
  }
  return { filter, enterDirectory };
}

import type { FileEntry } from '../../../../shared/contracts/domain.ts';
import { parentPath } from './file-selection.ts';

export interface CodeSyncConfig {
  paths: string[];
  source: string;
  output: string;
  archive: string;
  sevenZip: string;
}

export function defaultCodeSyncConfig(): CodeSyncConfig {
  return { paths: [], source: '', output: '', archive: 'code-sync.7z', sevenZip: '' };
}

function validWindowsName(name: string) {
  return (
    !!name &&
    !/[<>:"/\\|?*\x00-\x1f]|[ .]$/.test(name) &&
    !/^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name)
  );
}

function validWindowsPath(path: string) {
  const normalized = path.replaceAll('/', '\\');
  const drive = /^[a-z]:\\/i.exec(normalized);
  if (drive) {
    const rest = normalized.slice(drive[0].length).replace(/\\$/, '');
    return !rest || rest.split('\\').every(validWindowsName);
  }
  if (!normalized.startsWith('\\\\')) return false;
  const parts = normalized.slice(2).replace(/\\$/, '').split('\\');
  return parts.length >= 2 && parts.every(validWindowsName);
}

function validRelativePath(path: string) {
  return path.split('/').every(validWindowsName);
}

function rootFolder(path: string) {
  return path.split('/', 1)[0];
}

function hasSingleRoot(paths: string[], roots: ReadonlySet<string>) {
  const root = paths.length && rootFolder(paths[0]);
  return !!root && roots.has(root) && paths.every((path) => rootFolder(path) === root);
}

export function readCodeSyncConfig(key: string, roots: ReadonlySet<string>): CodeSyncConfig {
  const defaults = defaultCodeSyncConfig();
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (
      saved &&
      Array.isArray(saved.paths) &&
      saved.paths.every((path: unknown) => typeof path === 'string' && validRelativePath(path)) &&
      typeof saved.source === 'string' &&
      typeof saved.output === 'string' &&
      typeof saved.archive === 'string' &&
      typeof saved.sevenZip === 'string'
    )
      return { ...saved, paths: hasSingleRoot(saved.paths, roots) ? saved.paths : [] };
  } catch {
    // The dialog can still open when storage is unavailable or corrupt.
  }
  return defaults;
}

export function selectedAncestor(paths: ReadonlySet<string>, path: string) {
  for (let current = path; current; current = parentPath(current)) {
    if (paths.has(current)) return current;
  }
  return '';
}

export function toggleCodeSyncPath(
  paths: string[],
  path: string,
  children: ReadonlyMap<string, readonly FileEntry[]>,
) {
  const root = rootFolder(path);
  const next = new Set(paths.filter((previous) => rootFolder(previous) === root));
  const selected = selectedAncestor(next, path);
  if (selected) {
    next.delete(selected);
    // Keep siblings selected when clearing a descendant of a selected folder.
    for (let current = path; current !== selected; current = parentPath(current)) {
      for (const sibling of children.get(parentPath(current)) ?? []) {
        if (sibling.path !== current) next.add(sibling.path);
      }
    }
  } else {
    for (const existing of next) {
      if (existing.startsWith(`${path}/`)) next.delete(existing);
    }
    next.add(path);
  }
  return [...next];
}

export function normalizeCodeSyncConfig(
  config: CodeSyncConfig,
  roots: ReadonlySet<string>,
): CodeSyncConfig {
  const source = config.source.trim();
  const output = config.output.trim();
  const name = config.archive.trim();
  const sevenZip = config.sevenZip.trim();
  const invalid = config.paths.find((path) => !validRelativePath(path));
  if (invalid !== undefined) throw new Error(`此项目路径无法在 Windows 上使用：${invalid}`);
  if (!hasSingleRoot(config.paths, roots)) throw new Error('请选择一个一级文件夹作为打包范围。');
  if (!validWindowsPath(source))
    throw new Error('请输入所选一级文件夹在 Windows 上的上一级目录的完整路径。');
  if (output && !validWindowsPath(output)) throw new Error('请输入输出目录的完整路径。');
  if (!validWindowsName(name)) throw new Error('请输入有效的压缩包文件名。');
  if (sevenZip && (!validWindowsPath(sevenZip) || !sevenZip.toLowerCase().endsWith('.exe')))
    throw new Error('请输入 7-Zip 命令行程序的完整 .exe 路径。');

  return {
    paths: config.paths,
    source,
    output,
    archive: /\.7z$/i.test(name) ? name : `${name}.7z`,
    sevenZip,
  };
}

// The batch launcher stays ASCII. Paths are decoded as data in PowerShell, so
// Unicode and CMD metacharacters never become part of a shell command.
export function createCodeSyncScript(config: CodeSyncConfig) {
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  let encoded = '';
  for (let offset = 0; offset < bytes.length; offset += 8190) {
    encoded += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 8190)));
  }
  const payload = encoded.match(/.{1,120}/g)!.join('\n');
  return String.raw`@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "CODE_SYNC_SCRIPT=%~f0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$ErrorActionPreference = 'Stop'; $lines = [IO.File]::ReadAllLines($env:CODE_SYNC_SCRIPT); $start = [Array]::IndexOf($lines, '# CODE SYNC POWERSHELL') + 1; & ([ScriptBlock]::Create($lines[$start..($lines.Length - 1)] -join [Environment]::NewLine))"
exit /b %errorlevel%
# CODE SYNC POWERSHELL
$ErrorActionPreference = 'Stop'
$payload = @'
${payload}
'@

function Get-FullPath($path) {
  [IO.Path]::GetFullPath($path.Replace('/', '\'))
}

$stage = $null
$exitCode = 0
try {
  $config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
  $source = Get-FullPath $config.source
  if (![IO.Directory]::Exists($source)) { throw "Source directory not found: $source" }
  $output = if ($config.output) { Get-FullPath $config.output } else { [IO.Path]::GetDirectoryName($env:CODE_SYNC_SCRIPT) }
  $output = $output.TrimEnd('\') + '\'

  $inputs = foreach ($relative in $config.paths) {
    $parts = $relative.Split('/')
    $path = $source
    foreach ($part in $parts) {
      $path = [IO.Path]::Combine($path, $part)
      if (![IO.File]::Exists($path) -and ![IO.Directory]::Exists($path)) {
        throw "Selected path not found: $path"
      }
      if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) {
        throw "Selected path crosses a symbolic link or junction: $path"
      }
    }
    if ([IO.Directory]::Exists($path) -and $output.StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw "Choose an output directory outside the selected folder: $path"
    }
    # Quotes preserve leading spaces in list entries. A leading .\ would strip parent folders.
    '"' + ($parts -join '\') + '"'
  }

  $sevenZip = $null
  if ($config.sevenZip) {
    $sevenZip = Get-FullPath $config.sevenZip
    if (![IO.File]::Exists($sevenZip)) { throw "7-Zip executable not found: $sevenZip" }
  } else {
    $sevenZip = Get-Command -Name 7z.exe,7za.exe -CommandType Application -ErrorAction SilentlyContinue |
      Select-Object -First 1 -ExpandProperty Source
    if (!$sevenZip) {
      $sevenZip = ($env:ProgramW6432, $env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)') | Where-Object { $_ } |
        ForEach-Object { [IO.Path]::Combine($_, '7-Zip\7z.exe') } |
        Where-Object { [IO.File]::Exists($_) } | Select-Object -First 1)
    }
    if (!$sevenZip) { throw '7-Zip not found. Install 7-Zip or set its executable path when generating the script.' }
  }

  $stage = [IO.Path]::Combine($output, '.code-sync-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($stage)
  $list = [IO.Path]::Combine($stage, 'inputs.txt')
  $archive = [IO.Path]::Combine($stage, 'archive.7z')
  [IO.File]::WriteAllLines($list, [string[]]@($inputs), [Text.UTF8Encoding]::new($false))

  Push-Location -LiteralPath $source
  try {
    & $sevenZip a -t7z -mx=9 -scsUTF-8 -spd -snl -sse $archive "-i@$list"
    if ($LASTEXITCODE -ne 0) { throw "7-Zip failed with exit code $LASTEXITCODE." }
  } finally {
    Pop-Location
  }

  $name = [IO.Path]::GetFileNameWithoutExtension($config.archive)
  $extension = [IO.Path]::GetExtension($config.archive)
  for ($index = 0; ; $index++) {
    $fileName = if ($index -eq 0) { $config.archive } else { $name + ' (' + $index + ')' + $extension }
    $destination = [IO.Path]::Combine($output, $fileName)
    try {
      [IO.File]::Move($archive, $destination)
      break
    } catch [IO.IOException] {
      if (![IO.File]::Exists($destination) -and ![IO.Directory]::Exists($destination)) { throw }
    }
  }
  Write-Host "Archive created: $destination"
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  $exitCode = 1
} finally {
  if ($stage -and [IO.Directory]::Exists($stage)) {
    [IO.File]::Delete([IO.Path]::Combine($stage, 'inputs.txt'))
    [IO.File]::Delete([IO.Path]::Combine($stage, 'archive.7z'))
    [IO.Directory]::Delete($stage)
  }
}
exit $exitCode
`.replaceAll('\n', '\r\n');
}

import { ChevronDown, ChevronRight, Download, File, Folder, LoaderCircle } from 'lucide-react';
import type { ComponentType, CSSProperties, FormEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ApiClient } from '../../../../shared/contracts/api.ts';
import type { FileEntry } from '../../../../shared/contracts/domain.ts';
import type { ModalProps } from '../../../components/ui/Modal.tsx';
import {
  createCodeSyncScript,
  defaultCodeSyncConfig,
  normalizeCodeSyncConfig,
  readCodeSyncConfig,
  selectedAncestor,
  toggleCodeSyncPath,
} from '../lib/code-sync.ts';
import { compareFileEntries } from '../lib/file-navigation.ts';
import { parentPath } from '../lib/file-selection.ts';

interface CodeSyncDialogProps {
  projectId: string;
  userId: string;
  files: FileEntry[];
  api: ApiClient;
  Dialog: ComponentType<ModalProps>;
  onClose: () => void;
  onDownload: () => void;
}

export default function CodeSyncDialog({
  projectId,
  userId,
  files,
  api,
  Dialog,
  onClose,
  onDownload,
}: CodeSyncDialogProps) {
  const key = `workspace:code-sync:${userId}:${projectId}`;
  const roots = useMemo(
    () =>
      new Set(
        files
          .filter(({ path, type }) => type === 'directory' && !parentPath(path))
          .map(({ path }) => path),
      ),
    [files],
  );
  const [config, setConfig] = useState(() => readCodeSyncConfig(key, roots));
  const [expanded, setExpanded] = useState(new Set<string>());
  const [loaded, setLoaded] = useState(new Map<string, FileEntry[]>());
  const [loading, setLoading] = useState(new Set<string>());
  const [treeError, setTreeError] = useState('');
  const [error, setError] = useState('');
  const requests = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const pending = requests.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
    };
  }, []);

  const children = useMemo(() => {
    const byPath = new Map(files.map((entry) => [entry.path, entry]));
    for (const entries of loaded.values()) {
      for (const entry of entries) byPath.set(entry.path, entry);
    }
    const result = new Map<string, FileEntry[]>();
    for (const entry of byPath.values()) {
      const parent = parentPath(entry.path);
      if (!parent && !roots.has(entry.path)) continue;
      const siblings = result.get(parent);
      if (siblings) siblings.push(entry);
      else result.set(parent, [entry]);
    }
    for (const entries of result.values()) entries.sort(compareFileEntries('name-asc'));
    return result;
  }, [files, loaded, roots]);

  const selected = useMemo(() => new Set(config.paths), [config.paths]);
  const partial = useMemo(() => {
    const parents = new Set<string>();
    for (const path of selected) {
      for (
        let parent = parentPath(path);
        parent && !parents.has(parent);
        parent = parentPath(parent)
      ) {
        parents.add(parent);
      }
    }
    return parents;
  }, [selected]);

  async function toggleFolder(entry: FileEntry) {
    const { path } = entry;
    if (requests.current.has(path)) return;
    if (entry.lazy && !loaded.has(path)) {
      const controller = new AbortController();
      requests.current.set(path, controller);
      setLoading((previous) => new Set(previous).add(path));
      setTreeError('');
      try {
        const rows = await api<FileEntry[]>(
          `/projects/${projectId}/files?depth=1&path=${encodeURIComponent(path)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setLoaded((previous) => new Map(previous).set(path, rows));
      } catch {
        if (!controller.signal.aborted) setTreeError(`无法读取「${path}」，请重试。`);
        return;
      } finally {
        requests.current.delete(path);
        if (!controller.signal.aborted)
          setLoading((previous) => {
            const next = new Set(previous);
            next.delete(path);
            return next;
          });
      }
    }
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function renderRows(parent = '', depth = 0) {
    return (children.get(parent) ?? []).map((entry) => {
      const { path, name, type, lazy } = entry;
      const directory = type === 'directory';
      const canExpand = directory && (children.has(path) || lazy);
      const open = expanded.has(path);
      const checked = !!selectedAncestor(selected, path);
      const mixed = !checked && partial.has(path);
      const Icon = directory ? Folder : File;
      const pending = loading.has(path);
      return (
        <div key={path}>
          <div
            className="code-sync-row"
            style={{ '--depth': Math.min(depth, 10) } as CSSProperties}
          >
            {canExpand ? (
              <button
                type="button"
                className="icon-button"
                aria-label={`${open ? '折叠' : '展开'} ${path}`}
                aria-expanded={open}
                aria-disabled={pending || undefined}
                title={`${open ? '折叠' : '展开'} ${name}`}
                onClick={() => void toggleFolder(entry)}
              >
                {pending ? (
                  <LoaderCircle className="spin" size={14} />
                ) : open ? (
                  <ChevronDown size={14} />
                ) : (
                  <ChevronRight size={14} />
                )}
              </button>
            ) : (
              <span className="code-sync-spacer" />
            )}
            <label title={path}>
              <input
                type="checkbox"
                checked={checked}
                ref={(input) => {
                  if (input) input.indeterminate = mixed;
                }}
                onChange={() => {
                  setConfig((previous) => ({
                    ...previous,
                    paths: toggleCodeSyncPath(previous.paths, path, children),
                  }));
                  setError('');
                }}
              />
              <Icon size={15} aria-hidden="true" />
              <span>{name}</span>
            </label>
          </div>
          {open && renderRows(path, depth + 1)}
        </div>
      );
    });
  }

  function reset() {
    try {
      localStorage.removeItem(key);
      setConfig(defaultCodeSyncConfig());
      setError('');
    } catch {
      setError('无法清除浏览器中的脚本配置。');
    }
  }

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const normalized = normalizeCodeSyncConfig(config, roots);
      const script = createCodeSyncScript(normalized);
      try {
        localStorage.setItem(key, JSON.stringify(normalized));
      } catch {
        throw new Error('无法在当前浏览器保存脚本配置。');
      }
      const url = URL.createObjectURL(new Blob([script], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'code-sync.cmd';
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onDownload();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法生成代码同步脚本。');
    }
  }

  const fields = [
    { key: 'source', label: '本地根文件夹的上一级目录', placeholder: 'D:\\Projects' },
    { key: 'output', label: '输出目录', placeholder: '默认与脚本同目录' },
    { key: 'archive', label: '压缩包名称', placeholder: 'code-sync.7z' },
    { key: 'sevenZip', label: '7-Zip 程序路径', placeholder: '默认自动查找 7z.exe' },
  ] as const;

  return (
    <Dialog
      title="下载代码同步脚本"
      subtitle="只选一个一级文件夹作为压缩包根目录，可在其中勾选文件和子文件夹。"
      icon={Download}
      className="code-sync-dialog"
      onClose={onClose}
    >
      <form className="code-sync-form" onSubmit={generate}>
        <div className="code-sync-content">
          <div role="group" aria-label="打包范围">
            <div className="code-sync-heading">
              <strong>打包范围</strong>
              <span aria-live="polite">已选 {selected.size} 项</span>
            </div>
            <div className="code-sync-tree">
              {roots.size ? renderRows() : <p className="field-hint">项目中没有一级文件夹。</p>}
            </div>
            {treeError && (
              <p role="alert" className="action-error">
                {treeError}
              </p>
            )}
          </div>
          <div className="code-sync-fields">
            {fields.map((field) => (
              <label key={field.key}>
                {field.label}
                <input
                  type="text"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={field.placeholder}
                  value={config[field.key]}
                  onChange={(event) => {
                    setConfig({ ...config, [field.key]: event.currentTarget.value });
                    setError('');
                  }}
                />
              </label>
            ))}
          </div>
          <p className="code-sync-hint">
            脚本使用 7-Zip 的最高压缩等级。输出目录请放在所选文件夹之外。
          </p>
        </div>
        {error && (
          <p role="alert" className="action-error code-sync-error">
            {error}
          </p>
        )}
        <div className="action-footer">
          <button type="button" className="secondary" onClick={reset}>
            重置
          </button>
          <button type="submit" className="primary" disabled={!selected.size}>
            <Download size={15} /> 生成并下载 .cmd
          </button>
        </div>
      </form>
    </Dialog>
  );
}

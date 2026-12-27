import type { ProtocolRecord } from '../../../../shared/contracts/protocol.ts';

export type Category =
  | 'skills/list'
  | 'app/list'
  | 'mcpServerStatus/list'
  | 'experimentalFeature/list';
export interface Capability {
  id: string;
  title: string;
  description: string;
  status: string;
  caption?: string;
  active?: boolean;
  details: string[];
  tools?: { name: string; description: string }[];
  warning?: string;
}

const scopes: Record<string, string> = {
  user: '个人',
  repo: '项目',
  system: '系统',
  admin: '管理员',
};
const stages: Record<string, string> = {
  beta: '测试版',
  underDevelopment: '开发中',
  stable: '稳定版',
  deprecated: '已弃用',
  removed: '已移除',
};
const connections: Record<string, string> = {
  notStarted: '未启动',
  starting: '启动中',
  connected: '已连接',
  authenticationRequired: '需授权',
  failed: '连接失败',
  cancelled: '已取消',
  disabled: '已停用',
};
const auth: Record<string, string> = {
  unknown: '未知',
  unsupported: '不支持认证',
  notLoggedIn: '未登录',
  bearerToken: 'Bearer Token',
  oAuth: 'OAuth',
};
function enabled(value: unknown) {
  return value === true ? '已启用' : value === false ? '已停用' : '状态未知';
}
function skills(rows: ProtocolRecord[]) {
  const items = new Map<string, Capability>();
  for (const { cwd, skills = [], errors = [] } of rows) {
    for (const skill of skills) {
      const ui = skill.interface;
      const id = JSON.stringify([skill.path || [cwd, skill.name], skill.enabled]);
      const existing = items.get(id);
      if (existing) {
        if (cwd && !existing.details.includes(cwd)) existing.details.push(cwd);
        continue;
      }
      items.set(id, {
        id,
        title: ui?.displayName || skill.name,
        description:
          ui?.shortDescription || skill.shortDescription || skill.description || '暂无说明',
        status: enabled(skill.enabled),
        active: skill.enabled,
        caption: scopes[skill.scope],
        details: [
          skill.name,
          scopes[skill.scope] || skill.scope,
          skill.description,
          ui?.defaultPrompt,
          skill.path,
          cwd,
        ].filter(Boolean),
      });
    }
    for (const error of errors) {
      const id = JSON.stringify(['error', cwd, error.path, error.message]);
      items.set(id, {
        id,
        title: '技能读取失败',
        status: '异常',
        description: error.message,
        details: [error.path, cwd].filter(Boolean),
        warning: '请检查技能文件',
      });
    }
  }
  return [...items.values()];
}

export function capabilities(method: Category, rows: ProtocolRecord[]): Capability[] {
  if (method === 'skills/list') return skills(rows);
  return rows.map((row) => {
    const { name, description, isEnabled, enabled: active, stage, serverInfo, runtimeStatus } = row;
    if (method === 'app/list') {
      return {
        id: row.id,
        caption: row.branding?.category || row.branding?.developer,
        title: name || row.id,
        description: description || row.appMetadata?.seoDescription || '暂无说明',
        status:
          isEnabled === false
            ? '已停用'
            : row.isAccessible === true
              ? '可使用'
              : row.isAccessible === false
                ? '不可用'
                : enabled(isEnabled),
        active: isEnabled !== false && row.isAccessible === true,
        details: [
          row.branding?.category,
          row.branding?.developer,
          ...(row.pluginDisplayNames || []),
          row.id,
        ].filter(Boolean),
      };
    }
    if (method === 'experimentalFeature/list') {
      return {
        id: name,
        title: row.displayName || name,
        caption: stages[stage],
        description: description || row.announcement || stages[stage] || stage || '暂无说明',
        status: enabled(active),
        active,
        details: [
          name,
          stages[stage] || stage,
          typeof row.defaultEnabled === 'boolean' ? '默认' + enabled(row.defaultEnabled) : '',
        ].filter(Boolean),
      };
    }
    const tools = Object.entries<ProtocolRecord>(row.tools || {}).map(([key, tool]) => ({
      name: tool.name || key,
      description: tool.description || tool.title || '',
    }));
    const counts = tools.length + ' 个工具 · ' + (row.resources?.length || 0) + ' 个资源';
    return {
      id: name,
      title: serverInfo?.title || name,
      description: serverInfo?.description || counts,
      status: connections[runtimeStatus] || auth[row.authStatus] || '状态未知',
      active: runtimeStatus === 'connected',
      caption: row.toolsError ? '工具读取失败' : serverInfo?.description ? counts : '工具清单',
      warning: row.toolsError,
      details: [
        name,
        counts,
        auth[row.authStatus],
        serverInfo?.version,
        ...(row.resources || []).map((r: ProtocolRecord) => r.title || r.name),
      ].filter(Boolean),
      tools,
    };
  });
}

export function matchesCapability(item: Capability, query: string) {
  const term = query.trim().toLowerCase();
  return (
    !term ||
    [item.title, item.description, item.status, ...item.details].some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(term),
    ) ||
    item.tools?.some((tool) => (tool.name + ' ' + tool.description).toLowerCase().includes(term))
  );
}

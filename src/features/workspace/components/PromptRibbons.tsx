import {
  AudioLines,
  Boxes,
  Bug,
  ChartNoAxesCombined,
  Code2,
  Database,
  Eye,
  EyeOff,
  FileText,
  Gamepad2,
  Gauge,
  GitPullRequest,
  Globe,
  Layers,
  Lightbulb,
  ListChecks,
  Palette,
  Pause,
  Play,
  Search,
  ShieldCheck,
  Shuffle,
  Smartphone,
  Sparkles,
  Terminal,
  TestTube2,
  WandSparkles,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { memo, useState, type CSSProperties } from 'react';

type Prompt = [LucideIcon, string, string];
const prompts: Prompt[] = [
  [
    Lightbulb,
    '从一个想法开始',
    '先问我三个关键问题，帮我明确目标用户和核心需求，再列出第一版的功能与开发顺序。',
  ],
  [
    Palette,
    '设计一套新配色',
    '分析项目现有配色，提取语义色板，给出兼顾对比度的浅色和深色方案，并展示示例。',
  ],
  [
    Search,
    '读懂现有代码',
    '请从项目入口出发，带我跟踪一次典型请求，标明经过的关键文件、函数和数据变化。',
  ],
  [
    Bug,
    '定位一个 Bug',
    '帮我检查项目中可能存在的 Bug，先复现并解释原因，再做最小修复并补充回归测试。',
  ],
  [
    Gamepad2,
    '做一款像素小游戏',
    '帮我写一个可以直接玩的像素迷宫小游戏，支持随机地图、键盘和触屏操作，通关后显示用时。',
  ],
  [
    Gauge,
    '让页面更快',
    '检查首屏加载和渲染性能，列出耗时最大的环节，实现一项优化，并对比改动前后的结果。',
  ],
  [
    ChartNoAxesCombined,
    '把数据变成图表',
    '用一组标明为示例的数据设计交互式仪表盘，支持日期筛选、趋势对比和悬停查看明细。',
  ],
  [
    GitPullRequest,
    '审查最近改动',
    '审查当前工作区的改动，按严重程度列出潜在回归、相关文件位置和缺失的测试，暂时不要修改文件。',
  ],
  [
    Sparkles,
    '打磨交互细节',
    '检查项目的主要交互流程，找出最容易让用户困惑的地方，完善加载、空白和错误状态。',
  ],
  [
    Workflow,
    '画一张架构图',
    '请阅读项目并用 Mermaid 画出主要模块与数据流，标注外部依赖和关键边界。',
  ],
  [
    Smartphone,
    '适配手机屏幕',
    '检查项目在 320px 和 390px 宽度下的布局，修复溢出、遮挡和难以点按的控件，保持桌面版布局不变。',
  ],
  [
    Terminal,
    '自动化重复工作',
    '找出项目中重复的开发步骤，写一个带帮助信息和错误提示的自动化脚本，提供试运行方式。',
  ],
  [
    FileText,
    '更新项目文档',
    '根据实际代码更新 README，包含环境要求、首次运行、测试命令和常见问题，不要写入真实凭据。',
  ],
  [
    Boxes,
    '抽出可复用组件',
    '找出重复最多的界面结构，设计简单的组件接口，完成一次保持行为不变的重构。',
  ],
  [
    ShieldCheck,
    '检查权限边界',
    '检查项目中的身份校验和权限控制，列出需要补充的访问限制和对应的防御性测试。',
  ],
  [
    WandSparkles,
    '制作微动效',
    '给项目中的常用按钮补充轻量的悬停、按下和完成动效，兼容减少动态效果的系统设置。',
  ],
  [
    Database,
    '梳理数据模型',
    '根据项目的数据模型绘制实体关系图，解释主要字段、约束和常见查询路径。',
  ],
  [
    TestTube2,
    '补齐边界测试',
    '选出关键业务逻辑中测试覆盖薄弱的部分，补充空值、超时与并发场景的测试并运行验证。',
  ],
  [
    Globe,
    '搭建个人主页',
    '设计并实现一个响应式个人主页，包含作品精选、经历时间线和联系方式，使用方便替换的示例内容。',
  ],
  [
    Code2,
    '解释一段复杂逻辑',
    '挑出项目里最难读的一个函数，用具体输入逐步解释状态变化、返回值和边界情况。',
  ],
  [
    ListChecks,
    '准备发布清单',
    '结合项目现有脚本整理上线前检查清单、验收步骤和回滚方案，不执行部署。',
  ],
  [
    Layers,
    '设计卡片布局',
    '为现有页面设计一套响应式卡片布局，用字号、留白和颜色区分信息优先级，并实现示例。',
  ],
  [
    AudioLines,
    '制作声音可视化',
    '做一个纯前端音频可视化页面，允许选择本地音频文件，展示实时频谱和波形，文件不上传。',
  ],
  [
    Play,
    '制作交互演示',
    '用模拟数据制作一个可点击的功能演示，覆盖核心流程、空状态和操作成功后的反馈。',
  ],
];
const tones = ['#366cff', '#8b4bff', '#009990', '#ec5986', '#008acb', '#6652ed'];

export default memo(function PromptRibbons({
  userId,
  onPick,
}: {
  userId: string;
  onPick: (text: string) => void;
}) {
  const storageKey = `workspace:prompts:${userId}:hidden`;
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(storageKey) === 'true';
    } catch {
      return false;
    }
  });
  function toggleVisibility() {
    setHidden(!hidden);
    try {
      localStorage.setItem(storageKey, String(!hidden));
    } catch {
      // The toggle still works when browser storage is unavailable.
    }
  }
  const [offset, setOffset] = useState(0);
  const [paused, setPaused] = useState(false);
  const ordered = prompts.slice(offset).concat(prompts.slice(0, offset));
  return (
    <div className="prompt-flow" role="group" aria-label="提示词推荐">
      <div className="prompt-streams" hidden={hidden} data-paused={paused} key={offset}>
        {Array.from({ length: 3 }, (_, lane) => {
          const items = ordered.filter((_, i) => i % 3 === lane);
          return (
            <div key={lane} className="prompt-lane">
              <div className="prompt-track">
                {[false, true].map((copy) => (
                  <div className="prompt-set" key={String(copy)} aria-hidden={copy || undefined}>
                    {items.map(([Icon, title, text], i) => (
                      <button
                        type="button"
                        className="prompt-chip"
                        key={title}
                        tabIndex={copy ? -1 : 0}
                        style={
                          {
                            '--tone': tones[(i + lane * 2 + offset) % tones.length],
                          } as CSSProperties
                        }
                        onClick={() => onPick(text)}
                        title={text}
                      >
                        <Icon className="prompt-glyph" size={16} aria-hidden="true" />
                        <strong>{title}</strong>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <div className="prompt-controls">
        {!hidden && (
          <>
            <button type="button" onClick={() => setOffset((offset + 11) % prompts.length)}>
              <Shuffle size={14} />
              换一批
            </button>
            <button
              className="prompt-motion"
              type="button"
              aria-label={paused ? '继续滚动' : '暂停滚动'}
              title={paused ? '继续滚动' : '暂停滚动'}
              onClick={() => setPaused(!paused)}
            >
              {paused ? <Play size={14} /> : <Pause size={14} />}
            </button>
          </>
        )}
        <button
          type="button"
          aria-expanded={!hidden}
          onClick={toggleVisibility}
          title={hidden ? '显示提示词' : '隐藏提示词'}
        >
          {hidden ? <Eye size={14} /> : <EyeOff size={14} />}
          {hidden ? '显示提示词' : '隐藏提示词'}
        </button>
      </div>
    </div>
  );
});

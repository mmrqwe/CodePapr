import type { AgentDefinition, SkillDefinition } from '@codepapr/core';
import { resolveSkillCatalogName } from '@codepapr/core';

export interface MentionItem {
  type: 'agent' | 'skill';
  name: string;
  description: string;
}

function resolveDescription(
  def: AgentDefinition,
  lang?: string
): string {
  const d = def.description;
  if (typeof d === 'string') return d;
  const key = lang === 'zh-TW' || lang === 'en' ? lang : 'zh-CN';
  return d[key] ?? d['zh-CN'] ?? '';
}

export function buildMentionItems(
  agentDefinitions: AgentDefinition[],
  skillDefinitions: SkillDefinition[],
  lang?: string,
  mentorEnabled?: boolean,
): MentionItem[] {
  const agents = agentDefinitions
    .filter((a) => {
      if (a.internal) return false;
      if (a.name === 'mentor' && mentorEnabled === false) return false;
      return true;
    })
    .map((a) => ({
      type: 'agent' as const,
      name: a.name,
      description: resolveDescription(a, lang),
    }));

  const skills = skillDefinitions
    .filter((s) => s.enabled !== false)
    .map((s) => ({
      type: 'skill' as const,
      // 必须用 catalog id（可加载名）：frontmatter name 可能是中文/含空格，
      // skill_load 的安全校验只接受 ASCII 路径片段，插入后模型无法加载。
      name: resolveSkillCatalogName(s),
      description: s.description,
    }));

  return [...agents, ...skills];
}

export function MentionOption({ item }: { item: MentionItem }) {
  const agent = item.type === 'agent';
  return (
    <>
      <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider ${agent ? 'bg-ok-bg text-ok' : 'bg-warn-bg text-warn'}`}>
        {agent ? 'Agent' : 'Skill'}
      </span>
      <span className="max-w-[65%] truncate font-mono text-accent-text">@{item.name}</span>
      {item.description && <span className="min-w-0 flex-1 truncate text-fg-muted">{item.description}</span>}
    </>
  );
}

export interface GroupModeSkill {
  name: string;
  description: string;
  sections: { title: string; phase?: string; instruction: string }[];
}

export function parseGroupModeSkill(markdown: string): GroupModeSkill {
  const source = markdown.replace(/\r\n/g, '\n');
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(source);
  if (!frontmatter) throw new Error('Group Skill is missing frontmatter');
  const metadata = frontmatter[1];
  const sections = source.slice(frontmatter[0].length).split(/^## /m).slice(1);
  const name = /^name: (.+)$/m.exec(metadata)?.[1];
  const description = /^description: (.+)$/m.exec(metadata)?.[1];
  if (!name || !description || !sections.length) throw new Error('Group Skill is incomplete');
  return {
    name,
    description,
    sections: sections.map(section => {
      const [heading, ...body] = section.split('\n');
      const match = /^(.*?)(?: \[([\w-]+)\])?$/.exec(heading);
      return { title: match?.[1] ?? heading, phase: match?.[2], instruction: body.join('\n').trim() };
    }),
  };
}

export function applyGroupModeInstruction(skill: GroupModeSkill, phase: string, prompt: string): string {
  const instruction = skill.sections.find(section => section.phase === phase)?.instruction;
  return instruction ? `【协作指令】\n${instruction}\n\n${prompt}` : prompt;
}

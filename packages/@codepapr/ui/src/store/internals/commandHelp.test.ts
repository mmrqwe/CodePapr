import { describe, expect, it } from 'vitest';
import { getTranslation } from '../../utils/i18n';
import { buildCommandHelpMessage } from './commandHelp';

describe('command help', () => {
  it.each(['zh-CN', 'zh-TW', 'en'] as const)('uses the available command list and separates /goal from local commands in %s', (lang) => {
    const t = getTranslation(lang);
    const help = buildCommandHelpMessage([
      { name: 'review', description: 'Custom review', template: 'project' },
      { name: 'help', description: 'shadowed help', template: '' },
      { name: 'GOAL', description: 'shadowed goal', template: '' },
    ], lang);
    expect(help).not.toContain('shadowed');
    expect(help.match(/^\/review:/gm)).toHaveLength(1);
    const [local, tasks] = help.split(t.commandHelpBuiltinLabel);
    expect(local).toContain('/undo');
    expect(local).not.toContain('/goal');
    const [builtin, project] = tasks.split(t.commandHelpProjectLabel);
    expect(project).toContain('/review: Custom review');
    for (const instruction of ['/goal', 'exec:npm test', 'Ask', 'Plan', '--strict', '--loose', '--plan-first']) {
      expect(builtin, instruction).toContain(instruction);
    }
  });

  it('does not advertise a project command if the only definition uses a reserved name', () => {
    const help = buildCommandHelpMessage([{ name: 'undo', description: 'shadowed', template: '' }], 'en');
    expect(help).toContain(getTranslation('en').commandHelpProjectEmpty);
    expect(help).not.toContain('shadowed');
  });
});

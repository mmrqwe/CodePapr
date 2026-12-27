import type { UIToolInvocation } from '../../store/agentStore';
import { toolFilePath } from '../../utils/toolFilePath';
import { truncateText, type Lang } from './utils';

type Label = readonly [string, string, string];

const actions: Record<string, Label> = {
  'graph.full': ['生成项目完整语义图', '建立專案完整語意圖', 'Build project graph'],
  'graph.overview': ['生成项目概览', '產生專案概覽', 'Project overview'],
  'graph.lookup': ['查找符号', '尋找符號', 'Find symbol'],
  'graph.dependency': ['提取依赖关系', '提取相依關係', 'Find dependencies'],
  'graph.entrypoints': ['查找入口点', '尋找進入點', 'Find entry points'],
  'graph.impact': ['影响分析', '影響分析', 'Analyze impact'],
  'graph.implementations': ['查找实现', '尋找實作', 'Find implementations'],
  'graph.smart_context': ['智能上下文分析', '智慧上下文分析', 'Analyze context'],
  'graph.dead_code': ['检测死代码', '檢查未使用程式碼', 'Find unused code'],
  'graph.circular_deps': ['检测循环依赖', '檢查循環相依', 'Find dependency cycles'],
  'graph.type_hierarchy': ['构建类型层次', '建立型別階層', 'Type hierarchy'],
  'graph.suggest_refactors': ['重构建议分析', '分析重構建議', 'Suggest refactoring'],
  'graph.test_impact': ['测试影响分析', '測試影響分析', 'Analyze affected tests'],
  'graph.generate_tests': ['生成测试骨架', '產生測試骨架', 'Generate tests'],
  'lsp.definition': ['跳转定义', '跳至定義', 'Go to definition'],
  'lsp.references': ['查找引用', '尋找參照', 'Find references'],
  'lsp_edit.rename': ['重命名符号', '重新命名符號', 'Rename symbol'],
  'lsp_edit.code_action': ['应用代码动作', '套用程式碼動作', 'Apply code action'],
  'lsp_edit.format': ['格式化代码', '格式化程式碼', 'Format code'],
  'git.status': ['查看 Git 状态', '查看 Git 狀態', 'Git status'],
  'git.diff': ['查看 Git 差异', '查看 Git 差異', 'Git diff'],
  'git.log': ['查看 Git 历史', '查看 Git 歷史', 'Git history'],
  'git.branch': ['Git 分支操作', 'Git 分支操作', 'Git branches'],
  'git.stage': ['暂存改动', '暫存變更', 'Stage changes'],
  'git.commit': ['提交改动', '提交變更', 'Commit changes'],
  'git.restore': ['恢复文件', '還原檔案', 'Restore files'],
  'git.reset': ['Git 重置', 'Git 重設', 'Git reset'],
  'browser.click': ['点击页面元素', '點選頁面元素', 'Click page element'],
  'browser.type': ['输入文本', '輸入文字', 'Type text'],
  'browser.read': ['读取页面 DOM', '讀取頁面 DOM', 'Read page DOM'],
  'browser.screenshot': ['截取页面截图', '擷取網頁畫面', 'Capture screenshot'],
  'browser.close': ['关闭浏览页', '關閉瀏覽頁', 'Close page'],
  'browser.reload': ['刷新浏览页', '重新整理瀏覽頁', 'Reload page'],
  'shell.open': ['启动 Shell 会话', '啟動 Shell 工作階段', 'Open shell'],
  'shell.read': ['读取 Shell 输出', '讀取 Shell 輸出', 'Read shell output'],
  'shell.close': ['关闭 Shell 会话', '關閉 Shell 工作階段', 'Close shell'],
  'shell.list': ['列出 Shell 会话', '列出 Shell 工作階段', 'List shells'],
};

export function getToolInvocationSummary(tool: UIToolInvocation, lang: Lang): string {
  const args = tool.arguments ?? {};
  const name = tool.name;
  const label = (...words: Label) => words[lang === 'en' ? 2 : lang === 'zh-TW' ? 1 : 0];
  const arg = (key: string) => typeof args[key] === 'string' ? args[key] : '';
  const path = toolFilePath(args);
  const withPath = (text: string) => path ? text + ' ' + path : text;
  const withDetail = (text: string, detail: string) => detail ? text + ': ' + truncateText(detail, 50) : text;
  const action = arg('action');
  const query = arg('query');

  switch (name) {
    case 'read': case 'workspace_read_file':
      return withPath(label('读取', '讀取', 'Read'));
    case 'write': case 'workspace_write_file':
      return withPath(label('写入文件', '寫入檔案', 'Write'));
    case 'edit': case 'workspace_apply_patch':
      return withPath(label('修改', '修改', 'Edit'));
    case 'patch': case 'workspace_apply_diff':
      return label('多文件原子补丁', '多檔案原子修補', 'Apply file patches');
    case 'list':
      return withPath(label('列出目录', '列出目錄', 'List directory'));
    case 'diagnostics':
      return withPath(label('诊断', '診斷', 'Diagnostics'));
    case 'grep': {
      const title = args.semantic === true ? label('符号搜索', '符號搜尋', 'Symbol search')
        : args.isRegexp === true ? label('正则搜索', '正規表示式搜尋', 'Regex search')
          : label('文本搜索', '文字搜尋', 'Search');
      return query ? title + ' "' + truncateText(query, 60) + '"' : title;
    }
    case 'glob':
      return withDetail(label('搜索文件', '搜尋檔案', 'Find files'), query);
    case 'proc': case 'exec': case 'bash': case 'workspace_run_command': case 'workspace_run_shell_command': {
      if (action === 'stop') return withDetail(label('停止后台进程', '停止背景程序', 'Stop process'),
        typeof args.pid === 'number' ? String(args.pid) : '');
      if (action === 'stop_all') return label('停止所有后台进程', '停止所有背景程序', 'Stop all processes');
      if (action === 'list' || name === 'proc') return label('列出后台进程', '列出背景程序', 'List processes');
      const commandArgs = Array.isArray(args.args) ? args.args.filter(item => typeof item === 'string') : [];
      const cmd = [arg('command'), ...commandArgs].join(' ').trim();
      return cmd ? label('执行', '執行', 'Run') + ' ' + truncateText(cmd, 60) : label('执行命令', '執行命令', 'Run command');
    }
    case 'websearch': case 'web_search':
      return withDetail(label('网页搜索', '網頁搜尋', 'Search the web'), query);
    case 'webfetch': case 'web_fetch_url': case 'web_fetch':
      return withDetail(label('抓取网页', '擷取網頁', 'Fetch page'), arg('url'));
    case 'web_download_file': case 'web_download':
      return withDetail(label('下载文件', '下載檔案', 'Download file'), arg('url'));
    case 'open':
      return withDetail(label('打开链接', '開啟連結', 'Open link'), arg('url'));
    case 'skill': return withDetail(label('加载 Skill', '載入 Skill', 'Load skill'), arg('name'));
    case 'time': return label('获取当前时间', '取得目前時間', 'Get current time');
    case 'question': return withDetail(label('提问', '提問', 'Ask user'), arg('question'));
    case 'task': {
      const agent = arg('agent');
      const title = label('调用子代理', '呼叫子代理', 'Delegate to subagent');
      return withDetail(agent ? title + ' ' + agent : title, arg('prompt'));
    }
    case 'todo': {
      const count = Array.isArray(args.tasks) ? args.tasks.length : Array.isArray(args.updates) ? args.updates.length : 0;
      return label('更新任务进度', '更新工作進度', 'Update tasks') + (count ? ' (' + count + ')' : '');
    }
  }

  if (name === 'browser' && (action === 'open' || action === 'navigate')) {
    return withDetail(label('打开页面', '開啟頁面', 'Open page'), arg('url'));
  }
  if (name === 'shell' && action === 'send') return withDetail('Shell', arg('command'));
  if (name === 'git' && action === 'commit' && arg('message')) {
    return withDetail(label('提交', '提交', 'Commit'), arg('message'));
  }
  const description = actions[name + '.' + action];
  if (description) return withPath(label(...description));
  if (name.startsWith('workspace_')) return withPath(name.slice(10).replaceAll('_', ' '));
  if (name.startsWith('browser_')) return name.slice(8).replaceAll('_', ' ');
  if (['graph', 'git', 'lsp', 'lsp_edit', 'browser', 'shell'].includes(name)) {
    return withPath(action ? name + ' · ' + action : name);
  }
  // 未知工具（如 MCP）首个字符串字段可能是认证信息或用户输入，不能当作公开摘要。
  return name;
}

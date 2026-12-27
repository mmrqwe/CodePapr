import type { Lang } from '../../utils/i18n';
import type { Translation } from '../settings/types';

export const graphStrings = {
  en: {
    openAfterSettings: 'You have unsaved settings. Save or cancel to open the file.',
    refresh: 'Refresh', close: 'Close', loadError: 'Could not read the graph cache.', renderError: 'Could not lay out this graph.',
    zoomIn: 'Zoom in', zoomOut: 'Zoom out', fit: 'Fit graph', details: 'Node details', openFile: 'Open file',
    calls: 'Calls', tested: 'Tested by', configures: 'Configures', file: 'File', symbol: 'Symbol', directory: 'Directory',
    entry: 'Entry point', exported: 'Exported', outgoing: 'Outgoing', incoming: 'Incoming', more: 'Show more',
    tests: 'Tests', config: 'Config', coverage: 'Test links', nodes: 'Nodes', edges: 'Edges',
    empty: 'No nodes in these layers.', none: 'No matching nodes', matches: 'Matches', next: 'Next result', previous: 'Previous result',
    layout: 'Arranging nodes…', limit: 'Showing a subset. Search includes every node in these layers.',
    help: 'Drag to pan · Scroll to zoom · Select a node for details',
  },
  'zh-CN': {
    openAfterSettings: '设置尚未保存。保存或取消设置后将打开文件。',
    refresh: '刷新', close: '关闭', loadError: '无法读取图谱缓存。', renderError: '无法计算图谱布局。',
    zoomIn: '放大', zoomOut: '缩小', fit: '适应窗口', details: '节点详情', openFile: '打开文件',
    calls: '调用', tested: '测试', configures: '配置', file: '文件', symbol: '符号', directory: '目录',
    entry: '入口点', exported: '已导出', outgoing: '出向关系', incoming: '入向关系', more: '显示更多',
    tests: '测试文件', config: '配置文件', coverage: '测试关系', nodes: '节点', edges: '边',
    empty: '当前图层没有节点。', none: '没有匹配的节点', matches: '匹配', next: '下一个结果', previous: '上一个结果',
    layout: '正在排列节点…', limit: '当前仅显示部分节点和关系，仍可搜索所选图层的所有节点。',
    help: '拖动平移 · 滚轮缩放 · 选择节点查看详情',
  },
  'zh-TW': {
    openAfterSettings: '設定尚未儲存。儲存或取消設定後將開啟檔案。',
    refresh: '重新整理', close: '關閉', loadError: '無法讀取圖譜快取。', renderError: '無法計算圖譜配置。',
    zoomIn: '放大', zoomOut: '縮小', fit: '符合視窗', details: '節點詳情', openFile: '開啟檔案',
    calls: '呼叫', tested: '測試', configures: '設定', file: '檔案', symbol: '符號', directory: '目錄',
    entry: '進入點', exported: '已匯出', outgoing: '出向關係', incoming: '入向關係', more: '顯示更多',
    tests: '測試檔案', config: '設定檔案', coverage: '測試關係', nodes: '節點', edges: '邊',
    empty: '目前圖層沒有節點。', none: '沒有相符的節點', matches: '相符', next: '下一個結果', previous: '上一個結果',
    layout: '正在排列節點…', limit: '目前僅顯示部分節點和關係，仍可搜尋所選圖層的所有節點。',
    help: '拖曳平移 · 滾輪縮放 · 選取節點查看詳情',
  },
};

export type Labels = (typeof graphStrings)[Lang];

export function edgeLabels(t: Translation, text: Labels): Record<string, string> {
  return {
    imports: t.workspaceProjectGraphImports,
    reexports: t.workspaceProjectGraphReexports,
    extends: t.workspaceProjectGraphExtends,
    implements: t.workspaceProjectGraphImplements,
    calls: text.calls,
    tested_by: text.tested,
    configures: text.configures,
  };
}

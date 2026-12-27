export const PLUGIN_ID = 'dsh-session-tidy'
export const HEADER_SLOT = 'conversation.session.header.actions'
export const OVERLAY_SLOT = 'shell.overlay'
export const SESSION_MENU_SLOT = 'sidebar.workspaces.session.menu.item'
export const SETTINGS_SECTION_SLOT = 'settings.section'
export const SETTINGS_ICON_SLOT = 'settings.section.icon'
export const API = '/plugins/dsh-session-tidy'
export const ROW_ID = 'session-tidy'
export const DEFAULT_LABEL = '让本会话清点产物'
export const SESSION_MENU_LABEL = '分析会话文件'

// The old flow is kept as a last-resort action, not the default: it costs
// session context, which is exactly what the panel exists to avoid.
export const SOP = [
  '【一键流程：清理本会话产生的文件】',
  '',
  '清点这个会话在工作区里留下的文件。先取真实清单，不要凭印象。',
  '',
  '1. 取清单（按顺序，命中就停）',
  '   a) cleanup_files（mode: "list"）——本插件自带的清单工具，按首轮基线快照 diff 出 created / changed；sessionId 可省略，默认当前会话。',
  '   b) 没有它时退回 session_files（mode: "list"），并说明改用了哪个工具。',
  '   c) 两个都没有，才退回 git status --porcelain + 按会话开始时间筛文件，并注明这是降级方案。',
  '',
  '2. 找规则（按顺序，命中就停；把「规则来源」写进结果表头）',
  '   a) 工作区根的 .dsh/cleanup.json（本工作区显式规则）：',
  '      { "version": 1, "keep": ["glob", ...], "purge": ["glob", ...], "note": "…" }',
  '      路径一律相对工作区根、用正斜杠；keep 优先于 purge；都没命中的算「待定」。',
  '   b) 没有该文件，就读工作区根的 AGENTS.md / CLAUDE.md，找讲「文件落点」「产物治理」「目录契约」的段落，把里面的规则当成 keep / purge。',
  '   c) 两者都没有，只按结构信号判断，并在结果里说明「本工作区没有显式规则」。',
  '',
  '3. 逐项给结论：保留 / 清理 / 待定，每项一句理由。判断不了的一律「待定」，不要猜成清理。',
  '   清单里前缀是 ? 的条目是时间近似（插件在会话中途才加载，或基线拍晚了），要单独说明。',
  '4. 先出表不动手：路径 / 新建还是改动 / 大小 / 判定 / 理由；末尾写合计大小与「预计可释放」多少 MB。',
  '5. 我确认后，用 cleanup_files 的 mode: "purge"（没有该工具时用 session_files 的 purge），paths 只传第 1 步列出来的路径；不要用 rm / Remove-Item / git clean —— 回收站才可恢复。清错了用 cleanup_files 的 mode: "restore" 放回原位。',
  '',
  '另外：如果清单为空，直说「本会话没有需要清理的产物」。',
].join('\n')

export const newRequestId = () => {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

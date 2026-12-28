export const verifyCopies = '请先核对工作区和回收站两份可能不完整的文件，确认内容后再决定如何处理。'

const reasons = new Map([
  ['symbolic link (reported, never moved)', '符号链接，不会移动'],
  ['symbolic link or redirected path', '符号链接或重定向路径，已拒绝移动'],
  ['a parent folder is a symbolic link', '上级目录是符号链接，已拒绝移动'],
  ['not a regular file', '不是普通文件或存在多个硬链接，已拒绝移动'],
  ['not a directory', '上级路径不是目录，已拒绝移动'],
  ['path leaves the workspace or enters plugin storage', '路径越出工作区或进入插件存储，已拒绝移动'],
  ['path must be a canonical workspace-relative path', '需要规范的工作区相对路径，已拒绝移动'],
  ['no longer exists', '文件已不存在'],
  ['the trash copy is gone', '回收站副本已缺失'],
  ['no trash batch holds this path', '回收站没有登记该路径'],
  ['permission denied', '没有权限执行此操作'],
  ['file busy', '文件正被其他程序占用'],
  ['destination already exists', '目标已被占用'],
  ['no free restore name', '恢复位置已占用，未找到可用的副本名称'],
  ['no space left on device', '目标磁盘空间不足'],
  ['read-only file system', '目标或源文件系统为只读'],
  ['read-only file cannot be moved across devices on Windows without modifying permissions', 'Windows 只读文件无法在不修改权限的情况下跨磁盘移动'],
  ['cross-device copy failed', '跨磁盘复制失败'],
  ['copy verification failed', '跨磁盘复制校验未通过'],
  ['trash copy size changed', '回收站副本大小与清单不符'],
  ['source changed', '源文件在转移过程中发生变化，已中止移动'],
  ['source changed during copy', '源文件在跨磁盘复制时发生变化，已中止移动'],
  ['source or destination changed', '源文件或目标在转移过程中发生变化，已中止移动'],
  ['source or destination changed during copy', '源文件或目标在跨磁盘复制时发生变化，转移待核实。' + verifyCopies],
  ['trash operation is busy', '另一进程正在操作回收站，请稍后重试'],
  ['trash manifest update is awaiting verification', '回收站清单待核实。' + verifyCopies],
  ['could not persist trash operation', '无法写入回收站操作记录，未开始移动'],
  ['batch size exceeds safe integer range', '文件或批次超过可记录的容量'],
  ['this analysis is unknown or has expired; run it again', '分析已过期或不存在，请重新分析'],
  ['this analysis is not finished yet', '分析尚未完成，请等待后重试'],
  ['the file list changed since this analysis; run it again', '文件清单已变化，请重新分析'],
  ['no paths selected', '没有选中文件'],
  ['selected paths must be nonempty strings without surrounding whitespace', '所选路径须为非空文本，且首尾不能有空白，整批已拒绝'],
  ['selected paths conflict after case folding', '所选路径中有仅大小写不同的拼写，整批已拒绝'],
  ['paths are not in this analysis', '所选文件有清单外路径，整批已拒绝'],
  ['this session has no known working directory', '无法确定会话的工作区'],
  ['sessionId is required', '缺少会话 ID'],
  ['sessionId must be a single safe name segment', '会话 ID 格式无效'],
  ['no session id: pass sessionId explicitly', '缺少会话 ID，请提供 sessionId'],
  ['no such analysis', '分析结果已过期'],
  ['maxDays must be an integer from 0 to 3650', '保留天数须为 0 到 3650 的整数'],
  ['maxBytes must be an integer from 0 to 10 TB', '容量上限须为 0 到 10 TB 范围内的整数（按字节）'],
  ['autoAnalyze must be a boolean', '自动分析的开关值无效'],
  ['modelMode must be "follow" or "fixed"', '模型模式无效'],
  ['strategy must be "basic" or "deep"', '分析策略无效'],
  ['provider must be a string', 'Provider 须为文本'],
  ['model must be a string', 'Model 须为文本'],
  ['provider is too long (200 characters at most)', 'Provider 最多 200 个字符'],
  ['model is too long (200 characters at most)', 'Model 最多 200 个字符'],
  ['a fixed analysis model needs both a provider and a model', '固定模型需要同时填写 Provider 和 Model'],
  ['POST required', '请求方法无效'],
  ['GET required', '请求方法无效'],
  ['batchId must be a single safe name segment', '批次 ID 格式无效'],
  ['root must be an absolute workspace path', '工作区根路径须为绝对路径'],
  ['paths must be a nonempty array', '恢复路径须为非空数组'],
  ['paths must be canonical workspace-relative paths', '恢复路径须为规范的工作区相对路径'],
  ['selected paths contain duplicates or case collisions', '所选路径存在重复或仅大小写不同的冲突，整批已拒绝'],
  ['selected path is not in this trash batch', '所选路径不在该回收站批次中，整批已拒绝'],
  ['trash batch is no longer available', '回收站批次已失效或不存在'],
  ['trash batch belongs to a different workspace', '回收站批次不属于该工作区'],
  ['trash batch changed', '回收站批次内容已发生变化，请刷新后重试'],
  ['destination parent changed', '目标父目录已发生变化，已中止移动'],
  ['application/json required', '请求须使用 JSON'],
  ['body too large', '请求内容过大'],
  ['body is not JSON', '请求内容不是有效的 JSON'],
  ['id is required', '缺少会话 ID'],
  ['archive must be unarchived, archived or all', '归档范围无效'],
  ['invalid retention policy', '回收站策略格式无效'],
  ['invalid configuration', '配置文件格式无效'],
  ['configuration read failed', '配置文件无法读取'],
  ['invalid response', '服务返回的内容无法读取'],
  ['network down', '网络连接失败'],
  ['Failed to fetch', '网络连接失败'],
  ['disk full', '磁盘空间不足'],
  ['读取模型目录失败', '读取模型目录失败'],
  ['读取提供方的模型列表失败', '读取提供方的模型列表失败'],
  ['该宿主不支持列出模型', '该宿主不支持列出模型'],
  ['宿主没有提供模型目录（llm.listProviders 不可用）', '宿主没有提供模型目录'],
])

const ioCodes = new Map([
  ['ENOENT', 'no longer exists'], ['ENOTDIR', 'no longer exists'],
  ['EACCES', 'permission denied'], ['EPERM', 'permission denied'],
  ['EBUSY', 'file busy'], ['ETXTBSY', 'file busy'],
  ['EEXIST', 'destination already exists'], ['ENOTEMPTY', 'destination already exists'],
  ['ENOSPC', 'no space left on device'], ['EDQUOT', 'no space left on device'],
  ['EXDEV', 'cross-device copy failed'], ['EROFS', 'read-only file system'],
])

export function diagnostic(error, fallback = 'operation failed') {
  const message = typeof error === 'string' ? error : error?.message
  if (ioCodes.has(error?.code)) return ioCodes.get(error.code)
  if (reasons.has(message)) return message
  return fallback
}

export function diagnosticText(error, fallback = '未知原因') {
  const message = diagnostic(error)
  if (reasons.has(message)) return reasons.get(message)
  const detail = typeof error === 'string' ? error : error?.message
  const timeout = /^分析超时：没有在 (\d+) 秒内完成（模型可能没有返回）$/.exec(detail)
  if (timeout) return timeout[0]
  const status = /^HTTP ([45]\d{2})$/.exec(detail)
  return status ? '请求失败（HTTP ' + status[1] + '）' : fallback
}

export function displayRelativePath(value) {
  if (typeof value !== 'string' || /^[a-z]:/i.test(value) || /[\\\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(value)) return null
  return value.split('/').every((part) => part && part !== '.' && part !== '..') ? value : null
}

export function sweepNotice(state) {
  if (state?.status === 'policy-unavailable') return '最近一次自动清退已暂停（保留策略无法读取）。'
  if (state?.status === 'busy') return '最近一次自动清退因另一进程正在操作回收站而未执行。'
  if (state?.status === 'incomplete') return '最近一次自动清退未完成，' + state.count + ' 批处理失败。'
  if (state?.status === 'failed') return '最近一次自动清退出错，可能已有批次清退。'
  return ''
}

export const retentionReadNotice = '无法读取回收站保留策略。宿主无法读取策略时会暂停自动清退。'

export function trashStatsText(trash, formatBytes) {
  if (trash?.available === false) return '回收站统计无法读取（' + diagnosticText(trash.error) + '）'
  if (trash?.available !== true) return '回收站统计无法读取'
  return '正常 ' + trash.batches + ' 批 · ' + trash.files + ' 个文件 · ' + formatBytes(trash.bytes)
    + '。异常 ' + trash.abnormal + ' 项（含待核实 ' + trash.pending + ' 项）'
    + '。计入容量上限 ' + trash.eligibleBatches + ' 批 · ' + formatBytes(trash.eligibleBytes)
    + (trash.eligibleBatches > 0 ? '（含受保护的最新有效批次）' : '')
}

# 会话清扫开发说明

> 面向维护者。用户使用说明见 [README](../README.md)，版本变更见 [CHANGELOG.md](../CHANGELOG.md)。

## 1. 代码入口

- 业务约束、工程规范与操作授权要求见 [AGENTS.md](../AGENTS.md)。
- 客户端负责面板、设置、确认与状态展示，通过同源 HTTP 请求宿主。宿主负责扫描、候选判定、模型调用、清理校验与回收站操作，客户端按宿主回执更新清单。

### 代码地图

| 路径 | 作用 |
|---|---|
| [src/index.js](../src/index.js) | 宿主入口：导出 `name = 'session-tidy'` 与 `apply(ctx, rawConfig)`；启动时对当前插件回收站执行对账；监听 `session/event` 的 `turn/start` 拍基线；注册 `cleanup_files` 工具；注册 `/plugins/dsh-session-tidy/*` 全部 HTTP 路由；启动 3 秒后清扫回收站。 |
| [src/analyze.js](../src/analyze.js) | 候选收集、`readRules` / `matchGlob` / `classifyByRule`、模型路由（`resolveModelRoute`）、`askModel`、深摘录（`digestTranscript` / `readTranscript`）、JSON 解析（`parseModelJson`）、`runAnalysis`、`createAnalyzer`、`listSessions`。 |
| [src/ledger.js](../src/ledger.js) | 基线遍历 `captureBaseline`、`diffSnapshots`、`candidatesInWindow`、路径越界与链接检查、`resolveInside`、`isLink`。 |
| [src/trash.js](../src/trash.js) | `DSH_HOME` / 数据目录、`readRetention` / `writeRetention`、`sweepTrash`、`moveToTrash`、`restoreFromTrash`、`trashSummary`。 |
| [src/preferences.js](../src/preferences.js) | `panel` / `analysis` 偏好默认值、校验与原子写入；`readModelCatalog`；`checkFixedRoute`。 |
| [src/client/](../src/client/) → [dist/client.js](../dist/client.js) | 客户端拆分为多个 ES 模块（`index.js`、`constants.js`、`theme.js`、`icons.js`、`api.js`、`store.js`、`entries.js`、`panel/*`、`settings/*`），由 [scripts/build-client.mjs](../scripts/build-client.mjs)（`esbuild` devDependency）打包为 `window.__ModuleLoader__.load({ id: 'dsh-session-tidy', factory })` 形式；末尾暴露 `__test` 供测试调用。 |
| [test/](../test/) | 7 个 `node:test` 测试文件，详见[测试](#9-测试)。 |
| [locale/zh.json](../locale/zh.json)、[locale/en.json](../locale/en.json) | 插件详情页元数据标题/简介（不是界面 i18n）。 |
| [cordis.patch.yml](../cordis.patch.yml)、[icon.svg](../icon.svg) | bundle 插入 `id: session-tidy` 的宿主行；插件图标。 |
| [CHANGELOG.md](../CHANGELOG.md)、[package.json](../package.json) | 版本变更与包元数据（`type: module`，无运行时 npm 依赖）。 |

## 2. 主题与布局

### 头部入口与面板

- 标题栏按钮挂在 `conversation.session.header.actions`（id `session-tidy`，order 29）；没有 `props.sessionId` 时不渲染。图标是 16px 的 `SparkleIcon`（内联 SVG：一大一小两颗空心四角星，`viewBox="0 0 24 24"`，不是可输入的文字符号），`title` / `aria-label` 为「让本会话清点产物」。点击只打开面板，不往会话发消息。
- 侧边栏会话菜单入口挂在 `sidebar.workspaces.session.menu.item`（id `session-tidy`，order 500，宿主 `dsh-client-ui-workspace/src/client/contract/slots.ts`）。它使用宿主提供的 `sessionId` / `displayTitle`、`useMenuOpenState`（点击后 setter(false) 关闭共享菜单）和全局 `useSessions`（`SessionListState.byId` 中以 `retainedBy.mainView > 0` 识别当前会话；侧/子会话沿 `parentId` 回溯到普通会话，与侧边栏行高亮一致；只读元数据，不保留或切换会话）。菜单项是原生 `role="menuitem"` 按钮，文案「分析会话文件」，左侧复用同一个 16px `SparkleIcon`；没有 `sessionId` 时返回 `null`，不关闭菜单也不发请求。旧宿主没有该插槽或同步拒绝注册时由 try/catch 隔离，原有入口照常注册。
- 面板挂在 `shell.overlay`，通过模块级 `panelState` 与 `publish()` 和头部按钮同步。遮罩为全屏 fixed、`z-index: 1000`、`bg-mask-1` 加 `--dsw-mask-blur`；卡片水平居中，宽 `min(720px, 100%)`、`maxHeight: 100%`，使用 `--dsw-alias-bg-layer-2`（暗色回退 `#2c2c2e`）、`--dsw-radius-panel`（回退 28px）、`--dsw-elevation-prominent`。
- 字号走 16/14/13/12/11 刻度；按钮 sm 28px / md 36px。页签是分段控件，底槽 `bg-module-platform`，选中 `bg-layer-3` 加细边；徽标用语义色加 `color-mix(in srgb, 语义色 10%/12%, transparent)` 的宿主 Tag 配方；选中行用 `button-ghost-active-fill/border`，不自造蓝色；只有「建议清理」分组垫 6% danger 淡底。标题栏与侧边栏会话菜单共用同一个 `SparkleIcon`（16px，两颗空心四角星），与设置图标一样均为内联 SVG，不引 `dsh-client-ui-primitives`；菜单项按宿主 `Menu.module.css` 的 .item 配方（13px 文字、34px 最小行高、6px 间距、radius-md、悬停/焦点用交互底色 token）渲染，不改变共享菜单的键盘逻辑。
- 面板标题「会话清扫」，页签「分析详情」/「全部会话」，右上角 ✕ 或 Escape 关闭，点遮罩也关闭。

「分析详情」的内容顺序：

1. 元信息包括会话标题（缺失时显示完整会话 ID）、范围徽标（`当前会话` / `其他会话`）、工作区、规则来源、策略、模型来源及用量。模型不可用时标明原因，深度策略降级时另行显示 `strategyNote`。
2. 结论条：`建议清理 N 项`、可释放字节、「待定 M 项」、「建议保留 K 项」。
3. 存在时间近似条目时显示黄色横幅，写明条数及「选中建议清理」会一并选中。
4. 文件列表按 `purge → unsure → keep` 分组；每行有勾选框、路径（近似项前置「时间近似」徽章）、大小、判定徽标、理由与「（规则判断）/（模型判断）」。默认全不勾。
5. 只读「模型建议」多行文本框。模型降级时显示原因及规则结果。
6. 操作行：「选中建议清理（N）」（N 是全部 purge 项，含近似；旁边另标「含 N 条时间近似」）、「取消勾选」、已选数量与字节、近似已选提示、「清理所选」。
7. 底部固定说明「分析结果不写入任何会话上下文；清理只进回收站。」和低对比度链接「交由被分析会话自行处理...」；点击先打开插件内确认框（见 §4.3），不会直接发送。

- 运行中显示阶段、已用秒数和「取消」；已取消/失败面板停在对应结论并提供「重新分析」；自动分析关闭且无任务时显示「分析本会话」；结果为空时显示「这个会话没有需要清点的产物。」。关闭「打开面板时自动分析」只抑制标题栏打开面板时的自动启动，`分析本会话`、侧边栏「分析会话文件」与「全部会话」每行的「分析」是显式动作，仍会启动并调用模型；面板每次打开读一次 `/preferences`（打开时清掉缓存值，标题栏入口等这次读取完成再决定是否自动启动；侧边栏显式点击不等偏好读取，直接启动所点会话一次）。
- 自动分析只在每次真正打开面板时按偏好启动一次；`openPanel` / `openPanelForSession` 每次分配新的 opening id，关闭再开、标题栏重开或侧边栏显式点击会重置旧目标、结果和勾选。侧边栏入口只对点击的 `sessionId` 启动一次 `/analyze` 并直接进入分析详情，不受 autoAnalyze=false 或偏好晚到影响；标题、工作区、重新分析和清理都绑定这个目标。面板记录的 `currentSessionId` 是打开时宿主的真实当前会话（侧边栏入口来自 `useSessions` 的 mainView 行，标题栏入口来自会话级 `sessionId`），徽标用它区分「当前会话 / 其他会话」，不会把所点的其他会话当成当前；没有当前会话时仍可分析。切回「分析详情」、偏好晚到或当前会话分析已完成都不会重启自动分析或覆盖显式选择。每次 `startAnalysis` 递增一个运行代次：`/analyze` 启动响应、轮询、取消后的回读、清理后的 `/analysis` 刷新都核对代次，过期回调不更新结果、勾选或底部提示；清理请求仍使用触发时捕获的 `analysisId` + 结果 `digest`。
- 「全部会话」支持按归档范围筛选，并在该范围内按标题、工作区路径或会话 ID 搜索。宿主按最后活跃倒序返回最多 100 条匹配结果，计数显示匹配总数。客户端可按最后活跃、创建时间、标题、工作区名或工作区路径切换升降序；「分析」指向所选行，会话缺少工作区路径或已有任务运行时禁用。
- 清理使用插件自己的主题化模态确认框（`role="alertdialog"`、`aria-modal="true"`，不再调用 `window.confirm`）：默认焦点在「取消」，取消/Esc/点遮罩/空 Enter 都不调用 `/purge`，Tab / Shift+Tab 在确认框内循环；显示选中文件数、格式化字节与时间近似条数（沿用「其中 N 条是时间近似」）。确认绑定打开代次、目标、分析运行代次、`analysisId`、`digest` 与选择指纹，提交前任意变化使旧确认失效；提交期间按钮禁用并显示「处理中…」防止重复 `/purge`，完成后与失败后正确释放锁。每次打开确认框实时读取宿主 `GET /retention?policyOnly=1` 生成保留策略说明（`maxDays>0` 显示准确天数，`maxBytes>0` 显示准确容量，0 时省略对应限制，说明容量超限从最旧批次整批清除且最新一批始终保留；读取失败时不承诺具体天数/容量并提示查看设置）。

### 设置页

- 注册在 `settings.section`（id `dsh-session-tidy`，order 36，label「会话清扫」）与 `settings.section.icon`。顶部是唯一的 `h2` 标题「会话清扫」（16px、600、左对齐），下方 6px 是两行说明，再到「分析」分组隔 14px。
- 分组「分析」：`打开面板时自动分析` 开关、`深度分析策略（读取会话内容）` 开关及其就近确认区、`分析模型` 两个单选项（`跟随当前会话（默认）` / `固定模型`）。固定模型在模型目录可用且非空时显示 provider/model 下拉，否则退化为手填文本框；目录不可用时显示警告，固定模型仍可手填。
- 分组「回收站」：`repeat(auto-fit, minmax(min(240px, 100%), 1fr))` 两列自适应网格，每项各有独立启用开关、数字输入和下方提示（停用时说明在输入框下方）；底部依次是就近确认区、回收站统计和「重新读取」「打开回收站文件夹」。存在异常时，提示打开文件夹，按发生时间和回执中的相对路径定位批次，只读核对两份文件的大小与内容，确认前保留文件和记录。数字输入区使用 `flex: 0 0 auto` 自然撑高。
- 改动即保存：开关/单选/下拉立即写；数字与手填 provider/model 停输 800ms 或失焦后写；合法但无需确认的待保存输入在离开设置页时立即写，敏感值不会未经确认写入。写入串行排队；在途保存时重新打开设置页会先等队列。
- 输入校验：保留天数为 1..3650 的整数，容量上限为 1..9536743 MB 的整数（后端上限 10^13 字节）；0、负数、空白、不完整值不写，只在行内提示，停用限制必须用开关。已有配置的 `trash.maxDays` / `maxBytes` 为 0 时按「不限」读取并显示为开关关闭；重新打开恢复本次页面会话里上一次的有效正值，否则默认 30 天 / 1024 MB。已有配置里非整 MB 的容量上限按精确字节保留，编辑另一项不会改写它。
- 敏感确认（页内 `role=alertdialog`，不是 `window.confirm`）：开启深度分析策略；打开或收紧保留天数/容量限制；撤销导致的收紧同样先确认。确认区紧挨触发行出现并自动滚入视口，上下留滚动边距；取消恢复原值且不写。关闭深度策略、关闭限制、放宽限制及其他普通修改直接保存。
- 保存成功后底部 sticky 通知显示具体变化（如「保留天数：30 天 → 14 天」）以及「撤销」「关闭」；8 秒后消失，悬停暂停，不同项各自保留，同一项只有最新一条可撤销。改动行高亮约 2 秒后淡出。失败显示原因与「重试」，不出现已保存提示。

## 3. 基线、清单与回收站

### 3.1 基线

- 宿主在 `session/event` 收到 `turn/start` 时，对每个会话在本进程内只尝试一次（`captured` Set）。基线路径已有条目就跳过扫描，包括损坏的 JSON、JSON `null` 和悬空链接。路径尚无条目时，在当前轮工具写入前调用 `captureBaseline(root)`，先在同目录独占写入并同步唯一临时文件，再用硬链接原子发布 `DSH_HOME/session-tidy/baselines/<sessionId>.json`。并发创建以先发布者为准，临时写入失败仍可重试。文件内容含 `capturedAt`、`root`、`fileCount`、`truncated`、`files`（键为工作区相对路径，值为 `[size, Math.round(mtimeMs)]`）与 `sessionId`。
- 遍历默认 `maxEntries: 200000`、`budgetMs: 20000`；`rawConfig` 可覆盖这两个值。达到任一上限即 `truncated: true`。遍历不跟随符号链接；跳过真实路径离开根目录的目录联接（Windows junction）；每 512 个文件 `setImmediate` 让出事件循环。
- 跳过的目录：`node_modules`、`bower_components`、`.git`、`.hg`、`.svn`、`.pnpm`、`.yarn`、`.venv`、`venv`、`__pycache__`、`.mypy_cache`、`.pytest_cache`、`.ruff_cache`、`.next`、`.nuxt`、`.svelte-kit`、`.turbo`、`.parcel-cache`、`.cache`、`.gradle`、`.idea`、`.vscode`、`$RECYCLE.BIN`、`System Volume Information`。跳过的文件：`.DS_Store`、`Thumbs.db`、`desktop.ini`，后缀 `.tmp`、`.temp`、`.swp`、`.swo`，前缀 `~$`。

### 3.2 面板候选与时间近似

- `collectCandidates(ctx, { sessionId, maxEntries, budgetMs })`：工作区根按 live `session.header.cwd` → 基线里的 `root` → `workspaceRegistry` 中该会话的目录解析；会话起点取 live 的 `header.createdAt` 或 `createdAt`（毫秒数或可解析的日期字符串）。
- 没有基线：起点可解析时列出 `mtime + 2000 >= 起点` 的全部文件，全部 `approx: true`；起点未知时没有候选。
- 有基线：`diffSnapshots` 的 added + modified 为非近似；若 `capturedAt - 起点 > 5 分钟`（`LATE_BASELINE_MS`），把修改时间落在 `[起点 - 2s, capturedAt + 2s]` 且未出现过的文件补进来，标 `approx: true`。（工具的阈值为 60 秒，见 §3.3。）
- 候选按路径排序；`truncated = rows.length > 4000 || scan.truncated`，`visible = rows.slice(0, 4000)`；然后 `readRules(root)` 并为每条执行 `classifyByRule`。结果返回 `root`、`rules: {source,file,keep,purge}`（keep/purge 是条数）、`startedAt`、`baselineAt`、`approximate`、`truncated`、`entries`。
- 条目字段：`id`（`i1` 起）、`path`（相对路径）、`size`、`mtimeMs`、`approx`、`verdict`（`purge`/`keep`/`unsure`）、`reason`、`by`（`rule`/`model`）。当 `truncated === true` 时，面板在结论条下方、可滚动列表之外的固定区域显示「清单可能不全」及原因（候选超过 4000 条或扫描预算耗尽）；`cleanup_files mode: "list"` 也在文本中警告。

### 3.3 `cleanup_files` 工具

- 通过 `ctx.inject(['tools'])` 注册；参数：`mode`（`list` 默认 / `purge` / `restore` / `trash`）、`paths`（字符串数组）、`sessionId`（可省略，默认取调用它的会话）。工具自己的 `plan()` 与面板分析是两套相近但独立的取清单实现。
- `plan` 的起点优先取会话 header 的 `createdAt` / `startedAt` / `time` 或会话对象的 `createdAt`，取不到再看 `DSH_HOME/sessions/<slug>/<sessionId>/` 目录的 birthtime（不足则 ctime）。有基线且比起点晚 **60 秒**以上时补时间近似；没有基线时按起点之后的 mtime 列近似项。列表文本会打印 created / changed / before-snapshot 计数、`+` / `~` / `?` 行、各段最多 200 条、总数超过 400 的截断说明，以及 `warning: the walk hit its budget; this list may be incomplete`。
- `list`：返回上述文本。
- `purge`：只接受本次 `plan` 列出的路径（added + modified + approximate）；未知路径写 `refused`，全部未命中则不移任何文件。仅已生成确认清单时调用 `sweepTrash()`。输出移入数量、字节数、安全相对路径及 refused/failed，清退受阻单独报告。清单待核实时提示先核对两份可能不完整的文件。其路径校验依据是当场 `plan`，没有 `analysisId` / `digest`。
- `restore`：`paths` 必填；调用 `restoreFromTrash({ root, paths })`，输出已恢复的原相对路径与目标相对路径，以及 failed 原因。
- `trash`：输出当前策略、正常批次及容量、异常项及其中待核实的数量、计入容量上限的有效批次及容量，以及最近一次清退受阻状态。统计不可读时显示读取失败。
- 不使用 `rm` / `Remove-Item` / `git clean`。传入未知 `mode` 时实际会落到 `list` 分支（实现细节）。

### 3.4 回收站

- 数据目录由 `DSH_HOME` 决定，默认是 `~/.dsh`；插件数据在 `<DSH_HOME>/session-tidy/`：`baselines/`、`trash/`、`config.json`。启动时仅处理当前插件数据目录。批次目录 `<trash>/<batch>/files/<相对路径>` 加 `manifest.json`（`version: 1`、`id`、`createdAt`、`sequence`、`sessionId`、`root`、`note`、`bytes`、`files: [{path, size}]`）。批次目录通过独占创建预留，遇到同名时重试。`createdAt` 相同时按 `sequence` 从大到小排序，同序号再按批次 ID 倒序排列。序号由各宿主进程独立递增，同一进程内可区分同毫秒批次的先后，跨进程或重启前后的真实创建顺序无法由序号保证。
- `moveToTrash`：校验规范相对路径及工作区、回收站路径的逐级目录，拒绝链接、越界和非普通文件。路径不存在时写入 `failed`。POSIX 支持普通文件名中的冒号，仍拒绝盘符路径。独占预留目标名后用 `renameSync` 保留相对路径；仅明确的 `EXDEV` 进入跨磁盘复制流程，分块复制（64 KiB 有界内存）、在关闭可写句柄前同步、尽可能保留时间戳并恢复源文件权限（权限设置失败时中止复制；移入尝试清理插件私有半成品，恢复保留工作区目标供核对）、校验目标副本大小/SHA-256/文件身份并确认源文件未变，再将副本身份追加写入 `.copies-<token>.jsonl` 持久化后才移除源文件。Windows 上只读文件跨盘移入/恢复前直接失败，不修改源文件权限。搬完清理空掉的工作区父目录（到根为止）。已移动的条目始终通过 `moved` 返回。清单待核实时返回 `manifest: null`、`pending: true` 和批次 ID。
- 移入和恢复先在批次内独占写入唯一临时文件并同步，再用无覆盖硬链接原子发布 `operation.json`，回读校验通过才转移文件。硬链接不可用时，移入和恢复均在文件转移前失败。跨盘复制成功的副本身份按行追加并同步到同批次唯一的 `.copies-<token>.jsonl`，批量操作不再逐项重写 `operation.json`（累计写入量为 O(n)）。多个正式记录或异常 `.copies-*` 文件会隔离该批次并发出脱敏告警。重启时，仅有临时名的记录不能授权转移。截断记录可清理，完整但无法校验的记录连同同批次暂存文件保留。有两个名称时，只有确认两者指向同一个有效记录才移除临时名。记录绑定工作区和批次目录身份，保存原始清单及其身份或预期的首次发布状态、候选条目、实际恢复目标名和源文件身份（设备、inode、时间、大小、SHA-256）。预写失败时逐项报告，文件留在原处。v1 清单经同目录唯一临时文件独占写入并 `fsync`，首次通过独占硬链接原子发布，替换时通过 `rename` 发布。支持打开目录的平台还同步目录项。Windows 上同步文件内容，Node 无法打开目录进行同步，因此断电后的目录项持久性由文件系统决定。
- 清单发布失败时立即重新对账。宿主启动时执行对账，每轮清扫前也执行。只有在清单仍处于记录的原始或预期状态，且每条转移都能凭源、目标和文件身份确认已完成或未开始时，才发布或确认清单，先移除 `operation.json` 再移除 `.copies-<token>.jsonl`。若崩溃发生在移除 `operation.json` 与 `.copies-<token>.jsonl` 之间，启动对账会核对孤立副本记录与当前清单及磁盘文件身份，全部吻合后才清理该记录（并在恢复清空批次时移除空批次）。对账只修正元数据，不补做文件转移。双存、双失、文件变化、链接、访问失败、截断或异常记录都会保留现有副本和记录，并以批次数脱敏告警。操作条目内出现 `copy` 字段时按异常记录隔离，跨盘副本身份仅从 `.copies-<token>.jsonl` 读取。待核实批次排除在清退之外，原路径和计划恢复目标均阻止冲突操作。记录损坏、不可读或有多份时，通过校验的清单，或与批次及工作区目录身份吻合的记录，只用于辨认工作区。已更新的清单可能缺少已恢复的原路径和重名目标，因此暂停可辨认工作区内的移入和恢复，其他工作区可继续操作。完全无法定位时，保留批次和脱敏告警，允许新移入，也允许从能确认较新的批次恢复。恢复请求若只能匹配可能更旧或无法排序的批次，则暂停该请求，以免取回较旧的同名文件。目标占位创建后、重命名前崩溃会留下源文件和零字节占位。对账按双存保留两者和记录，不自动移除占位或撤销操作。缺少操作记录的异常批次也受清退校验保护。
- 文件转移、对账和清扫共用回收站目录内的进程占用标记。进程先发布唯一标记再检查其他持有者，遇到活跃或无法确认退出的进程时返回或跳过。确认持有者已退出后可跳过残留标记。常规只读列表仍只读取已发布的清单。
- 清理路径只进回收站，不直接删除。`analyzer.purge` 校验分析仍有效且 `state === 'done'`、`digest` 与当前清单一致、所选路径都在 `entries` 中。面板扫描用同一次高精度 stat 生成清单元数据和文件身份（设备、inode、大小、纳秒级时间等）。身份仅绑定在宿主内存中的分析任务，扫描不读取候选内容，也不向模型、HTTP 响应或持久基线写入身份。
- 移动前核对全部所选且符合路径命名策略的文件身份，命名不合规则逐项报告拒绝。最终整批身份复核紧贴在首个实际转移系统调用前执行（先核对同批其余已选文件，最后核对即将移动的首项）。预检无法确认任一所选文件身份，或在首次实际转移前发现身份已变化时，整批返回 409，零移动。未选文件不参与校验。若在首个转移已发生后的后续条目检测到身份变化，立即停止继续移动剩余文件，保留已移入回执与待核实日志，并逐项回报未移动文件。此后的真实 I/O 失败逐项报告，保留已确认的移动回执和待核实状态。清理只从清单移除 `moved` 中的实际入站条目，按剩余清单重算 `counts`、`approximate` 和 `digest`。
- 同盘重命名完成后再次核对目标身份；跨盘复制完成并登记副本后，核对副本和源文件身份，再移除源文件。若复核失败，保留日志和已有回执，停止后续转移并标记待核实。Node 按路径执行重命名或移除，最终整批复核期间或最后一次核对与系统调用之间仍可能有外部进程改动路径，这属于按路径系统调用的平台固有限制，批次在此类并发下无法保证原子性。
- 保留默认 `maxDays: 30`、`maxBytes: 1073741824`（1 GiB）；0 表示关闭对应限制。`readRetention` 每次清扫都重读 `config.json`。`sweepTrash` 先核对清单和磁盘内容，再从完整且非空的批次中保护最新一批。其余合格批次按年龄、容量从旧到新清退。空批次和异常批次保留，也不计入容量限制。列表、统计、恢复、清扫和对账共用 v1 清单校验。清单须与实际批次目录名相符，包含标准 ISO 时间、正整数序号、会话 ID、备注、规范的绝对工作区路径和以 `/` 分隔的唯一相对路径。每项大小和总字节数须为安全整数，`bytes` 须等于各项大小之和。格式异常的批次隔离保留。登记总量 `remainingBytes` 汇总有效清单的字节数。`remainingEligibleBytes` 统计剩余合格批次。每次删除前重新核对清单和磁盘，按检查过的路径移除文件和空目录。清退是非事务操作。遇到错误即停止本轮清扫，保留残余副本并尽可能保留原清单。随后重新读取并核验剩余批次，仍完整的批次计入 `remainingEligibleBytes`。部分删除后留下的副本仍可按原清单恢复，缺失副本会阻止该批次再次自动清退。`failed` 报告未完成的批次和实际释放的字节数，`freed` 包含部分清退已释放的字节。启动日志和清理工具只提示未完成的批次数，清理工具同时保留本次移入回执。
- 清扫触发点：插件启动约 3 秒后的定时器，以及 `cleanup_files` 的 `purge` 生成已确认清单之后。面板 `/purge`、读统计及保存设置均不触发清退。
- 首次读取时配置不存在，或合法配置没有 `trash` 段，沿用默认值。显式 `trash` 必须同时提供整数 `maxDays` 0..3650 和 `maxBytes` 0..1e13。已有配置读取失败（含链接或读取时消失）、解析失败或策略无效时，自动清退暂停，当轮不清退旧批次。对账、移入与恢复继续运行。修复后由原触发点重读策略。
- `writeRetention` 采用相同的整数范围，只合并 `trash` 段并保留其他段与未知键，经临时文件加 rename 写入。保留策略和偏好写入遇到损坏、不可读的配置或无效的 `trash` 段时拒绝覆盖。
- `restoreFromTrash({ root, paths })`：只考虑 `root` 与当前根相同（win32 忽略大小写）的批次，按批次新到旧查找；`paths` 的每一项匹配 manifest 里同路径或该目录前缀下的文件。逐级校验源和目标目录，原位已有同名文件时用 `freeTarget` 生成 `名字 (restored N).扩展名`（N 从 1 到 999），**不覆盖**。恢复与移入共用 `moveFile`：同盘优先 `renameSync`，仅明确 `EXDEV` 时执行分块复制、同步前保持可写、应用最终权限、校验副本身份与源文件未变并追加持久化 `.copies-<token>.jsonl` 后才移除回收站源文件。找不到批次或文件也进入 `failed`。连续命中同一批次的请求合并记录，只移除确认已恢复的条目并重算字节数，保留缺失副本的记录。批次清空后仅在磁盘核对通过时移除目录。没有 HTTP 路由，也没有界面恢复按钮，只能经 `cleanup_files mode: "restore"`。面板收到 `pending: true` 时以警告显示实际移入数（零移入时明确提示待核实、不显示「已移入回收站：0 个文件」）及「回收站清单待核实」。面板先校验回执逐项覆盖本次请求、各项唯一及摘要和字节数等字段，再应用实际移入结果；回执无效时保留原清单及勾选，提示先核对文件。

### 3.5 安全边界

- 面板清理只清本次分析清单内路径，并校验 `analysisId` 与 digest；工具清理只清当场清单内路径。
- `resolveInside` 拒绝绝对路径、盘符、空路径、`..` 越界、父级符号链接/解析出根的目录；`captureBaseline` 与 `moveToTrash` 都拒绝链接；依赖库、VCS 目录和忽略文件不进基线。
- 扫描有入口数与时间预算；超预算会置 `truncated: true`，面板与 `cleanup_files mode: "list"` 均会展示「清单可能不全」警告。

## 4. 配置与规则

### 4.1 `config.json`

文件位置 `DSH_HOME/session-tidy/config.json`（设置页底部也会显示实际路径）。完整示例：

```json
{
  "panel": { "autoAnalyze": true },
  "analysis": {
    "modelMode": "follow",
    "provider": null,
    "model": null,
    "strategy": "basic"
  },
  "trash": { "maxDays": 30, "maxBytes": 1073741824 }
}
```

- 默认值：`autoAnalyze: true`、`modelMode: 'follow'`、`provider/model: null`、`strategy: 'basic'`；`trash` 默认 30 天 / 1 GiB。
- 取值：`modelMode` 只接受 `follow` / `fixed`，`fixed` 必须同时有非空 `provider` 与 `model`（各不超过 200 字符）；`strategy` 只接受 `basic` / `deep`；`autoAnalyze` 必须是布尔值。`writePreferences` 非法输入抛 `TypeError` / `RangeError`，路由转 400 且文件不变；`readPreferences` 对每个字段独立回退默认值，缺失/坏文件也回退默认值。
- `writePreferences` 只合并 `panel.autoAnalyze` 与 `analysis.{modelMode,provider,model,strategy}`，保留 `trash` 与未知键；`writeRetention` 只合并 `trash`，保留 `panel` / `analysis`；两者都走 `<file>.tmp` + rename。配置改动在下一次分析/面板打开/清扫时生效，不需要重载。

### 4.2 `.dsh/cleanup.json` 与 `classifyByRule`（面板真实路径）

工作区规则文件示例：

```json
{
  "version": 1,
  "keep": ["projects/**", "AGENTS.md"],
  "purge": ["_tmp/**", "**/*.log", "**/__pycache__/**"],
  "note": "相对工作区根、正斜杠；keep 优先于 purge；都没命中的算待定"
}
```

- `readRules(root)` 只读 `<root>/.dsh/cleanup.json`，只取 `keep` / `purge` 数组里的非空字符串；文件缺失或解析失败返回 `{ source: 'structural', keep: [], purge: [] }`。`version` 与 `note` 代码不读取。
- `matchGlob`：相对工作区根，pattern 与路径中的反斜杠都归一为 `/`；`*` 与 `?` 不跨目录段；`**` 只有作为完整段时才匹配零个或多个完整目录段（`a/**/b` 匹配 `a/b`、`a/x/b`、`a/x/y/b`，不匹配 `a/xb`；`**/x` 匹配 `x`、`nested/x`，不匹配 `ax`；`dir/**` 与 `**` 同一规则）；`**` 出现在段内时只按段内 `*` 处理、不得跨 `/`；其余正则元字符按字面转义（如 `[ab].txt` 只匹配字面名）；非法或空 pattern 返回 `false` 不抛错；整串锚定；Windows 下忽略大小写，其他平台区分。
- `classifyByRule(relative, size, rules)` 按顺序命中即停（`size` 未使用）：
  1. `rules.keep` 任一 glob 命中 → `keep`；
  2. `rules.purge` 任一 glob 命中 → `purge`；
  3. 路径的**父目录段**（不含文件名）命中 `SCRATCH_SEGMENTS`：`_tmp`、`tmp`、`temp`、`.tmp`、`cache`、`.cache`、`build`、`dist`、`out`、`target`、`__pycache__`、`node_modules` → `purge`；
  4. 文件名/路径以 `.log`、`.bak`、`.tmp`、`.temp`、`.swp`、`.dmp` 结尾 → `purge`；
  5. 路径是**根目录**文件（不含 `/`），且文件名精确匹配显式长期文档名单：`README` / `LICENSE` / `CHANGELOG` / `DECISIONS`（可带空扩展名或允许的 `.md` / `.txt` / `.rst`）、`AGENT.md`、`AGENTS.md`、`package.json` → `keep`。不区分大小写，但子目录（如 `docs/README.md`、`sub/LICENSE`）、无边界子串或名称变体（如 `myreadme.txt`、`readme-notes.md`、`license-server.js`、`package.json.bak`、`CHANGELOG-old.txt`、`agents.mdx`）不会命中本条；
  6. 否则 `unsure`。
- 面板结果里的规则来源：`rules.source === 'cleanup.json'` 时显示 `.dsh/cleanup.json`，否则显示「结构信号」。后者实际也只是上面第 3–5 步的固定名称启发式，不是 git 结构信号。
- **这是面板/宿主分析真正执行的规则**：它不读 `AGENTS.md` / `CLAUDE.md`，不看 git 跟踪状态或 `.gitignore`，不看本轮是否 present、是否被 read/grep 引用，也不会把确认过的规则追加回 `.dsh/cleanup.json`。

### 4.3 发送给会话的 SOP（底部链接与发送前确认）

`src/client/constants.js` 的 `SOP` 常量只在用户在确认框里点「确认发送」时使用：`remote.session.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: SOP }] })`。它是一条普通 user 消息，会进入**被分析会话**的上下文与日志；mode `queue` 让它在当前回合结束后处理。

每次点击底部「交由被分析会话自行处理...」只打开插件内的确认框（`role="alertdialog"`、`aria-modal="true"`、z-index 高于面板遮罩；卡片复用 `--dsw-alias-*` / `--dsw-radius-*` / `--dsw-elevation-*` / `--dsw-mask-blur` 主题 token），不会调用 `remote.session.prompt`。确认框显示标题「发送到被分析会话？」、目标标题（能解析到时）、完整 Session ID（不截断，允许 `overflowWrap:anywhere`）、「当前会话 / 其他会话」徽章，并明确说明：确认后会把清理流程（SOP）作为一条用户消息发送到该会话，写入它的会话历史与上下文，可能影响后续回复；清理文件仍需在该会话里另行确认，这里不删除、移动或清理任何文件。

- **默认焦点与键盘**：默认焦点在「取消」（`autoFocus` 加打开 effect 里的 `focus()` 兜底），发送动作只有明确写着「确认发送」的按钮。确认框不是表单，也没有把 Enter 映射成发送的处理器，所以默认按 Enter 只会激活「取消」。Tab / Shift+Tab 只在两个按钮间循环（`preventDefault` 加 `focus()`）；在确认框内按 Esc（或窗口级 Esc）只关闭确认框并把焦点还给底部入口，下一次 Esc 才关面板。确认框因任何原因关闭，焦点都回到入口。
- **取消 / Esc / 点遮罩**：都只关闭确认框，不发送消息；原面板及其分析结果保留。确认框遮罩和卡片的 `onMouseDown` 都会 `stopPropagation()`，且遮罩只在 `event.target === event.currentTarget` 时关闭，不会穿透到后面的面板遮罩。
- **只对展示的目标发送一次**：打开确认框时记录 `{ id, opening, sessionId, title, scope, runId, jobKey }`。点击「确认发送」时重新核对 `panelState.open`、`panelState.opening`、实时目标 Session ID、`run.current` 与 `handoffJobKeyRef`（`analysisId + state + result.digest + 各条目 path:verdict`）。`handoffSendingRef` 以确认框 id 作为单次发送锁：重复点击或重放旧点击处理器不会再次 `prompt`；「发送中…」期间两个按钮禁用、Esc 和遮罩暂不关闭，等唯一一次发送结算后自动关闭确认框并显示结果。点击确认并调用 `prompt` 后进入「已提交等待回执」状态：`handoffSending` 让同一打开代次、同一目标、同一 `run` 的确认框在分析指纹变化（例如轮询把 `running` 更新为 `done`、结果清单刷新）时仍保持有效并显示「发送中…」，不触发失效清理；单次锁保持不变，回执到达后按其成功/失败关闭确认框并反馈。
- **失效（只针对尚未提交的确认）**：`startAnalysis`、关闭/重开面板、切换目标或显式分析另一个会话都会 `clearHandoff()`；尚未点「确认发送」时，轮询或清理刷新使分析指纹变化（如运行中变为完成、结果清单变化）会使旧确认框自动消失并提示「之前的确认已失效；没有发送任何消息」，旧处理器再被调用也会被实时校验拒绝。已点击「确认发送」之后，分析指纹变化不再使确认失效；实际已提交的消息不会因轮询完成被报成「没有发送任何消息」（失效 effect 检测到 `handoffSendingRef.current === handoff.id` 时直接返回，由回执结算或在关闭时由生命周期 effect 清理）。切换目标或关闭/重开面板仍会丢弃旧面板的确认框；迟到回执以 `run.current !== attemptRun` 拒绝旧面板的成功/失败提示，并用 `handoffRef` / `handoffSendingRef` 的确认框 id 防止旧回执清除新确认框的发送锁、禁用态或覆盖新面板提示。失效后的未提交确认必须重新点击入口并再次确认。每次真正的发送都使用新的 `requestId`。
- **无通道 / 无目标**：点击入口时若 `sessionId` 为空，或 `remote.session.prompt` 不可用，不会打开确认框，而是在面板底部用 danger 文案说明原因并明确没有发送；点击确认时还会再次校验通道与目标。
- **失败重试**：`prompt` 抛错或返回 `{ ok:false }` 时关闭确认框、保留面板，并在底部显示「投递失败：…。需要重试请重新点击入口并再次确认。」；不会自动重试，也不会把失败显示成成功。`test/client.test.js` 用注入假 `prompt` 的最小 React 运行时验证这些路径，不产生真实消息或清理。

当前 SOP 的步骤：

1. 取清单（命中即停）：`cleanup_files` 的 `mode: "list"` → 没有它时退回 `session_files` 的 `mode: "list"` 并说明 → 两者都没有时退回 `git status --porcelain` 加按会话开始时间筛选，并注明这是降级方案。
2. 找规则（命中即停）：工作区根的 `.dsh/cleanup.json` → 没有该文件时读工作区根的 `AGENTS.md` / `CLAUDE.md` 中讲「文件落点」「产物治理」「目录契约」的段落 → 都没有才按结构信号，并注明「本工作区没有显式规则」。结果表头要写规则来源。
3. 逐项给结论：保留 / 清理 / 待定 + 一句理由；拿不准的一律待定；前缀 `?` 的条目是时间近似，要单独说明。
4. 先出表不动手：路径 / 新建还是改动 / 大小 / 判定 / 理由，末尾写合计大小与预计可释放量。
5. 用户确认后才用 `cleanup_files` 的 `mode: "purge"`（没有该工具时用 `session_files` 的 purge），`paths` 只传第 1 步列出的路径；禁止 `rm` / `Remove-Item` / `git clean`；清错了用 `cleanup_files` 的 `mode: "restore"` 放回。

清单为空时报告没有需要清理的产物。SOP 的 AGENTS.md / CLAUDE.md / git 回退由会话助手执行，`classifyByRule` 的判定范围见 §4.2。

| 维度 | 面板分析（宿主 `runAnalysis`） | 底部链接发送的 SOP |
|---|---|---|
| 执行者 | 宿主进程直调模型 | 被分析的会话助手在自己上下文里执行 |
| 清单 | `collectCandidates` 的基线 diff + 5 分钟晚基线阈值 | 会话按 SOP 调 `cleanup_files`（60 秒晚基线阈值见 §3.3）或回退工具 |
| 规则 | 只跑 `readRules` + `classifyByRule` | SOP 要求 `.dsh/cleanup.json` → `AGENTS.md`/`CLAUDE.md` → 结构信号 |
| 模型 | 只复核 `unsure` 前 200 条，合成 `sessionId: cleanup-review` | 由会话自己的模型和上下文判断 |
| 是否进会话 | 不 append、不 inject，不进会话上下文 | 作为一条 user 消息进入该会话 |
| 确认 | 插件内清理确认框，`/purge` 校验 `analysisId` 与 `digest` | 底部入口 → 插件内确认框（「确认发送」）→ 会话里再确认后才调 purge |
| 规则沉淀 | 无 | 当前 SOP 无 |
| 近似项 | 徽章 + 横幅；「选中建议清理」会一并选中并提示；确认框单列条数 | SOP 要求说明 `?`；由会话助手列给用户核对 |
| 恢复 | 面板无恢复 UI | SOP 要求用 `cleanup_files mode: "restore"` |

## 5. 模型与深摘录

### 5.1 模型目录与选择

- `readModelCatalog(llm)`：没有 `llm.listProviders` 返回 `{ available: false, error, providers: [] }`；对每个 provider 调用 `llm.listModels(id)`（可能是 Promise），逐个 try/catch，出错只在该 provider 上记 `error`，不拖垮整个目录；返回 `{ available: true, providers: [{ id, name, models: [{id,name}], error? }] }`。
- `follow`（默认）：每次分析重新解析。先 `ctx.get('agents').get(sessionId).model.current()`（活会话自己的模型），可用则 `source: 'session'`（面板写「跟随本会话」）；否则 `ctx.get('agentDefaultModel').currentSelection()`，`source: 'default'`（面板写「跟随默认」）；都没有返回错误「没有可用模型：请在设置里选一个默认模型」。
- `fixed`：使用设置里那一对 provider/model，空值直接报错；再 `checkFixedRoute(llm, provider, model)`：能读到 provider 列表且 id 不在其中 → 不可用；`llm.isModelInCatalog(id, model)` 明确返回 `false` → 不可用（模型下线）；读取目录本身抛错不当作不存在，仍尝试调用。固定模型不可用时不会静默改用默认模型，`model` 保留配置值、`modelError` 给出原因，并跳过模型调用。

### 5.2 调用、流与解析

- `askModel` 用 `llm.prepareCall({ ...route, maxTokens: 4096 }, signal, c => c)`，然后 `call.stream({ ...call.config, messages, system: SYSTEM, sessionId: 'cleanup-review', purpose: 'cleanup-analysis', signal })`。消息只有一条 user：`[{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'session-tidy' } }]`。`sessionId` 是合成值，分析消息只交给这次模型流。调用不经过会话代理，不调用 `session.append`、`agent.inject()` 或 `followup()`，因此目标会话的历史与后续模型输入都不会新增分析消息。
- `buildPrompt` 的字段：`会话`、`工作区`、`会话起点`、`规则来源`、字段说明、JSON 数组 `entries`（`id`, `p` 相对路径, `b` 字节, `d` mtime ms, `a` 是否近似, `r` 规则初判）、可选会话摘录、整体 `note` 要求。`/analyze` 的 `note` 会追加为「用户补充说明：…」；面板没有该输入框（后端能力）。
- 提示词要求只输出 JSON：`{"items":[{"id":"<id>","verdict":"purge|keep|unsure","reason":"<short reason>"}],"note":"<overall advice>"}`，理由与 note 用请求语言。
- 流式只取一份：`text-delta` 文本累计到 `deltas`，`block-end` 的 text block 累计到 `blocks`，最后取 `deltas || blocks`，不能相加（否则会得到 `{…}{…}`，0.5.3 的教训）。`usage` chunk 累加 input/output/total tokens。
- 超时：单次模型调用 `timeoutMs` 默认 90s，另有 5s 硬截止（`Promise.race` 加 abort），保证 stream 永远不返回时也能结算；每个任务有 5 分钟看门狗（超时把任务置为 failed）；取消会 abort 并**立即**把任务置为 `cancelled`，不等待底层流。
- 解析：`parseModelJson` 去代码围栏；容忍尾逗号；依次尝试整段 JSON、首个平衡 `{...}`、逐行 JSON、数组根、包装键 `items` / `decisions` / `verdicts` / `result` / `data`、单条对象；`normalizeVerdict` 接受 `purge/keep/unsure`、中文「清理/保留/待定」及 `delete/remove/retain/ask` 别名。`applyAnswer` 只应用已知 id 与合法 verdict，覆盖 reason 并标 `by: 'model'`；有效应用 0 条算降级。第一次回答解析失败时，用更严格的提示词重试一次（`maxTokens: 6144`），两次用量相加。
- 送模型的条目只有规则初判为 `unsure` 的条目，最多前 200 条（`MAX_LLM_ENTRIES`）；超过时 `degraded` 追加「候选超过 200 条，模型只复核了前 N 条」。没有 `unsure` 条目时根本不调模型（`model` 为 null，`note` 是规则汇总，不显示「模型未复核」）。
- 降级/未复核文案：`verdictNote` 为空且有 `degraded` 时写「模型未复核：<原因>。以下判断全部来自工作区规则与结构信号。」；否则写规则汇总。模型调用和解析失败仅显示固定诊断。
- 结果缓存：`createAnalyzer` 用内存 Map 保存任务，`analysisId = randomUUID()`。任务从结束起满 30 分钟失效，读取、取消和清理时直接检查。`start()` 也会清理已过期任务。过期、插件重载或进程重启后，`/analysis` 返回 404，`/purge` 返回 409。

### 5.3 深度策略的会话摘录

- 开关值 `analysis.strategy = 'deep' | 'basic'`，默认 `basic`。每次 `createAnalyzer.start()` 读一次当前偏好（测试可传 `strategy` 覆盖）。只有存在待定条目且拿到了模型路由时才尝试深度读取。
- `readTranscript(ctx, sessionId)`：live 会话有 `deriveMessages()` 时直接取模型可见消息（`origin: 'live'`，已应用 surface/compaction 规则）；否则尝试 `ctx.get('sessionQuery').readSurface(sessionId)`，把 `user/message`、`assistant/message`、`tool/result`、`system/message`、`developer/message` 事件转成消息（`origin: 'query'`）；都没有或报错返回 null/空。读不到或没有可用消息时退回基础策略，并在 `strategyNote` 写明原因（如「深度分析：没有读到这个会话的对话内容，本次按基础策略判断。」），不会挡住分析。
- `digestTranscript(messages)` 只纳入：真实用户消息（带 `source.kind` 且不是 `'user'` 的注入内容跳过；图片/文件只留占位符）、助手可见文字与工具调用（名称 + 参数，reasoning 块不取）、工具结果（文字/图片，失败加标记）；系统、developer 消息不送。
- 单项上限：用户 4000 字、助手文字 2400 字、工具参数 800 字、工具结果 1200 字；每条助手消息最多列 6 个工具调用；超长用 `clipTranscript` 保留首尾并标「…[省略 N 字]…」。总预算 48000 字符（`DEEP_TRANSCRIPT_MAX_CHARS`），从最新消息往前装，装完再按时间顺序拼回；若最新一条本身就超过总预算仍会截断保留。返回 `{ text, included, omitted, chars, total }`。
- 结果字段：`strategy`（实际 basic/deep）、`strategyRequested`、`strategyNote`、`transcript: { origin, included, omitted, chars, total }`。面板显示「策略：深度（纳入 N 条会话消息，较早 M 条省略）」并在提示中给出 `origin`、字符数和截断说明；基础显示「策略：基础」。
- 隐私边界：基础策略不读会话内容，只送文件清单与元数据（不送文件内容）；深度策略会把会话摘录发给所选分析模型提供方，输入 token 会增加。两种策略都不把判定写回任何会话。

## 6. HTTP 路由与准入

全部挂在 `/plugins/dsh-session-tidy` 下，用 `webServer.register({ kind: 'exact', path, handler })` 精确注册：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sessions?archive=<mode>&q=<query>` | `archive` 可为 `unarchived`（默认）、`archived` 或 `all`，`q` 可省略。返回 `{ sessions, hasMore, total }`，最多 100 条 |
| POST | `/analyze` | 请求体 `{ sessionId, note? }` → 立即 `{ analysisId }`，后台运行 |
| GET | `/analysis?id=<id>` | 任务 `{ analysisId, sessionId, state, progress, modelStartedAt, modelStage, ..., result? }`；不存在 404 |
| POST | `/analysis/cancel` | 请求体 `{ analysisId }` → `{ cancelled, reason? }` |
| POST | `/purge` | 请求体 `{ analysisId, paths, digest }` → `{ manifest, moved, refused, failed, digest }`。未确认清单时 `pending: true`，零移动或待核实时 `manifest: null` |
| GET/HEAD | `/retention` | `{ policy, defaults, trash, file, sweep }`。面板用 `?policyOnly=1` 只取 `{ policy }`，跳过回收站统计 |
| POST | `/retention` | 请求体 `{ maxDays, maxBytes }` → `{ saved: true, ...同上 }` |
| GET/HEAD | `/preferences` | `{ preferences, defaults, file }` |
| POST | `/preferences` | 请求体可含 `autoAnalyze` / `modelMode` / `provider` / `model` / `strategy` → `{ saved: true, ... }` |
| GET | `/models` | 实时模型目录 `{ available, providers, error? }` |
| POST | `/reveal-trash` | 打开固定的回收站根目录，返回 `{ opened: true }` |

- 准入：每个路由先执行 `rejectionFor(req)`。有 `ctx.get('connection')?.requestRejection` 就逐请求调用；不可用或抛错时退回 `fallbackRejection(req)`：拒绝 `sec-fetch-site: cross-site`；`origin` 与 `host` 都存在且主机不同 → 403；`host` 主机名去掉端口后不是 `localhost` / `[::1]` / `127.x.x.x` → 403。**不要调用 `connection.admit()`**（`connection.authentication` 的嵌套注入在 0.3.x 可能抛错）。被拒绝时 401 回纯文本 `unauthorized`，其余回 `forbidden`，带 `cache-control: no-store`。
- `readJsonBody`：只接受 POST（405），`content-type` 必须以 `application/json` 开头（415），正文最大 64 KiB（413），解析失败 400。`sendJSON` 带 `content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`、`content-length`。处理器返回白名单诊断 `{ error }`，未知异常返回通用 500。
- `/purge` 的校验详情见 §3.4。未知、过期、未完成、digest 不符或选中文件身份已变化时返回 409，空路径或清单外路径返回 400。
- 回收站统计只读，复用清退的批次校验。异常项包含待核实项，容量只计有效批次且包括受保护的最新有效批次。根目录读取失败返回 `trash.available: false`。`sweep` 记录本进程最近一次受阻状态。自动清退在启动约 3 秒后及有已确认清单的工具 purge 后触发。HTTP purge、读取统计、保存设置均不触发清退。
- 回执中的异常原因来自诊断白名单，工具保留动作和逐项回执标签。工具与打开回收站响应不返回绝对目录。同源面板的会话列表和分析详情保留完整工作区路径，用于搜索、排序和区分同名目录。
- `/reveal-trash` 仅 POST；目标永远是 `trashRoot()`，不从请求取路径；Windows 用 `explorer.exe`（即使退出码非 0 也算成功，只有 spawn 失败才报错），macOS 用 `open`，其他用 `xdg-open`。
- `/sessions` 的数据合并：`storageDomain.get('session_projcache').table('sessions')` 提供持久化标题 / cwd / createdAt；`sessions.list()` 标记运行中；`workspaceRegistry` 提供工作区名称（工作区实体自己的标题，不是会话标题）并补缺失 cwd；基线文件存在性决定 `hasBaseline`；最后活跃时间取 `DSH_HOME/sessions/<slug>/<sessionId>/` 下最新日志文件的 mtime（兼容 `session-` 前缀），没有则用 createdAt；缺失工作区名回落为 cwd 的 basename；查询在整个归档范围内匹配标题、`cwd` 或 `sessionId`，忽略大小写及搜索词首尾空格。匹配项按最后活跃倒序后截断到 `limit`（默认 100），`total` 是截断前的匹配数，`hasMore` 表示匹配数超过上限。客户端可对结果按最后活跃、创建时间、标题、工作区名或工作区路径排序，缺失值排在最后。

## 7. 依赖与宿主服务

- 项目采用纯 ESM，零运行时 npm 依赖。宿主无需构建，客户端使用 `esbuild` 打包。`package.json` 的 `engines.dsh` 为 `>=0.4.0-rc.1 <0.5.0`。Node.js 支持范围依据官方 `@deepseek-ai/dsh` 包的 `engines.node`，为 `^24.22.3 || >=26.13.1`，即 24.x 从 24.22.3 起，或 26.13.1 及以上。
- 定时工作流 `.github/workflows/check-dsh-node-engine.yml`（每周一 UTC 02:17 定时运行，并支持手动触发）调用零依赖脚本 `scripts/check-dsh-node-engine.mjs` 查询 npm Registry 中 `@deepseek-ai/dsh` 落在 `engines.dsh` 兼容范围内的最新官方版本（排除 `0.5.x` 等范围外预览版）。退出码：`0` 表示一致，`2` 表示检测到变化（写入 Job Summary 并输出警告注释，通过 Actions 失败通知提醒），`1` 表示检测执行失败（网络/HTTP/JSON 异常、配置缺失或无兼容版本）。该任务仅做只读检测与提醒，绝不自动修改文件或升级依赖；收到变化提醒后需人工评估，并同步核对 `package.json`、`package-lock.json`、`docs/DEVELOPMENT.md` 与 `.github/workflows/ci.yml`。
- 客户端只 `require('react')`。标题栏和侧边栏会话菜单共用内联 SVG 的 SparkleIcon。归档筛选、排序方向和菜单对勾的内联 SVG 来自 DSH ui-primitives 的 Regular 图稿，名称分别为 `sliders-two-outline`、`chevrons-up-down-outline` 和 `check-outline`。参见[图标源码](../src/client/icons.js)。
- 宿主通过 `ctx.get` / `ctx.inject` 按需使用：`tools`、`webServer`、`connection`、`llm`、`sessions`、`sessionQuery`、`agents`、`agentDefaultModel`、`workspaceRegistry`、`storageDomain`（`session_projcache`）与可选 `logger`。缺服务时大多有优雅降级：没有 `llm` → 「宿主没有可用的模型服务（llm 未挂载）」；没有 `webServer` → 路由不可用并记警告；没有 `sessionQuery` 且非 live → 深度退回基础；没有 `tools` → 工具不注册。
- 浏览器端除同源 HTTP 路由外，只有底部兜底需要 `remote.session` 命名空间（`@deepseek-ai/dsh-api-session-controller`，Web 端默认装配）。没有该通道时，点击底部入口会显示不可发送的提示。
- SOP 在 `cleanup_files` 不可用时会建议第三方插件 `dsh-plugin-session-file-purge` 的 `session_files`。该工具是可选回退。
- `package.json.exports` 导出 `.`、`./client`、`./package.json`、`./locale/*.json`、`./icon`；`files` 白名单含 `dist/`、`src/`、`cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`、`CHANGELOG.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`。README 中的安装文档和截图指向 GitHub 的 `main` 分支。

## 8. 安装

### 桌面版准备

首次使用 `desktop` profile 时，先打开 DSH 桌面应用一次，让它初始化 profile。安装前，完全退出 DSH 桌面应用。确认 `dsh` 已加入当前终端的 `PATH`，再执行 `dsh plugin --profile desktop` 相关命令或修改 profile。

### 从源码链接安装

完全退出桌面版后，在源码仓库根目录用 PowerShell 或 POSIX shell 执行下列命令。仓库附带客户端产物 `dist/client.js`，修改客户端源码后用 `npm run build` 重新生成。若使用其他 profile，请将 `desktop` 替换为实际名称。

```sh
dsh plugin --profile desktop add "link:$PWD"
```

确认目标 profile 的 `package.json` 中，插件依赖 `dsh-session-tidy` 的 `link:` 指向源码仓库，`dsh.profile.bundles` 包含 `dsh-session-tidy`。插件自带的 [cordis.patch.yml](../cordis.patch.yml) 由 bundle 加载，插入 `id: session-tidy` 的宿主行。完成后启动 DSH，在插件管理中核对插件版本和启用状态，并从会话标题栏或侧边栏会话菜单打开「会话清扫」，确认面板可用。

### 源码改动后生效

- 工作区规则与插件配置会在下一次分析、打开面板或清扫时读取。
- 修改客户端源码后运行 `npm run build` 更新 `dist/client.js`。
- 修改宿主源码或更新插件版本后，退出并重启 DSH，使 profile 重新加载插件。客户端源码改动并重新构建后也可通过重启加载新产物。
- 安装、修改 profile 或 `cordis.patch.yml`、重载、重启、推送和部署须事先获得明确授权。详见 [AGENTS.md](../AGENTS.md)。

## 9. 测试

在仓库根目录运行。修改客户端源码后先运行 `npm run build`，再校验产物与源码是否一致。

```sh
npm ci
npm run check
npm run build:check
npm test
```

`npm ci` 按锁文件安装开发依赖。`npm run check` 检查客户端产物存在，并验证宿主入口能加载且导出 `name` 与 `apply`。`npm run build:check` 比对重新构建的客户端与仓库里的 bundle。`npm test` 依次运行以下 7 个文件，也可用 `node test/<文件名>.test.js` 单独执行。

| 测试文件 | 覆盖范围 |
|---|---|
| [ledger.test.js](../test/ledger.test.js) | 基线遍历、差异、时间窗口与路径边界 |
| [trash.test.js](../test/trash.test.js) | 回收站移动与恢复、清单校验、对账、保留策略及同毫秒批次排序 |
| [preferences.test.js](../test/preferences.test.js) | 偏好配置与模型目录 |
| [analyze.test.js](../test/analyze.test.js) | 文件判定、分析任务、模型调用与深度策略 |
| [plugin.test.js](../test/plugin.test.js) | 宿主工具、HTTP 路由与清理校验 |
| [client.test.js](../test/client.test.js) | 最小 React 运行时中的面板、设置与确认交互 |
| [check-dsh-node-engine.test.js](../test/check-dsh-node-engine.test.js) | DSH 与 Node.js 兼容范围检查脚本 |

涉及工作区和回收站的测试使用临时数据。

## 10. 排错

- **模型行变红 / 「模型未复核」**：查看模型行悬浮提示与结论文本中的降级原因。检查设置里的 provider/model 是否在模型目录中，超时或失败后可点「重新分析」。
- **深度策略没生效**：看 `/analysis` 结果里的 `strategyRequested`、`strategy` 与 `strategyNote`。没有待定条目、没有可用模型路由、会话读不到或没有消息时都会保持基础策略；`transcript.origin` 区分 live 与 query。
- **分析 404 / 已失效**：分析只存在宿主内存里，插件重载或超过 30 分钟后被清理；重新分析即可。取消后应立刻看到「已取消这次分析，没有改动任何文件。」，不会继续计秒。
- **保存相关**：非法/空白/不完整草稿不会写，行内有提示；「保存失败」可点「重试」。敏感修改未确认前不写；确认区出现在对应设置旁并自动滚动，取消会恢复原值。用已有配置 0 时开关显示关闭；重新打开会先确认并恢复上次正值或默认值。
- **基线/时间近似**：基线缺失或拍得晚只能用 mtime 近似；起点取不到时面板不会有近似候选。`truncated: true` 会在面板固定警示区与 `cleanup_files mode: "list"` 文本中提示「清单可能不全」。
- **回收站**：`sweepTrash` 只在启动约 3 秒后与 `cleanup_files purge` 生成已确认清单后运行；最新有效批次受保护并计入容量；移入与恢复均支持跨磁盘安全转移（Windows 只读文件在跨盘时拒绝且不改源权限）；没有界面恢复入口。回收站数据/配置在 `DSH_HOME/session-tidy/`（`DSH_HOME` 默认为 `~/.dsh`），`DSH_HOME` 会在测试或自定义环境改写目录。
- **设置页确认区/布局**：确认区紧跟设置、自动 `scrollIntoView` 并留出上下滚动边距；底部 sticky 通知不遮挡。数字输入区是 `flex: 0 0 auto`，不要再改回固定 px 基准，否则窄列/无反馈时会出现大段留白。
- **文档同步**：改动影响用户行为或发布时同步 `README.md`、本文件（涉及开发资料时）、`CHANGELOG.md` 与 `package.json` 版本号。

## 11. 已知限制

- **跨盘双向转移与多批次恢复**（`src/trash.js`）。移入和恢复共用安全转移逻辑：仅明确 `EXDEV` 时分块复制（64 KiB）、同步副本、应用权限、校验完整性与源文件未变，再追加 `.copies-<token>.jsonl` 登记副本身份后移除源文件。复制中断或移除源文件失败可能留下双份副本，批次保留待核实。Windows 上只读文件在跨盘时直接失败，不擅自修改源权限。恢复按每个路径或目录前缀匹配到最新一批即停止。请求命中的缺失副本会报错，未登记内容和缺失副本都会阻止自动清退。
- **冷会话与晚基线**（`src/analyze.js`、`src/index.js`、`src/trash.js`）。会话列表与候选扫描共享元数据回退链（活会话 → 基线 → `session_projcache` → `sessionPersistence.stat` → `workspaceRegistry.path || dir`，起点另含会话日志目录时间戳），并兼容 `session-` 前缀与裸 ID 拼写。晚基线阈值在面板与工具侧分别为 5 分钟和 60 秒；两处都检查 `capturedAt` 解析结果是否有限，工具把无效时间差返回为 `null`。可解析但结构异常的基线缺少统一校验。
- **模型重试、摘录与定时器**（`src/analyze.js`）。重试调用失败的原因会被首次回答的解析错误盖过。提供方只报输入/输出用量时，当前合并逻辑会回退到首轮用量，可能漏计重试。对象型工具参数会被转成 `[object Object]`。普通超时定时器在结算时清理，硬截止定时器调用 `unref` 后等到截止时间。看门狗也已 `unref`，取消后等分析 Promise 结算才清理。
- **客户端轮询、标题与打开回收站**（`src/client/panel/Panel.js`、`src/client/settings/SettingsPage.js`）。瞬时请求错误会停止轮询，目前没有有界重试。标题查询失败后在本次面板开启期间缓存空结果，重开会清空缓存。`openTrash` 缺少在途去重和卸载后状态更新保护。
- **非整 MB 与共享配置**（`src/client/settings/SettingsPage.js`、`src/client/settings/model.js`、`src/trash.js`、`src/preferences.js`）。旧容量按原字节保留，未编辑时失焦不会触发保存，编辑后的输入按整数 MB 校验。通知把非整 MB 显示为两位小数。两处写入分别读已有配置再合并，共用固定名 `config.json.tmp`，多进程同时写入可能发生竞争。
- **会话列表性能**（`src/analyze.js`）。`listSessionsPage` 每次请求都会扫描 `DSH_HOME/sessions` 并同步读取日志文件 mtime，扫描开销随目录增长。
- **截断与摘要**（`src/analyze.js`、`src/trash.js`）。面板已有固定截断提示；候选结果只有 `truncated`，没有 `total`、`shown`、`omitted`，也没有区分扫描预算与展示上限。当前 `digestOf` 为 32 位清单摘要，v1 回收站 manifest 未记录内容哈希。

## 12. #1 回收站批次浏览与恢复（v0.8.0 设计草案）

对应 [GitHub Issue #1](https://github.com/2x-8i11/dsh-session-tidy/issues/1)。以已发布的 0.7.0 为基线，可独立于 #2 交付，兼容 v1 回收站，零新增依赖。以下接口、交互和验收项均为拟议。

### 12.1 现状与拟议的批次语义

0.7.0 面板没有恢复入口，工具 `cleanup_files` 通过 [`restoreFromTrash`](../src/trash.js) 按工作区恢复。`matchingBatch` 对每个请求路径选最新命中批次，接受精确路径及目录前缀。例如旧批次 A 和新批次 B 都有 `out/report.txt`，用户在 A 勾选该文件，调用旧入口却会恢复 B 的版本。若传 `out`，还会恢复 B 内其他命中该前缀的文件。保留工具入口及其语义，面板使用独立的批次接口。

- 在 [`src/trash.js`](../src/trash.js) 新增 `listRestorableBatches` 和 `restoreTrashBatch`。从 `trashSummary` 提取共享的只读扫描，复用 `pendingBatches`、`readBatch`、`verifiedBatchTree`。只列清单与目录树通过校验的有效批次及文件；异常批次仅计数，`pending` 是 `abnormal` 的子集。根目录不存在或可读但为空时返回空列表；根目录不可读时返回错误。扫描禁止触发清退、对账写入或创建目录。
- `restoreTrashBatch` 在 `withTrashGuard` 内按 `batchId` 重新读取清单、核对清单 `root`、重验目录树和待核实冲突，并预检全部源和目标。仅接受非空的精确清单文件路径数组，拒绝空白、首尾空白、重复、大小写冲突、目录前缀、越界、链接、非普通文件、异常或待核实批次及冲突项。任一项失败即拒绝整批，零移动。批次失效时禁止回退到旧工具语义或其他批次。
- 预检通过后复用 `freeTarget`、`startOperation`、`runTransfer`，沿用跨盘安全转移和崩溃对账。重名自动改名；目标文件禁止覆盖。执行阶段可能部分成功，逐项报告已恢复的最终路径及失败原因，保留待核实标记。v1 无内容哈希，结构和文件身份校验无法证明内容与移入时完全相同。

### 12.2 拟议 HTTP 契约

由 [`src/index.js`](../src/index.js) 精确注册，在读取请求正文或访问回收站前逐请求执行 §6 的准入校验。

`GET /plugins/dsh-session-tidy/trash-batches` 返回 200 示例

```json
{
  "batches": [
    {
      "batchId": "batch-b",
      "createdAt": "2026-12-28T02:00:00.000Z",
      "root": "E:\\work\\demo",
      "sessionId": "session-demo",
      "bytes": 768,
      "files": [
        { "path": "out/report.txt", "size": 512 },
        { "path": "out/trace.log", "size": 256 }
      ]
    }
  ],
  "summary": { "batches": 1, "files": 2, "bytes": 768, "abnormal": 2, "pending": 1 }
}
```

`POST /plugins/dsh-session-tidy/restore` 请求示例

```json
{
  "batchId": "batch-b",
  "root": "E:\\work\\demo",
  "paths": ["out/report.txt", "out/trace.log"]
}
```

返回 200 的逐项回执示例

```json
{
  "batchId": "batch-b",
  "restored": [{ "path": "out/report.txt", "to": "out/report (restored 1).txt" }],
  "failed": [{ "path": "out/trace.log", "error": "文件转移失败" }],
  "pending": false
}
```

`root` 是供确认和批次绑定的清单工作区路径；`files[].path`、`paths[]`、回执的 `path` 和 `to` 均相对于该工作区。响应只暴露约定字段和白名单诊断，回收站物理路径、内部操作记录、文件内容和异常堆栈均脱敏。状态码沿用 §6 的正文与准入规则。

| 状态 | 含义 |
|---|---|
| 200 | 列表可读（包括空列表），或恢复已进入执行阶段并返回逐项回执 |
| 400 | JSON、字段或精确路径校验失败 |
| 401 / 403 | 未认证 / 请求未获准入 |
| 405 | 方法不支持 |
| 409 | 批次或清单根已失效、状态已变化或存在待核实冲突；预检零移动 |
| 413 / 415 | 正文超过上限 / 正文类型不支持 |
| 500 | 回收站不可读或宿主发生意外错误，返回通用诊断 |

### 12.3 拟议面板交互

```text
[分析详情] [全部会话] [回收站]
                       [刷新]  异常与待核实数量
                       ▸ 批次 B  工作区 · 时间 · 文件数 · 大小
                       ▾ 批次 A  工作区 · 时间 · 文件数 · 大小
                         [ ] 全选本批  [ ] out/report.txt
                       已选 0 个 · 0 B  [取消选择] [恢复所选]
```

- 无当前会话也可浏览。批次按创建时间倒序、默认折叠，手动刷新，区分加载、空列表和读取失败，提示异常数及其中待核实数。默认全不勾，支持单批全选，有选择时禁用其他批次勾选。实时展示已选数量与大小，「取消选择」清空勾选并解除其他批次的禁选。刷新列表（含提交后刷新）、关闭面板和重开面板时均清空选择。
- 复用主题确认框，禁用 `window.confirm`。框内显示批次工作区、时间、所选数量与大小，说明重名自动改名且禁止覆盖。打开时将焦点置于取消按钮，Tab 与 Shift+Tab 在框内循环，Esc 取消，关闭后归还焦点。确认快照绑定批次、工作区、选择及列表刷新代次，任一变化即失效。
- 确认后锁定发送，阻止连点或关闭重开导致重复提交。按全部成功、部分成功、全部失败、待核实四态显示回执，待核实优先并保留逐项结果。逐项显示已恢复文件的实际目标相对路径，含自动改名后的路径。提交后刷新列表，刷新失败也保留回执。用请求代次忽略迟到的读响应和已关闭面板的状态更新；面板重开重新读取，不重发原请求。回执丢失时提示结果未知并刷新核对，禁止自动重试。

| 客户端文件 | 职责 |
|---|---|
| [`api.js`](../src/client/api.js) | 封装同源列表与恢复请求，传递状态码和脱敏诊断 |
| [`Panel.js`](../src/client/panel/Panel.js)、[`views.js`](../src/client/panel/views.js) | 接入第三页签，分派视图和挂接确认框 |
| [`dialogs.js`](../src/client/panel/dialogs.js) | 渲染恢复确认内容，沿用键盘和焦点管理 |
| 新增 `src/client/panel/useTrash.js` | 管理读取和刷新、单批选择、确认快照、发送锁与回执 |
| 新增 `src/client/panel/trashView.js` | 直接渲染批次、文件、选择摘要、异常与回执 |
| [`icons.js`](../src/client/icons.js)、[`theme.js`](../src/client/theme.js) | 按需复用或补充内联 SVG 和宿主主题映射 |

状态流为进入页签 → 读取 → 展开并选择单批 → 生成确认快照 → 复核快照并锁定发送 → 保留回执并刷新。按最小 React 运行时约束使用直接渲染函数和自定义 hook，effect 依赖先声明。样式沿用宿主 `--dsw-alias-*`、`--dsw-radius-*`、`--dsw-elevation-*`、`--dsw-mask-blur`，禁用 `dsh-client-ui-primitives`、自定蓝色和固定 rgba 底色。

### 12.4 待验收与拆分

| 层次 | 待验证 |
|---|---|
| [`trash.test.js`](../test/trash.test.js) | v1 扫描只读，统计一致，异常仅计数，待核实为子集，不可读与空有别；同路径新旧批次精确恢复，工具语义保持；批次、根、路径、链接及待核实冲突整批预检零移动，无回退；重名、同盘与跨盘、部分失败、崩溃对账、恢复与清退互斥 |
| [`plugin.test.js`](../test/plugin.test.js) | 路由与逐请求准入、全部状态码、请求体限额、脱敏和相对回执；空列表、扫描失败、批次失效和混合非法项零移动 |
| [`client.test.js`](../test/client.test.js) | 三页签、无会话、排序折叠与刷新、异常提示、默认空选、单批选择及数量大小、主题确认和 Esc/Tab 焦点、四态回执及刷新失败、迟到响应、失效确认、发送去重、关闭重开、丢失回执无自动重试 |
| 构建与全量回归 | `npm run build`、`npm run build:check`、`npm run check`、`npm test` |
| 真实宿主 | 获授权后按本机约定重载，核验版本和运行状态；检查深浅色、窄屏、长路径、大批次、无会话、同盘和跨盘恢复、重名改名、异常及待核实统计 |

D1 提取只读扫描和批次列表 → D2 实现精确恢复并独立安全复核 → D3 接入 HTTP → D4 接入浏览和选择 → D5 接入确认、回执和刷新 → D6 独立审查、回归与实机验收 → D7 同步文档、版本和构建产物。

首版排除跨批次恢复、自选恢复目录、覆盖或强制恢复、永久删除或清空、文件预览或比较、搜索筛选和回收站格式升级。

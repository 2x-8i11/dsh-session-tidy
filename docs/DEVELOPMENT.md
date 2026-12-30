# 会话清扫开发说明

> 面向维护者。用户使用说明见 [README](../README.md)，版本变更见 [CHANGELOG.md](../CHANGELOG.md)。

## 1. 代码入口

- 业务约束、工程规范与操作授权要求见 [AGENTS.md](../AGENTS.md)。
- 客户端负责面板、设置、确认与状态展示，通过同源 HTTP 请求宿主。宿主负责扫描、候选判定、模型调用、清理校验与回收站操作，客户端按宿主回执更新清单。

### 代码地图

| 路径 | 作用 |
|---|---|
| [src/index.js](../src/index.js) | 宿主入口：导出 `name = 'session-tidy'` 与 `apply(ctx, rawConfig)`；启动时对当前插件回收站执行对账；监听 `session/event` 的 `turn/start` 拍基线；注册 `cleanup_files` 工具；注册 `/plugins/dsh-session-tidy/*` 全部 HTTP 路由（含 `GET /trash-batches`、`POST /restore` 与 `POST /trash-delete`）；统一实现逐请求准入与 `readJsonBody` 的 64 KiB 正文上限、超限 413 与有界排空；启动 3 秒后清扫回收站。 |
| [src/analyze.js](../src/analyze.js) | 候选收集、`readRules` / `matchGlob` / `classifyByRule`、模型路由（`resolveModelRoute`）、`askModel`、深摘录（`digestTranscript` / `readTranscript`）、JSON 解析（`parseModelJson`）、`runAnalysis`、`createAnalyzer`、`listSessions`。 |
| [src/ledger.js](../src/ledger.js) | 基线遍历 `captureBaseline`、`diffSnapshots`、`candidatesInWindow`、路径越界与链接检查、`resolveInside`、`isLink`。 |
| [src/trash.js](../src/trash.js) | `DSH_HOME` / 数据目录、`readRetention` / `writeRetention`、`sweepTrash`、`moveToTrash`、旧工具入口 `restoreFromTrash`、只读批次列表 `listRestorableBatches`（含只读 `revision`）、指定批次精确恢复 `restoreTrashBatch`、指定批次永久删除 `deleteTrashBatch`、`trashSummary`、操作记录与清单发布、恢复/清理/删除文件发布和对账。 |
| [src/client/panel/useTrash.js](../src/client/panel/useTrash.js) | 回收站页签的自定义 hook：批次读取与代次保护、加载/错误/空列表、展开与单批互斥选择、恢复与永久删除的确认快照及失效复核、恢复/删除互斥与共享单飞锁、四态及拒绝/未知回执、提交后独立刷新与焦点归还目标。 |
| [src/client/panel/trashView.js](../src/client/panel/trashView.js) | 回收站页签的直接渲染函数：批次折叠、全选与文件选择、选择摘要、异常/待核实提示、加载/错误/空态、「恢复所选」/「永久删除所选」、恢复与删除回执及刷新失败重试。 |
| [src/client/panel/restoreSelection.ts](../src/client/panel/restoreSelection.ts) | 回收站恢复与永久删除选择保护的纯逻辑（TypeScript）：路径可显示性判断、文件禁用原因与全选资格、恢复及含 `revision` 的删除请求正文 UTF-8 字节计算及缓存、选择状态派生、选择状态转移、恢复与删除提交校验；不操作 React 状态、DOM、HTTP 或文件系统。 |
| [src/client/panel/restoreTooltip.ts](../src/client/panel/restoreTooltip.ts) | 恢复提示框定位纯逻辑（TypeScript）：接收触发元素矩形、提示框实际宽高与视口尺寸，计算左右边界、上下翻转、最大宽高、可滚动状态与最终位置；默认 8px 视口安全边距与 6px 触发元素间距。 |
| [src/client/api.js](../src/client/api.js)、[src/client/panel/format.js](../src/client/panel/format.js)、[src/client/panel/dialogs.js](../src/client/panel/dialogs.js) | 回收站列表、恢复与永久删除请求封装，选择指纹与恢复/删除回执校验，统一时间格式，以及恢复和永久删除确认对话框的直接渲染和焦点陷阱。 |
| [src/preferences.js](../src/preferences.js) | `panel` / `analysis` 偏好默认值、校验与原子写入；`readModelCatalog`；`checkFixedRoute`。 |
| [src/client/](../src/client/) → [dist/client.js](../dist/client.js) | 客户端拆分为多个 ES 模块（`index.js`、`constants.js`、`theme.js`、`icons.js`、`api.js`、`store.js`、`entries.js`、`panel/*`、`settings/*`），由 [scripts/build-client.mjs](../scripts/build-client.mjs)（`esbuild` devDependency）打包为 `window.__ModuleLoader__.load({ id: '@2x-8i11/dsh-session-tidy', factory })` 形式；末尾暴露 `__test` 供测试调用。 |
| [test/](../test/) | 8 个 `node:test` 测试文件，详见[测试](#9-测试)。 |
| [locale/zh.json](../locale/zh.json)、[locale/en.json](../locale/en.json) | 插件详情页元数据标题/简介（不是界面 i18n）。 |
| [cordis.patch.yml](../cordis.patch.yml)、[icon.svg](../icon.svg) | bundle 插入 `id: session-tidy` 的宿主行；插件图标。 |
| [CHANGELOG.md](../CHANGELOG.md)、[package.json](../package.json) | 版本变更与包元数据（`type: module`，无运行时 npm 依赖）。 |

## 2. 主题与布局

### 头部入口与面板

- 标题栏按钮挂在 `conversation.session.header.actions`（id `session-tidy`，order 29）；没有 `props.sessionId` 时不渲染。图标是 16px 的 `SparkleIcon`（内联 SVG：一大一小两颗空心四角星，`viewBox="0 0 24 24"`，不是可输入的文字符号），`title` / `aria-label` 为「让本会话清点产物」。点击只打开面板，不往会话发消息。
- 侧边栏会话菜单入口挂在 `sidebar.workspaces.session.menu.item`（id `session-tidy`，order 500，宿主 `dsh-client-ui-workspace/src/client/contract/slots.ts`）。它使用宿主提供的 `sessionId` / `displayTitle`、`useMenuOpenState`（点击后 setter(false) 关闭共享菜单）和全局 `useSessions`（`SessionListState.byId` 中以 `retainedBy.mainView > 0` 识别当前会话；侧/子会话沿 `parentId` 回溯到普通会话，与侧边栏行高亮一致；只读元数据，不保留或切换会话）。菜单项是原生 `role="menuitem"` 按钮，文案「分析会话文件」，左侧复用同一个 16px `SparkleIcon`；没有 `sessionId` 时返回 `null`，不关闭菜单也不发请求。旧宿主没有该插槽或同步拒绝注册时由 try/catch 隔离，原有入口照常注册。
- 面板挂在 `shell.overlay`，通过模块级 `panelState` 与 `publish()` 和头部按钮同步。遮罩为全屏 fixed、`z-index: 1000`、`bg-mask-1` 加 `--dsw-mask-blur`；卡片水平居中，宽 `min(720px, 100%)`、`maxHeight: 100%`，使用 `--dsw-alias-bg-layer-2`（暗色回退 `#2c2c2e`）、`--dsw-radius-panel`（回退 28px）、`--dsw-elevation-prominent`。
- 字号走 16/14/13/12/11 刻度；按钮 sm 28px / md 36px。页签是分段控件，底槽 `bg-module-platform`，选中 `bg-layer-3` 加细边；徽标用语义色加 `color-mix(in srgb, 语义色 10%/12%, transparent)` 的宿主 Tag 配方；选中行用 `button-ghost-active-fill/border`，不自造蓝色；只有「建议清理」分组垫 6% danger 淡底。标题栏与侧边栏会话菜单共用同一个 `SparkleIcon`（16px，两颗空心四角星），与设置图标一样均为内联 SVG，不引 `dsh-client-ui-primitives`；菜单项按宿主 `Menu.module.css` 的 .item 配方（13px 文字、34px 最小行高、6px 间距、radius-md、悬停/焦点用交互底色 token）渲染，不改变共享菜单的键盘逻辑。
- 面板标题「会话清扫」，页签顺序为「分析详情」/「全部会话」/「回收站」，右上角 ✕ 或 Escape 关闭，点遮罩也关闭。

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
- 「回收站」页签在没有当前会话时也可浏览：进入页签（或带该页签重开/刷新当前打开周期）时按列表代次读取 `GET /trash-batches`，顶部「刷新」可重新读取。默认显示加载态，读取失败显示中文原因与「重试」，空列表与异常提示分开；批次按创建时间倒序（同时间按批次 ID 倒序）且默认折叠，展开后才渲染文件行。批次与文件默认全不勾，支持单批全选；已有选择时其他批次的复选框禁用，取消最后一项或取消全选后解除其他批次禁选。选择摘要实时显示数量与格式化字节；取消选择清空勾选。成功刷新替换列表时清空失效选择并移除已不存在的展开批次，过期响应由请求代次丢弃；提交后的自动刷新与独立重试刷新不会清空恢复回执。
- 恢复确认使用主题化 `role="alertdialog"` / `aria-modal="true"` 模态框（不使用 `window.confirm`），显示批次工作区、批次时间、所选文件数量与总大小，并说明原位置重名会自动改名且不会覆盖、取消不会改动文件。打开时焦点在「取消」，Tab / Shift+Tab 在两个按钮间循环，Esc、取消按钮与遮罩（仅 `target === currentTarget` 时）取消；空 Enter 不会提交。确认提交后按钮禁用并显示「恢复中…」，单飞锁阻止连点与重放，关闭再重开期间不会重发原请求。确认快照绑定打开的 opening、回收站页签、批次 ID、工作区根、创建时间、排序路径集合、列表代次、数量与字节；选择、刷新、切页签以及关闭或重开都会使未提交确认失效，旧点击处理器再次调用也会被同步复核拒绝。当前打开周期内，满足现有失效处理条件时才显示确认失效提示；面板关闭、重新打开或 opening 变化时，生命周期重置会清空确认状态与提示，重新打开后不会保留上一打开周期的提示。
- 恢复完成后按当前有效请求的逐项回执显示全部成功、部分成功、全部失败、待核实、预检拒绝或结果未知；待核实优先并保留全部已恢复/失败明细，展示实际改名后的目标相对路径与 `verifyCopies` 核对提示。400/409 预检拒绝显示白名单中文诊断与未移动提示；500、网络失败或非法 200 回执显示结果未知且禁止自动重试，只刷新列表供核对。提交结束会清空选择并自动刷新列表，刷新失败保留恢复回执并单独显示刷新失败提示与重试。焦点按关闭原因归还：取消/Esc/遮罩回到「恢复所选」，有效提交完成回到回收站顶部「刷新」；面板关闭、重开、切页签后的迟到响应以及独立刷新不触发聚焦。
- 「永久删除所选」与恢复共用单批互斥选择、列表代次、共享单飞锁和确认快照机制，并额外绑定批次 `revision`、逐项大小与删除请求正文大小。空选择、正在进行恢复或删除、批次版本缺失或非法、永久删除请求正文超过 64 KiB 时禁用按钮。不可安全显示的路径不能进入选择。点击后打开独立主题化确认框（`role="alertdialog"`、`aria-modal="true"`）。确认框默认焦点在「取消」，显示批次工作区、批次时间、文件数与大小，明确说明永久删除后不可恢复、无法通过回收站恢复且工作区原文件不受影响。取消、Esc、遮罩取消和空 Enter 不发送请求。提交中按钮禁用并显示「删除中…」。确认快照绑定打开周期、页签、批次 ID、工作区、创建时间、`revision`、路径顺序与指纹、列表代次、数量、字节、恢复请求字节与删除请求字节。选择、刷新、切页签、关闭重开或版本变化会使未提交确认失效。提交后按逐项回执显示成功、部分成功、全部失败、待核实、预检拒绝（400/409/413）或结果未知，待核实优先并保留全部已删除、失败、待核实明细，未知和待核实不自动重试。提交结束清空选择并刷新列表，刷新失败保留删除回执并单独提供刷新重试。焦点按取消、Esc、遮罩回到「永久删除所选」，有效提交完成回到顶部「刷新」。面板没有一键清空全部回收站的入口，最新受保护批次和整批均可由用户主动永久删除。
- 清理使用插件自己的主题化模态确认框（`role="alertdialog"`、`aria-modal="true"`，不再调用 `window.confirm`）：默认焦点在「取消」，取消/Esc/点遮罩/空 Enter 都不调用 `/purge`，Tab / Shift+Tab 在确认框内循环；显示选中文件数、格式化字节与时间近似条数（沿用「其中 N 条是时间近似」）。确认绑定打开代次、目标、分析运行代次、`analysisId`、`digest` 与选择指纹，提交前任意变化使旧确认失效；提交期间按钮禁用并显示「处理中…」防止重复 `/purge`，完成后与失败后正确释放锁。每次打开确认框实时读取宿主 `GET /retention?policyOnly=1` 生成保留策略说明（`maxDays>0` 显示准确天数，`maxBytes>0` 显示准确容量，0 时省略对应限制，说明容量超限从最旧批次整批清除且最新一批始终保留；读取失败时不承诺具体天数/容量并提示查看设置）。

### 设置页

- 全局设置通过 `settings.section`（id `dsh-session-tidy`，order 36，label「会话清扫」）注册页面，通过 `settings.section.icon` 注册图标。插件详情页通过 `plugins.bundle.config`（key `@2x-8i11/dsh-session-tidy`）复用同一 `SettingsPage`。旧版 DSH 未声明该插槽时仍可使用全局设置，宿主同步拒绝注册时也会保留全局入口。顶部是唯一的 `h2` 标题「会话清扫」（16px、600、左对齐），下方 6px 是两行说明，再到「分析」分组隔 14px。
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
- 跳过的目录：`node_modules`、`bower_components`、`.git`、`.hg`、`.svn`、`.pnpm`、`.yarn`、`.venv`、`venv`、`__pycache__`、`.mypy_cache`、`.pytest_cache`、`.ruff_cache`、`.next`、`.nuxt`、`.svelte-kit`、`.turbo`、`.parcel-cache`、`.cache`、`.gradle`、`.idea`、`.vscode`、`$RECYCLE.BIN`、`System Volume Information`。跳过的文件：`.DS_Store`、`Thumbs.db`、`desktop.ini`，后缀 `.swp`、`.swo`，前缀 `~$`。内置忽略规则（目录名、完整文件名、前缀、后缀）在 Windows 和 Linux 下均按不区分大小写匹配，不改变真实文件路径大小写、路径身份比较或工作区自定义 glob 语义；导出常量 `IGNORED_DIRS` 保留原值。`.tmp` 与 `.temp` 正常进入基线、差异扫描与规则分类流程。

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
- `restore`：`paths` 必填；调用 `restoreFromTrash({ root, paths })`，输出已恢复的原相对路径与目标相对路径，以及 failed 原因。旧工具按工作区、每个路径或目录前缀匹配最新命中批次，详见 §3.4。
- `trash`：输出当前策略、正常批次及容量、异常项及其中待核实的数量、计入容量上限的有效批次及容量，以及最近一次清退受阻状态。统计不可读时显示读取失败。
- 不使用 `rm` / `Remove-Item` / `git clean`。传入未知 `mode` 时实际会落到 `list` 分支（实现细节）。

### 3.4 回收站

- 数据目录由 `DSH_HOME` 决定，默认是 `~/.dsh`；插件数据在 `<DSH_HOME>/session-tidy/`：`baselines/`、`trash/`、`config.json`。启动时仅处理当前插件数据目录。批次目录 `<trash>/<batch>/files/<相对路径>` 加 `manifest.json`（`version: 1`、`id`、`createdAt`、`sequence`、`sessionId`、`root`、`note`、`bytes`、`files: [{path, size}]`）。v1 清单结构保持不变，未新增内容哈希。批次目录通过独占创建预留，遇到同名时重试。`createdAt` 相同时按 `sequence` 从大到小排序，同序号再按批次 ID 倒序排列。序号由各宿主进程独立递增，同一进程内可区分同毫秒批次的先后，跨进程或重启前后的真实创建顺序无法由序号保证。有效批次只读列表额外返回 `revision`。它由原始清单字节、清单文件强身份指纹与按路径排序的全部副本强身份指纹计算，为 64 位小写十六进制 SHA-256。计算不写回批次。清单或任一已登记副本身份变化都会改变 `revision`。
- 清理文件移动 `moveFile`（`moveToTrash` / purge 使用）：校验规范相对路径及工作区、回收站路径的逐级目录，拒绝链接、越界和非普通文件。路径不存在时写入 `failed`。POSIX 支持普通文件名中的冒号，仍拒绝盘符路径。目标用 `openSync(..., 'wx')` 独占预留，验证源与预留后以 `renameSync` 移入回收站；仅明确的 `EXDEV` 进入跨磁盘复制流程，分块复制（64 KiB 有界内存）、在关闭可写句柄前同步、尽可能保留时间戳并恢复源文件权限（权限设置失败时中止复制；移入尝试清理插件私有半成品，恢复保留工作区目标供核对）、校验目标副本大小/SHA-256/文件身份并确认源文件未变，再将副本身份追加写入 `.copies-<token>.jsonl` 持久化后才移除源文件。Windows 上只读文件跨盘移入/恢复前直接失败，不修改源文件权限。搬完清理空掉的工作区父目录（到根为止）。已移动的条目始终通过 `moved` 返回。清单待核实时返回 `manifest: null`、`pending: true` 和批次 ID。
- 操作记录发布（清理与恢复共用）：移入和恢复先在批次内独占写入唯一临时文件并同步，再用无覆盖硬链接原子发布 `operation.json`，回读校验通过才转移文件；该操作记录发布依赖硬链接，不可用时清理与恢复均在文件转移前失败（它与恢复文件发布可降级的 `linkSync` 是两件事）。跨盘复制成功的副本身份按行追加并同步到同批次唯一的 `.copies-<token>.jsonl`，批量操作不再逐项重写 `operation.json`（累计写入量为 O(n)）。多个正式记录或异常 `.copies-*` 文件会隔离该批次并发出脱敏告警。重启时，仅有临时名的记录不能授权转移。截断记录可清理，完整但无法校验的记录连同同批次暂存文件保留。有两个名称时，只有确认两者指向同一个有效记录才移除临时名。记录绑定工作区和批次目录身份，保存原始清单及其身份或预期的首次发布状态、候选条目、实际恢复目标名和源文件身份（设备、inode、时间、大小、SHA-256）。预写失败时逐项报告，文件留在原处。
- 清单发布（与操作记录分开）：v1 清单经同目录唯一临时文件独占写入并 `fsync`，首次通过独占硬链接原子发布，替换时通过 `rename` 发布。支持打开目录的平台还同步目录项。Windows 上同步文件内容，Node 无法打开目录进行同步，因此断电后的目录项持久性由文件系统决定。清单发布失败时立即重新对账。
- 对账：宿主启动时执行对账，每轮清扫前也执行。只有在清单仍处于记录的原始或预期状态，且每条转移都能凭源、目标和文件身份确认已完成或未开始时，才发布或确认清单，先移除 `operation.json` 再移除 `.copies-<token>.jsonl`。若崩溃发生在移除 `operation.json` 与 `.copies-<token>.jsonl` 之间，启动对账会核对孤立副本记录与当前清单及磁盘文件身份，全部吻合后才清理该记录（并在恢复清空批次时移除空批次）。对账只修正元数据，不补做文件转移。双存、双失、文件变化、链接、访问失败、截断或异常记录都会保留现有副本和记录，并以批次数脱敏告警。操作条目内出现 `copy` 字段时按异常记录隔离，跨盘副本身份仅从 `.copies-<token>.jsonl` 读取。待核实批次排除在清退之外，原路径和计划恢复目标均阻止冲突操作。记录损坏、不可读或有多份时，通过校验的清单，或与批次及工作区目录身份吻合的记录，只用于辨认工作区。已更新的清单可能缺少已恢复的原路径和重名目标，因此暂停可辨认工作区内的移入和恢复，其他工作区可继续操作。完全无法定位时，保留批次和脱敏告警，允许新移入，也允许从能确认较新的批次恢复。旧工具恢复请求若只能匹配可能更旧或无法排序的批次，则暂停该请求，以免取回较旧的同名文件。清理目标占位创建后、重命名前崩溃会留下源文件和零字节占位；恢复在硬链接建立后、移除源副本前崩溃会留下同 inode 的两个硬链接。对账均按待核实保留证据和记录，不自动撤销操作或删除占位。缺少操作记录的异常批次也受清退校验保护。中断的 `kind: 'delete'` 记录采用保守隔离。对账发现删除操作记录后按待核实保留，不续删、不重写清单，也不猜测未完成项。该批次不进入只读有效列表和容量统计，不参与自动清退，也不允许恢复或再次永久删除。合法删除记录不触碰工作区，因此不会产生工作区路径冲突（`pendingConflicts` 跳过合法的 `kind: 'delete'` 记录），同一工作区的其他批次仍可正常移入和恢复。损坏或无法校验的记录仍按原有保守规则隔离其工作区。极端二次 I/O 故障下，例如操作记录已移除后目录删除失败且重新登记也失败，可能无法恢复原操作记录，回执为待核实。
- 文件转移、对账和清扫共用回收站目录内的进程占用标记。进程先发布唯一标记再检查其他持有者，遇到活跃或无法确认退出的进程时返回或跳过。确认持有者已退出后可跳过残留标记。常规只读列表只读取已发布的清单，不创建或清理占用标记。
- 清理路径只进回收站，不直接删除。`analyzer.purge` 校验分析仍有效且 `state === 'done'`、`digest` 与当前清单一致、所选路径都在 `entries` 中。面板扫描用同一次高精度 stat 生成清单元数据和文件身份（设备、inode、大小、纳秒级时间等）。身份仅绑定在宿主内存中的分析任务，扫描不读取候选内容，也不向模型、HTTP 响应或持久基线写入身份。
- 清理移动前核对全部所选且符合路径命名策略的文件身份，命名不合规则逐项报告拒绝。最终整批身份复核紧贴在首个实际转移系统调用前执行（先核对同批其余已选文件，最后核对即将移动的首项）。预检无法确认任一所选文件身份，或在首次实际转移前发现身份已变化时，整批返回 409，零移动。未选文件不参与校验。若在首个转移已发生后的后续条目检测到身份变化，立即停止继续移动剩余文件，保留已移入回执与待核实日志，并逐项回报未移动文件。此后的真实 I/O 失败逐项报告，保留已确认的移动回执和待核实状态。清理只从清单移除 `moved` 中的实际入站条目，按剩余清单重算 `counts`、`approximate` 和 `digest`。
- 清理移动复核：同盘 `renameSync` 完成后再次核对目标身份；跨盘复制完成并登记副本后，核对副本和源文件身份，再移除源文件。若复核失败，保留日志和已有回执，停止后续转移并标记待核实。Node 按路径执行重命名或移除，最终整批复核期间或最后一次核对与系统调用之间仍可能有外部进程改动路径，这属于按路径系统调用的平台固有限制，批次在此类并发下无法保证原子性。
- 面板指定批次恢复的发布策略（`publishRestoreFile`，仅用于恢复，不套用到 purge）：先核对源身份、目标父目录身份与目标空缺；同盘直接 `fs.linkSync(source, target)` 独占建立硬链接，不覆盖既有目标。建立后核对两边为同一 inode、nlink=2、文件身份与 SHA-256，并在确认共享内容后仅 `fs.unlinkSync(source)` 移除回收站源副本。仅当 `linkSync` 失败原因为 `EXDEV` / `ENOTSUP` / `EOPNOTSUPP` / `ENOSYS` 时允许降级：降级前先复核源与目标父目录身份、源文件状态/身份并确认目标仍不存在，再以 `openSync(..., 'wx+')` 独占创建目标并分块复制、同步、校验身份/内容与源未变，登记 `.copies-<token>.jsonl` 后才移除源文件。`EEXIST` 等其他错误不得降级复制。目标重名统一由 `freeTarget` 在迁移前自动生成 `名字 (restored N).扩展名`（N 从 1 到 999），不覆盖现有文件。v1 无内容哈希，恢复与校验只能依据清单、大小、文件身份和副本自身哈希，无法证明与移入时内容完全一致。
- `restoreTrashBatch({ batchId, root, paths, logger })`（面板精确恢复）：同步校验 `batchId` 为单一安全段、`root` 为规范绝对工作区路径、`paths` 为非空数组且每项为规范正斜杠相对路径（拒绝首尾空白、反斜杠、越界、重复或仅大小写冲突）；随后在 `withTrashGuard(false)` 内按指定 `batchId` 严格重读批次，要求清单 id 相同、清单 `root` 与请求相同，读取失败/缺失/变化返回脱敏 409，底层 I/O 异常返回通用 500。所请求路径必须精确等于该批次清单中的文件路径（不做目录前缀扩展，不回退到其他批次）。`preflightRestoreBatch` 在 `startOperation` 前执行一次完整预检：读取待核实冲突、以 `inspectBatchContents` 校验完整目录树（含未选文件）、为全部选中项运行 `planRestoreFile`（校验副本大小/身份、计算重名目标、拦截待核实冲突）、再次严格读清单并确认批次与目录树所有条目 stat 未变、复验全部目标父目录身份与目标空缺，并检查占用标记。任一项失败整批零移动，不创建恢复目录或操作日志。通过后只调用一次 `startOperation(batch, 'restore', ...)`，再逐项执行；`restoreTrashBatch` 返回 `{ batchId, restored: [{ path, to }], failed: [{ path, error }], pending }`，`path`/`to` 均为相对工作区根的正斜杠路径，`to` 反映自动改名结果。执行阶段可能部分成功或留下待核实记录；预检拒绝与执行失败分开报告。
- `deleteTrashBatch({ batchId, root, paths, revision, logger })`（面板永久删除）：同步校验 `batchId`、`root`、`paths`（规则同 `restoreTrashBatch`）与版本 `revision`。`revision` 须为非空且无首尾空白的字符串，否则返回 400。随后在 `withTrashGuard(false)` 内严格重读指定批次，核对清单 id、工作区 `root`、当前完整目录树（仅 `manifest.json` 与 `files`）以及 `batchRevision()` 与请求 `revision`。`preflightDeleteBatch` 一次校验完整目录树全部条目、每个选中路径精确属于清单、副本大小与强身份未变、清单文件和目录未被替换、批次目录仍只有 `manifest.json` 与 `files`。占用中或任何变化返回 409 且零删除。预检通过后只调用一次 `startOperation(batch, 'delete', ...)`，发布 `kind: 'delete'` 操作记录，记录原始清单及文件身份、选中项、批次与 `files` 目录身份，`workspace: null`。逐项在 `unlinkSync` 前重新核对目录身份、操作记录一致性、清单与副本强身份。删除成功的副本才从清单移除。部分删除后按剩余条目重写 v1 清单并清理已空父目录，全部删空时移除清单、空 `files` 目录、操作记录和批次目录。若后续项在首项已删除后失败，已确认删除项保留在回执中，剩余项逐项报告为失败并停止后续删除。若出现身份变化、操作记录遗失或重写失败等不确定状态，返回 `{ batchId, deleted: [], failed, pending: [{path,error}], freedBytes: 0 }` 的待核实结果，并保留操作记录和未确认副本。正常或部分成功返回 `{ batchId, deleted: [{ path, size }], failed: [{ path, error }], pending: [], freedBytes }`，`freedBytes` 只累计已确认删除的字节数。删除不读取也不修改工作区原文件，允许主动删除最新受保护批次和整批文件。不提供一键清空全部回收站，不按目录前缀扩展，不跨批次回退，也不删除清单外路径。HTTP 以外的入口不提供永久删除：`cleanup_files` 不识别 `mode: 'delete'`（落入 `list`），`/purge` 仍只移入回收站。
- 旧工具恢复 `restoreFromTrash({ root, paths })`：只考虑 `root` 与当前根相同（win32 忽略大小写）的批次，按批次新到旧查找；`paths` 的每一项匹配 manifest 里同路径或该目录前缀下的文件，因此可能一次恢复多个文件，且旧入口对同名路径取最新命中批次。逐级校验源和目标目录，原位已有同名文件时自动改名，不覆盖。恢复文件发布使用上述 `publishRestoreFile` 策略；找不到批次或文件也进入 `failed`。连续命中同一批次的请求合并记录，只移除确认已恢复的条目并重算字节数，保留缺失副本的记录。批次清空后仅在磁盘核对通过时移除目录。HTTP 与面板的恢复入口使用独立精确接口，旧工具语义保持不变。
- 保留默认 `maxDays: 30`、`maxBytes: 1073741824`（1 GiB）；0 表示关闭对应限制。`readRetention` 每次清扫都重读 `config.json`。`sweepTrash` 先核对清单和磁盘内容，再从完整且非空的批次中保护最新一批。其余合格批次按年龄、容量从旧到新清退。空批次和异常批次保留，也不计入容量限制。列表、统计、恢复、清扫和对账共用 v1 清单校验。清单须与实际批次目录名相符，包含标准 ISO 时间、正整数序号、会话 ID、备注、规范的绝对工作区路径和以 `/` 分隔的唯一相对路径。每项大小和总字节数须为安全整数，`bytes` 须等于各项大小之和。格式异常的批次隔离保留。登记总量 `remainingBytes` 汇总有效清单的字节数。`remainingEligibleBytes` 统计剩余合格批次。每次删除前重新核对清单和磁盘，按检查过的路径移除文件和空目录。清退是非事务操作。遇到错误即停止本轮清扫，保留残余副本并尽可能保留原清单。随后重新读取并核验剩余批次，仍完整的批次计入 `remainingEligibleBytes`。部分删除后留下的副本仍可按原清单恢复，缺失副本会阻止该批次再次自动清退。`failed` 报告未完成的批次和实际释放的字节数，`freed` 包含部分清退已释放的字节。启动日志和清理工具只提示未完成的批次数，清理工具同时保留本次移入回执。
- `listRestorableBatches()` 与 `trashSummary()` 共用 `scanTrashInventory()` 的只读扫描和 v1 清单/目录树校验逻辑：不获取占用标记、不清退、不对账写入、不创建缺失回收站目录。根目录不存在或可读但为空返回 `available: true` 和空列表；根目录不可读返回 `available: false` 与脱敏错误。只列出通过校验且不属于待核实/异常的有效批次；异常批次仅计入 `summary.abnormal`，`summary.pending` 是其子集。返回 `batches: [{ batchId, createdAt, revision, root, sessionId, bytes, files: [{path,size}] }]` 与 `summary: { batches, files, bytes, abnormal, pending }`。
- 清扫触发点：插件启动约 3 秒后的定时器，以及 `cleanup_files` 的 `purge` 生成已确认清单之后。面板 `/purge`、`/trash-delete`、读统计、回收站列表、恢复请求及保存设置均不触发清退。保存设置可修改保留策略，但不会立即清扫，新策略在下次启动或工具确认移入回收站时生效。永久删除只移除用户明确确认的副本。自动清退沿用既有 30 天 / 1 GiB 默认策略、最新有效批次保护与异常、待核实批次隔离，两者互不替代。
- 首次读取时配置不存在，或合法配置没有 `trash` 段，沿用默认值。显式 `trash` 必须同时提供整数 `maxDays` 0..3650 和 `maxBytes` 0..1e13。已有配置读取失败（含链接或读取时消失）、解析失败或策略无效时，自动清退暂停，当轮不清退旧批次。对账、移入与恢复继续运行。修复后由原触发点重读策略。
- `writeRetention` 采用相同的整数范围，只合并 `trash` 段并保留其他段与未知键，经临时文件加 rename 写入。保留策略和偏好写入遇到损坏、不可读的配置或无效的 `trash` 段时拒绝覆盖。
- 面板清理收到 `pending: true` 时以警告显示实际移入数（零移入时明确提示待核实、不显示「已移入回收站：0 个文件」）及「回收站清单待核实」。面板先校验回执逐项覆盖本次请求、各项唯一及摘要和字节数等字段，再应用实际移入结果；回执无效时保留原清单及勾选，提示先核对文件。

### 3.5 安全边界

- 面板清理只清本次分析清单内路径，并校验 `analysisId` 与 digest；工具清理只清当场清单内路径。
- 面板指定批次恢复只接受该批次清单中的精确文件路径，绑定 `batchId`、清单 `root` 和完整目录树，先完成整批预检再进入执行；预检失败整批零移动，且不回退到其他批次或旧工具语义。旧工具 `restoreFromTrash` 仍按工作区、路径或目录前缀匹配最新命中批次的兼容规则工作，见 §3.4。
- 面板永久删除绑定 `batchId`、清单 `root`、`revision` 与清单内精确副本路径，执行前重新计算版本并校验完整目录树和副本身份。任何预检失败或不一致整批零删除，不回退其他批次，不接触工作区原文件，也不提供清空全部或批量跨批次入口。中断的删除操作按保守隔离边界保留证据，不自动续删，不参与清退，不可继续恢复或删除。
- 回收站列表 `listRestorableBatches()` 严格只读：不创建缺失目录、不获取占用标记、不清理标记、不清退、不对账写入；仅返回通过 v1 清单与目录树校验的有效批次及脱敏异常计数。
- 恢复文件发布使用 §3.4 的独占发布策略：同盘以 `linkSync` 无覆盖建立目标并在确认 shared inode/身份/内容后移除源副本；仅 `EXDEV` / `ENOTSUP` / `EOPNOTSUPP` / `ENOSYS` 可降级到 `wx+` 排他复制，降级前复核源与目标父目录身份，`EEXIST` 不得降级。`startOperation` 前只执行一次完整批次预检；v1 清单无内容哈希，不能证明与移入时字节级一致。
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
  4. 文件名/路径以 `.log`、`.bak`、`.tmp`、`.temp`、`.swp`、`.dmp` 结尾 → `purge`（理由：`临时、日志或备份类文件`）；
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
| 恢复 | 面板提供「回收站」页签，可按指定批次勾选文件并精确恢复 | SOP 要求用 `cleanup_files mode: "restore"` |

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
| GET | `/trash-batches` | 只读批次列表：200 `{ batches, summary }`，每个批次含只读 `revision`。非 GET 或不可读时分别返回 405、脱敏 500 |
| POST | `/restore` | 请求体 `{ batchId, root, paths }` → 200 `{ batchId, restored: [{path,to}], failed: [{path,error}], pending }`；400 校验失败、409 预检拒绝、413 请求正文超过 64 KiB、500 脱敏异常 |
| POST | `/trash-delete` | 请求体 `{ batchId, root, paths, revision }` → 200 `{ batchId, deleted: [{path,size}], failed: [{path,error}], pending: [{path,error}], freedBytes }`。400 校验失败，401/403 准入拒绝，405 非 POST，409 预检、版本或占用冲突，413 正文超过 64 KiB，415 非 JSON，500 脱敏异常 |
| GET/HEAD | `/retention` | `{ policy, defaults, trash, file, sweep }`。面板用 `?policyOnly=1` 只取 `{ policy }`，跳过回收站统计 |
| POST | `/retention` | 请求体 `{ maxDays, maxBytes }` → `{ saved: true, ...同上 }` |
| GET/HEAD | `/preferences` | `{ preferences, defaults, file }` |
| POST | `/preferences` | 请求体可含 `autoAnalyze` / `modelMode` / `provider` / `model` / `strategy` → `{ saved: true, ... }` |
| GET | `/models` | 实时模型目录 `{ available, providers, error? }` |
| POST | `/reveal-trash` | 打开固定的回收站根目录，返回 `{ opened: true }` |

- 准入：每个路由先执行 `rejectionFor(req)`。有 `ctx.get('connection')?.requestRejection` 就逐请求调用；不可用或抛错时退回 `fallbackRejection(req)`：拒绝 `sec-fetch-site: cross-site`；`origin` 与 `host` 都存在且主机不同 → 403；`host` 主机名去掉端口后不是 `localhost` / `[::1]` / `127.x.x.x` → 403。**不要调用 `connection.admit()`**（`connection.authentication` 的嵌套注入在 0.3.x 可能抛错）。被拒绝时 401 回纯文本 `unauthorized`，其余回 `forbidden`，带 `cache-control: no-store`。
- `readJsonBody`：只接受 POST（405），`content-type` 必须以 `application/json` 开头（415），正文最大 64 KiB（413），解析失败 400。`sendJSON` 带 `content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`、`content-length`。处理器返回白名单诊断 `{ error }`，未知异常返回通用 500。超限时立即拒绝 Promise 并返回 413 `{ error: "body too large" }`，不再缓存正文、解析 JSON 或进入业务处理；后续请求正文在流中继续分块读取并丢弃，最多额外读取 16 MiB 或等待 10 秒（先到者触发连接销毁），结束后清理定时器。**64 KiB 仍是正文准入上限；16 MiB / 10 秒只是超限丢弃的资源限制，不是放宽正文限制。** `POST /trash-delete` 沿用同一宿主准入，客户端另按包含 `revision` 的实际删除请求正文独立计算 64 KiB 容量（见 §16）。
- `/purge` 的验证详情见 §3.4。未知、过期、未完成、digest 不符或选中文件身份已变化时返回 409，空路径或清单外路径返回 400。
- `GET /trash-batches` 严格只读，不触发清退、不对账写入、不创建缺失回收站目录。它复用 `listRestorableBatches()` 的 v1 清单与目录树校验。非 GET 返回 405 `{ error: "GET required" }`，`available === false` 返回脱敏 500。可用时只返回 `{ batches: [{ batchId, createdAt, revision, root, sessionId, bytes, files: [{path,size}] }], summary: { batches, files, bytes, abnormal, pending } }`。根目录不存在或为空返回空列表，`abnormal` 包含待核实 `pending`。
- `POST /restore` 先经统一正文校验与逐请求准入，只提取 `batchId`、`root`、`paths` 传入 `restoreTrashBatch()`（日志来自宿主 `logger`）；不触发 `runSweep()`，不回退到旧工具或其他批次。成功进入执行后的 200 回执只暴露 `batchId`、`restored`（`[{ path, to }]`）、`failed`（`[{ path, error }]`）和 `pending` 布尔值；所有相对路径均为正斜杠工作区相对路径，`to` 是实际恢复目标名。请求体中的额外字段被忽略，合法请求即使携带额外字段仍可成功；必填字段缺失、非法参数、非法路径及清单外路径等按现有规则返回 400。批次失效、根不符、清单或目录树变化、待核实冲突、目标父目录/目标占用变化等预检失败返回 409 且整批零移动；底层 I/O 与意外异常返回脱敏的 500 `{ error: "operation failed" }`。诊断只使用 `diagnostics.js` 白名单，未知错误不暴露路径或堆栈。
- `POST /trash-delete` 经同一逐请求准入与 `readJsonBody`，只提取 `batchId`、`root`、`paths`、`revision` 传入 `deleteTrashBatch()`。它不触发 `runSweep()`，不回退其他批次，也不读取或修改工作区原文件。200 只暴露 `batchId`、`deleted`（`[{ path, size }]`）、`failed`（`[{ path, error }]`）、`pending`（`[{ path, error }]`）与 `freedBytes`，`path` 为正斜杠工作区相对路径。字段缺失、路径为空、非规范或不在清单、`revision` 缺失或非法返回 400。批次缺失、失效、根不符、`revision` 过期、清单或目录树变化、选中副本身份变化或占用中返回 409 且零删除。底层 I/O 和未知异常返回脱敏 500 `{ error: "operation failed" }`。完整契约示例与状态码见 §16.2。
- 恢复回执分类与核对：客户端先校验合法 200 回执须与请求 `batchId` 一致、`pending` 为布尔值、`restored`/`failed` 无重复且恰好覆盖全部 `requestedPaths`，`restored[].path/to` 经 `displayRelativePath` 校验，`failed[].path` 合法且 `error` 非空；否则按结果未知处理且不写入回执。合法回执按 `pending`（`pending === true` 最高优先）→ `success`（`restored > 0 && failed === 0`）→ `partial`（`restored > 0 && failed > 0`）→ `failed`（`restored === 0 && failed > 0`）分类。预检 400/409 显示中文诊断白名单与未移动提示；HTTP 413 通过可靠的 `error.status === 413` 归入 `rejected` 并标记 `tooLarge`，显示「恢复请求内容过大，未移动或恢复任何文件。请减少勾选数量，分次恢复。」，清空选择并刷新一次，不显示结果未知或待核实也不自动重试（刷新失败仍保留回执与重试刷新提示）；500、网络中断或非法 200 回执记为 `unknown`，提示未收到有效恢复回执、结果未知、不会自动重试，并刷新一次列表供核对。刷新失败保留恢复回执并单独显示刷新失败提示与重试。
- 回收站统计只读，复用清退的批次校验。异常项包含待核实项，容量只计有效批次且包括受保护的最新有效批次。根目录读取失败返回 `trash.available: false`。`sweep` 记录本进程最近一次受阻状态。自动清退在启动约 3 秒后及有已确认清单的工具 purge 后触发。HTTP purge、`/trash-delete`、读取回收站列表或统计、恢复、保存设置均不触发清退。
- 回执中的异常原因来自诊断白名单，工具保留动作和逐项回执标签。工具与打开回收站响应不返回绝对目录。同源面板的会话列表和分析详情保留完整工作区路径，用于搜索、排序和区分同名目录。
- `/reveal-trash` 仅 POST；目标永远是 `trashRoot()`，不从请求取路径；Windows 用 `explorer.exe`（即使退出码非 0 也算成功，只有 spawn 失败才报错），macOS 用 `open`，其他用 `xdg-open`。
- `/sessions` 的数据合并：`storageDomain.get('session_projcache').table('sessions')` 提供持久化标题 / cwd / createdAt；`sessions.list()` 标记运行中；`workspaceRegistry` 提供工作区名称（工作区实体自己的标题，不是会话标题）并补缺失 cwd；基线文件存在性决定 `hasBaseline`；最后活跃时间取 `DSH_HOME/sessions/<slug>/<sessionId>/` 下最新日志文件的 mtime（兼容 `session-` 前缀），没有则用 createdAt；缺失工作区名回落为 cwd 的 basename；查询在整个归档范围内匹配标题、`cwd` 或 `sessionId`，忽略大小写及搜索词首尾空格。匹配项按最后活跃倒序后截断到 `limit`（默认 100），`total` 是截断前的匹配数，`hasMore` 表示匹配数超过上限。客户端可对结果按最后活跃、创建时间、标题、工作区名或工作区路径排序，缺失值排在最后。

## 7. 依赖与宿主服务

- 项目采用纯 ESM，零运行时 npm 依赖。当前宿主 JavaScript 入口 `src/index.js` 可直接加载。可按需引入宿主 TypeScript 类型检查以及编译或打包，确保发布产物可在受支持的 Windows、Linux 环境中由相应版本的 DSH 和 Node.js 加载。客户端使用 `esbuild` 打包，独立严格类型检查见 §14。`package.json` 的 `engines.dsh` 为 `>=0.4.0-rc.1 <0.5.0`。Node.js 支持范围依据官方 `@deepseek-ai/dsh` 包的 `engines.node`，为 `^24.22.3 || >=26.13.1`，即 24.x 从 24.22.3 起，或 26.13.1 及以上。
- 定时工作流 `.github/workflows/check-dsh-node-engine.yml`（每周一 UTC 02:17 定时运行，并支持手动触发）调用零依赖脚本 `scripts/check-dsh-node-engine.mjs` 查询 npm Registry 中 `@deepseek-ai/dsh` 落在 `engines.dsh` 兼容范围内的最新官方版本（排除 `0.5.x` 等范围外预览版）。退出码：`0` 表示一致，`2` 表示检测到变化（写入 Job Summary 并输出警告注释，通过 Actions 失败通知提醒），`1` 表示检测执行失败（网络/HTTP/JSON 异常、配置缺失或无兼容版本）。该任务仅做只读检测与提醒，绝不自动修改文件或升级依赖；收到变化提醒后需人工评估，并同步核对 `package.json`、`package-lock.json`、`docs/DEVELOPMENT.md` 与 `.github/workflows/ci.yml`。
- 发布工作流 `.github/workflows/publish.yml` 在 GitHub Release `published` 时触发，绑定受限的 GitHub Environment `npm-publish`（仅允许 `v*` 标签部署），通过 npm OIDC Trusted Publishing（`id-token: write`，不使用 `NPM_TOKEN` Secret，`setup-node` 不配置 `registry-url`）执行**分阶段发布（Staged Publishing）**。执行前校验 Release tag 与 `v<package.json.version>` 一致（当前 `package.json.version` 为 `0.9.1`，对应 tag `v0.9.1`），并依次运行 `npm ci`、`npm run typecheck`、`npm run check`、`npm run build:check`、`npm test` 和工作区洁净检查，随后仅执行 `npm stage publish --provenance --access public`（默认 `latest`，预发布 Release 或版本号含 `-` 时附加 `--tag next`）；工作流不得调用 `npm stage approve`，也不得在失败后回退到 `npm publish`。npmjs.com 的 Trusted Publisher 须绑定仓库 `2x-8i11/dsh-session-tidy`、工作流 `publish.yml` 和环境 `npm-publish`，并开启 `Allow staged publishing`、关闭 `Allow direct publishing`。发布状态区分如下：
  - **已提交待审批**：工作流成功仅表示包已进入 npm 暂存队列，尚未公开；维护者须在 npmjs.com 或通过 `npm stage list` / `npm stage view` / `npm stage approve` 完成 2FA 审批。
  - **已正式发布**：维护者完成 2FA 批准后才会公开可安装。
  - **已拒绝**：通过 `npm stage reject <stage-id>` 移除待审批版本。
  - **配置已过期**：新建的 Trusted Publisher 若在 48 小时内未完成首次成功暂存/发布，会失效并须删除重建。
  - **同版本重复提交**：待审批版本与已发布版本共用 SemVer 唯一索引，重复提交会返回 `409 Conflict`；且暂存后的 `dist-tag` 不可修改，如需重提或更换标签须先 `npm stage reject`。
- 客户端只 `require('react')`。标题栏和侧边栏会话菜单共用内联 SVG 的 SparkleIcon。归档筛选、排序方向和菜单对勾的内联 SVG 来自 DSH ui-primitives 的 Regular 图稿，名称分别为 `sliders-two-outline`、`chevrons-up-down-outline` 和 `check-outline`。参见[图标源码](../src/client/icons.js)。
- 宿主通过 `ctx.get` / `ctx.inject` 按需使用：`tools`、`webServer`、`connection`、`llm`、`sessions`、`sessionQuery`、`agents`、`agentDefaultModel`、`workspaceRegistry`、`storageDomain`（`session_projcache`）与可选 `logger`。缺服务时大多有优雅降级：没有 `llm` → 「宿主没有可用的模型服务（llm 未挂载）」；没有 `webServer` → 路由不可用并记警告；没有 `sessionQuery` 且非 live → 深度退回基础；没有 `tools` → 工具不注册。
- 浏览器端除同源 HTTP 路由外，只有底部兜底需要 `remote.session` 命名空间（`@deepseek-ai/dsh-api-session-controller`，Web 端默认装配）。没有该通道时，点击底部入口会显示不可发送的提示。
- SOP 在 `cleanup_files` 不可用时会建议第三方插件 `dsh-plugin-session-file-purge` 的 `session_files`。该工具是可选回退。
- `package.json.exports` 导出 `.`、`./client`、`./package.json`、`./locale/*.json`、`./icon`；`files` 白名单含 `dist/`、`src/`、`cordis.patch.yml`、`locale/`、`icon.svg`、`README.md`、`CHANGELOG.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`。README 中的安装文档和截图指向 GitHub 的 `main` 分支。

## 8. 安装

### 桌面版准备

首次使用 `desktop` profile 时，先打开 DSH 桌面应用一次，让它初始化 profile。安装前，完全退出 DSH 桌面应用。确认 `dsh` 已加入当前终端的 `PATH`，再执行 `dsh plugin --profile desktop` 相关命令或修改 profile。

### 从 npm 安装

```sh
dsh plugin --profile desktop add @2x-8i11/dsh-session-tidy
```

### 从源码链接安装

完全退出桌面版后，在源码仓库根目录用 PowerShell 或 POSIX shell 执行下列命令。仓库附带客户端产物 `dist/client.js`，修改客户端源码后用 `npm run build` 重新生成。若使用其他 profile，请将 `desktop` 替换为实际名称。

```sh
dsh plugin --profile desktop add "link:$PWD"
```

确认目标 profile 的 `package.json` 中，插件依赖 `@2x-8i11/dsh-session-tidy` 的 `link:` 指向源码仓库，`dsh.profile.bundles` 包含 `@2x-8i11/dsh-session-tidy`。此前以旧包名 `dsh-session-tidy` 链接安装的环境需按新包名重新链接，原有 `<DSH_HOME>/session-tidy/` 数据目录保持不变。插件自带的 [cordis.patch.yml](../cordis.patch.yml) 由 bundle 加载，插入 `id: session-tidy` 的宿主行。完成后启动 DSH，在插件管理中核对插件版本和启用状态，并从会话标题栏或侧边栏会话菜单打开「会话清扫」，确认面板可用。

### 源码改动后生效

- 工作区规则与插件配置会在下一次分析、打开面板或清扫时读取。
- 修改客户端源码后运行 `npm run build` 更新 `dist/client.js`。
- 修改宿主源码或更新插件版本后，退出并重启 DSH，使 profile 重新加载插件。客户端源码改动并重新构建后也可通过重启加载新产物。
- 安装、修改 profile 或 `cordis.patch.yml`、重载、重启、推送和部署须事先获得明确授权。详见 [AGENTS.md](../AGENTS.md)。

## 9. 测试

在仓库根目录运行。修改客户端源码后先运行 `npm run build`，再校验产物与源码是否一致。

```sh
npm ci
npm run typecheck
npm run check
npm run build:check
npm test
```

`npm ci` 按锁文件安装开发依赖。`npm run typecheck` 使用本地 `typescript` 与 `tsconfig.typecheck.json` 对 `src/client/**/*.ts` 做严格静态类型检查，不生成任何文件。`npm run check` 检查客户端产物存在，并验证宿主入口能加载且导出 `name` 与 `apply`。`npm run build:check` 比对重新构建的客户端与仓库里的 bundle。`npm test` 依次运行以下 8 个文件，也可用 `node test/<文件名>.test.js` 单独执行。

| 测试文件 | 覆盖范围 |
|---|---|
| [ledger.test.js](../test/ledger.test.js) | 基线遍历、差异、时间窗口与路径边界 |
| [trash.test.js](../test/trash.test.js) | 回收站移动与恢复、清单/目录树校验、只读批次列表与统计、指定批次精确预检与零移动、并发排他发布、重名不覆盖、同盘/跨盘与错误分类、崩溃与待核实对账、保留策略及同毫秒批次排序；#6 批次版本校验、指定副本永久删除、部分失败与待核实回执、删除中断记录保守隔离且启动对账不续删、最新受保护批次可手动整批删除 |
| [preferences.test.js](../test/preferences.test.js) | 偏好配置与模型目录 |
| [analyze.test.js](../test/analyze.test.js) | 文件判定、分析任务、模型调用与深度策略 |
| [plugin.test.js](../test/plugin.test.js) | 宿主工具、HTTP 路由与清理校验、回收站列表与恢复路由、逐请求准入、精确路径零移动、脱敏诊断、64 KiB 正文上限与 413（含真实 localhost 超限请求）；`GET /trash-batches` 的只读 `revision` 与 `POST /trash-delete` 的准入、400/405/409/413/500 行为、工具与 `/purge` 不提供永久删除路径 |
| [client.test.js](../test/client.test.js) | 最小 React 运行时中的面板、设置与确认交互；三页签与回收站浏览、单批选择、恢复确认键盘/焦点、成功/部分/失败/待核实/拒绝/未知回执、提交刷新与失败重试、确认失效、单飞锁及迟到响应保护；v0.8.2 新增 A01–E04 共 32 项业务场景与 F01–F08 提示框视口定位、H01–H07 提示框自然高度/内部滚动/鼠标桥接/键盘滚动/相邻禁用行与迟到滚动回归、G01–G08 提交校验性能与安全回归共 23 项返工场景；v0.9.0 新增 #6 永久删除场景：独立确认默认取消、含 `revision` 的 64 KiB 正文边界、与恢复互斥的共享单飞锁、逐项回执/待核实/拒绝/未知、刷新失败保留回执与迟到响应隔离 |
| [check-dsh-node-engine.test.js](../test/check-dsh-node-engine.test.js) | DSH 与 Node.js 兼容范围检查脚本 |
| [typecheck.test.ts](../test/typecheck.test.ts) | 独立类型检查工程回归 TS01–TS22：本地编译器与锁定依赖一致、独立配置与命令、严格诊断（TS2322/TS2741/TS7006/TS18047/TS2345/TS2307）、TS 引用 JS 边界、无额外输出、bundle 哈希不变、CI/发布门禁与 npm test 接入 |

涉及工作区和回收站的测试使用临时数据。当前验收基线（0.9.1）为 Windows 下 `npm test` 共 607 项，605 通过、0 失败、2 跳过。Windows 固定跳过两项 POSIX 路径测试（文件名含冒号、文件名含反斜杠）。无法创建测试链接的环境另有一项 `ledger.test.js` 条件跳过，本次链接测试通过。测试数量变化时应重新核对本基线。

## 10. 排错

- **模型行变红 / 「模型未复核」**：查看模型行悬浮提示与结论文本中的降级原因。检查设置里的 provider/model 是否在模型目录中，超时或失败后可点「重新分析」。
- **深度策略没生效**：看 `/analysis` 结果里的 `strategyRequested`、`strategy` 与 `strategyNote`。没有待定条目、没有可用模型路由、会话读不到或没有消息时都会保持基础策略；`transcript.origin` 区分 live 与 query。
- **分析 404 / 已失效**：分析只存在宿主内存里，插件重载或超过 30 分钟后被清理；重新分析即可。取消后应立刻看到「已取消这次分析，没有改动任何文件。」，不会继续计秒。
- **保存相关**：非法/空白/不完整草稿不会写，行内有提示；「保存失败」可点「重试」。敏感修改未确认前不写；确认区出现在对应设置旁并自动滚动，取消会恢复原值。用已有配置 0 时开关显示关闭；重新打开会先确认并恢复上次正值或默认值。
- **基线/时间近似**：基线缺失或拍得晚只能用 mtime 近似；起点取不到时面板不会有近似候选。`truncated: true` 会在面板固定警示区与 `cleanup_files mode: "list"` 文本中提示「清单可能不全」。
- **回收站**：`sweepTrash` 只在启动约 3 秒后与 `cleanup_files purge` 生成已确认清单后运行；最新有效批次受保护并计入容量。面板「回收站」页签可只读浏览批次并精确恢复，工具 `cleanup_files mode: "restore"` 仍按旧语义按工作区、路径或目录前缀匹配最新批次；移入与恢复发布策略不同，详见 §3.4。回收站数据/配置在 `DSH_HOME/session-tidy/`（`DSH_HOME` 默认为 `~/.dsh`），`DSH_HOME` 会在测试或自定义环境改写目录。
- **批次失效或恢复被拒绝**：先刷新回收站列表，确认批次仍在、工作区一致，并按当前清单重新勾选精确文件路径。400 表示字段或路径校验失败，409 表示批次/清单/目录树或目标状态已变化、存在待核实冲突；两者都是预检拒绝，整批零移动，未回退其他批次。检查工作区是否有同名冲突或回收站是否待核实后再操作。
- **待核实**：恢复回执可能同时列出已报告恢复和失败项，并显示「待核实」与核对提示。不要删除或改写工作区与回收站中的文件，先核对两份可能不完整或重复的副本及回收站记录；待核实批次会阻止自动清退和冲突移入/恢复，确认前保留证据，不自动重试。
- **结果未知**：500、网络中断或非法 200 回执都可能表示结果未知；此时不会自动重试恢复。先按提示刷新列表，核对工作区与回收站文件内容及回执涉及的路径，再决定是否重新恢复，不要当成已成功或直接重复提交。
- **恢复后刷新失败**：本次恢复回执会保留，并单独显示刷新失败原因与「重试刷新」；恢复结果本身不应被当作失败。先查看已显示回执，再重试刷新使列表与新选择状态恢复同步。
- **设置页确认区/布局**：确认区紧跟设置、自动 `scrollIntoView` 并留出上下滚动边距；底部 sticky 通知不遮挡。数字输入区是 `flex: 0 0 auto`，不要再改回固定 px 基准，否则窄列/无反馈时会出现大段留白。
- **文档同步**：改动影响用户行为或发布时同步 `README.md`、本文件（涉及开发资料时）、`CHANGELOG.md` 与 `package.json` 版本号。

## 11. 已知限制

- **移入与恢复发布、跨盘与平台限制**（`src/trash.js`）。移入使用目标 `openSync(..., 'wx')` 预留与同盘 `renameSync`，仅明确 `EXDEV` 降级跨盘分块复制（64 KiB）。面板指定批次恢复的文件发布在同盘直接 `linkSync(source, target)` 并在验证后仅 `unlinkSync(source)`；仅 `EXDEV` / `ENOTSUP` / `EOPNOTSUPP` / `ENOSYS` 允许降级到 `wx+` 排他复制，降级前复核源与目标父目录身份，`EEXIST` 不得降级。复制同步、权限与身份校验、`.copies-<token>.jsonl` 持久化后移除源文件，复制中断或移除源失败可能留下双份副本并被对账标记待核实。Windows 上只读文件跨盘直接失败，不修改源权限；Node 在 Windows 无法打开目录做 `fsync`，目录项持久性由文件系统决定。v1 清单无内容哈希，恢复校验只能依据清单、大小、文件身份和副本自身哈希，无法证明与移入时内容完全一致；未登记内容和缺失副本都会阻止自动清退。
- **恢复/删除批次范围与旧工具语义**（`src/trash.js`）。旧工具 `restoreFromTrash` 按工作区、每个路径或目录前缀匹配最新命中批次，请求命中的缺失副本会报错，未登记内容和缺失副本都会阻止自动清退。面板 `restoreTrashBatch` 只接受指定 `batchId`、清单根和精确清单文件路径，不回退到其他批次。`deleteTrashBatch` 只接受指定 `batchId`、清单根、`revision` 与精确清单副本路径，不回退其他批次，不触碰工作区原文件。永久删除按批次单独执行，不支持跨批次批量删除、一键清空全部回收站或自动续删中断记录。中断的删除批次保守隔离，需人工核对批次目录与记录后再处理。合法删除记录不产生工作区路径冲突，同一工作区的其他批次仍可正常操作。极端二次 I/O 故障下（操作记录已移除后目录删除失败且重新登记失败）可能无法恢复原操作记录，回执为待核实。永久删除只核对清单与强身份，不检查内容哈希。当前不提供跨批次合并恢复、自选恢复目录、覆盖或强制恢复、文件预览或比较、搜索筛选和回收站格式升级。
- **冷会话与晚基线**（`src/analyze.js`、`src/index.js`、`src/trash.js`）。会话列表与候选扫描共享元数据回退链（活会话 → 基线 → `session_projcache` → `sessionPersistence.stat` → `workspaceRegistry.path || dir`，起点另含会话日志目录时间戳），并兼容 `session-` 前缀与裸 ID 拼写。晚基线阈值在面板与工具侧分别为 5 分钟和 60 秒；两处都检查 `capturedAt` 解析结果是否有限，工具把无效时间差返回为 `null`。可解析但结构异常的基线缺少统一校验。
- **模型重试、摘录与定时器**（`src/analyze.js`）。重试调用失败的原因会被首次回答的解析错误盖过。提供方只报输入/输出用量时，当前合并逻辑会回退到首轮用量，可能漏计重试。对象型工具参数会被转成 `[object Object]`。普通超时定时器在结算时清理，硬截止定时器调用 `unref` 后等到截止时间。看门狗也已 `unref`，取消后等分析 Promise 结算才清理。
- **客户端轮询、标题与打开回收站**（`src/client/panel/Panel.js`、`src/client/settings/SettingsPage.js`）。瞬时请求错误会停止轮询，目前没有有界重试。标题查询失败后在本次面板开启期间缓存空结果，重开会清空缓存。`openTrash` 缺少在途去重和卸载后状态更新保护。
- **非整 MB 与共享配置**（`src/client/settings/SettingsPage.js`、`src/client/settings/model.js`、`src/trash.js`、`src/preferences.js`）。旧容量按原字节保留，未编辑时失焦不会触发保存，编辑后的输入按整数 MB 校验。通知把非整 MB 显示为两位小数。两处写入分别读已有配置再合并，共用固定名 `config.json.tmp`，多进程同时写入可能发生竞争。
- **会话列表性能**（`src/analyze.js`）。`listSessionsPage` 每次请求都会扫描 `DSH_HOME/sessions` 并同步读取日志文件 mtime，扫描开销随目录增长。
- **截断与摘要**（`src/analyze.js`、`src/trash.js`）。面板已有固定截断提示；候选结果只有 `truncated`，没有 `total`、`shown`、`omitted`，也没有区分扫描预算与展示上限。当前 `digestOf` 为 32 位清单摘要，v1 回收站 manifest 未记录内容哈希。
- **特殊控制字符路径**（`src/client/panel/format.js`、`src/client/panel/restoreSelection.ts`、`src/diagnostics.js`）。含控制字符或双向文本控制字符的路径在面板回收站中显示为「路径无法安全显示」，复选框禁用，不能进入选择集合、全选、恢复或永久删除确认/请求；需按提示在「设置 → 会话清扫 → 回收站」打开回收站文件夹核对后手动复制恢复，并保留回收站中的原始副本及记录。客户端恢复与删除回执严格校验保持不变；若合法 200 回执中出现此类路径，仍按非法回执处理为「结果未知」。
- **首尾空白的 v1 路径**（`src/trash.js`、`src/diagnostics.js`）。部分带首尾空白的 v1 清单路径仍可被只读列表列出，但面板精确恢复与永久删除的参数校验会拒绝这类路径；当前仅记录，不修改实现。

## 12. #1 回收站批次浏览与恢复

对应 [GitHub Issue #1](https://github.com/2x-8i11/dsh-session-tidy/issues/1)。当前实现以兼容 v1 回收站、零新增运行时依赖为前提，支持只读批次浏览与指定批次精确恢复；Issue 在远端的关闭状态以仓库页面为准，本文档不宣称已关闭。

### 12.1 批次语义

- 只读列表 `listRestorableBatches()` 与统计共用 `trashSummary()` 的只读扫描与 v1 校验逻辑，不获取占用标记、不清退、不对账写入、不创建目录。只返回清单与完整目录树通过校验且非异常/待核实批次及文件；`summary.abnormal` 统计异常批次，`summary.pending` 是其子集。根目录不存在或可读为空返回空列表，不可读返回脱敏错误。字段与校验细节见 §3.4。
- 面板恢复接口 `restoreTrashBatch({ batchId, root, paths, logger })` 绑定指定 `batchId`、清单工作区和精确清单文件路径，拒绝空数组、非规范路径、首尾空白、重复/大小写冲突、目录前缀、越界及清单外路径。不按目录前缀扩选，也不回退到旧工具语义或其他批次。
- 恢复在 `withTrashGuard(false)` 内按 `batchId` 严格重读清单，核对清单 id 与 `root`；`preflightRestoreBatch` 在 `startOperation` 前完成一次整批预检：待核实冲突、完整目录树、全部选中项源身份与目标计算、再次严格读清单确认目录树条目未变、复验目标父目录身份与目标空缺。任一项失败即返回 409 并整批零移动，不创建恢复目录或操作日志；底层 I/O 错误返回通用 500。
- 完整批次预检在 `startOperation` 前执行一次；预检中的 `planRestoreFile()` 调用 `freeTarget()` 计算不覆盖的目标新名（`(restored N)`，N 从 1 到 999）。预检通过后才进入 `startOperation` 并执行逐项转移。恢复文件发布在同盘使用 `linkSync(source, target)` 排他建立硬链接，验证 shared inode/身份/内容后仅移除源副本；仅 `EXDEV` / `ENOTSUP` / `EOPNOTSUPP` / `ENOSYS` 可降级到 `wx+` 排他复制，降级前复核源与目标父目录身份，`EEXIST` 不得降级。发布细节与清理移动的差异见 §3.4、§3.5。
- 执行阶段可能部分成功或留下待核实记录；成功回执返回逐项 `restored: [{ path, to }]`（实际改名后的正斜杠相对路径）、`failed: [{ path, error }]` 与 `pending`。v1 清单结构和文件身份校验无法证明内容与移入时完全相同，v1 未记录内容哈希。
- 旧工具 `cleanup_files mode: "restore"` 继续调用 `restoreFromTrash`：只考虑同工作区批次，按批次新到旧对每个路径/目录前缀匹配最新命中项并自动改名，不回退其他口径以外的行为；面板使用独立的精确批次接口。

### 12.2 HTTP 契约

由 [`src/index.js`](../src/index.js) 精确注册；逐请求准入、64 KiB 正文上限、超限 413 与有界排空、字段校验、状态码及回执分类统一见 §6，本节仅保留契约示例。

`GET /plugins/dsh-session-tidy/trash-batches` 返回 200 示例：

```json
{
  "batches": [
    {
      "batchId": "batch-b",
      "createdAt": "2026-12-28T02:00:00.000Z",
      "revision": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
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

`POST /plugins/dsh-session-tidy/restore` 请求示例：

```json
{
  "batchId": "batch-b",
  "root": "E:\\work\\demo",
  "paths": ["out/report.txt", "out/trace.log"]
}
```

返回 200 的逐项回执示例：

```json
{
  "batchId": "batch-b",
  "restored": [{ "path": "out/report.txt", "to": "out/report (restored 1).txt" }],
  "failed": [{ "path": "out/trace.log", "error": "permission denied" }],
  "pending": false
}
```

`root` 是供确认和批次绑定的清单工作区路径；`files[].path`、`paths[]`、回执的 `path` 和 `to` 均相对于该工作区，使用正斜杠。响应只暴露约定字段和白名单诊断，不返回回收站物理路径、内部操作记录、文件内容或异常堆栈。列表只读，恢复不回退其他批次且不触发清退；400/409 为预检拒绝，500 为脱敏通用错误。

### 12.3 客户端实现

```text
[分析详情] [全部会话] [回收站]
                       [刷新]  异常与待核实数量
                       ▸ 批次 B  工作区 · 时间 · 文件数 · 大小
                       ▾ 批次 A  工作区 · 时间 · 文件数 · 大小
                         [ ] 全选本批  [ ] out/report.txt
                       已选 0 个 · 0 B  [取消选择] [恢复所选]
```

- 无当前会话也可进入「回收站」页签浏览；进入页签或带该页签重开时按代次读取列表，顶部「刷新」手动更新。加载、错误、空列表、异常与待核实提示互不混淆：异常提示在有效批次为空时也展示；批次按创建时间倒序且默认折叠，展开后才渲染文件行，列表主体独立滚动并固定底部操作栏。
- 默认全不勾，支持单批全选与文件勾选；已有选择时其他批次复选框禁用，取消最后一项或取消全选解除禁选。实时显示已选数量与格式化大小。成功刷新替换列表时清空旧选择、清理失效展开批次；提交后刷新期间重新勾选的过期项会在最新有效刷新成功时清除，迟到响应由代次保护丢弃。
- 恢复确认使用直接渲染的主题化 `alertdialog` / `aria-modal`，不使用 `window.confirm`。确认框展示批次工作区、时间、所选数量与总大小，说明原位置重名自动改名且不覆盖、取消不动文件。打开时焦点在「取消」，Tab / Shift+Tab 循环，Esc、取消和遮罩 mousedown 取消；空 Enter 不提交；提交中按钮禁用并显示「恢复中…」，阻止 Esc、遮罩与重复提交。
- 确认快照绑定打开周期、回收站页签、批次 ID、工作区、创建时间、路径集合指纹、列表代次、数量与字节。未提交确认在勾选变化、刷新、切页签以及关闭或重开时失效，旧确认回调重放会同步复核并拒绝。当前打开周期内，满足现有失效处理条件时显示确认失效提示；面板关闭、重新打开或 opening 变化时生命周期重置清空确认状态与提示，重新打开后不保留上一打开周期的提示。请求代次 ref 与单飞锁跨关闭/重开保持，迟到响应不污染新面板也不重发原请求。
- 合法 200 回执经校验后按待核实最高优先、全部成功、部分成功、全部失败分类，逐项显示实际目标相对路径（含改名）与失败诊断；待核实保留全部明细并展示计数与 `verifyCopies` 核对提示。400/409 显示中文白名单诊断和未移动提示；500、网络失败或非法 200 回执显示结果未知、保留脱敏原因且禁止自动重试，只触发一次列表刷新供核对。刷新失败保留恢复回执并单独显示提示与「重试刷新」。
- 焦点按关闭原因归还：取消、Esc、遮罩取消回到「恢复所选」；当前有效提交完成（成功/部分成功/全部失败/待核实/拒绝/未知）回到回收站顶部「刷新」。独立刷新、提交刷新失败重试、面板关闭/重开/切页签后的迟到响应都不会再次抢夺焦点。

| 客户端文件 | 职责 |
|---|---|
| [`api.js`](../src/client/api.js) | 封装同源回收站列表与恢复请求，传递 HTTP 状态及脱敏诊断 |
| [`format.js`](../src/client/panel/format.js) | 统一回收站时间格式、选择指纹与合法恢复回执校验 |
| [`Panel.js`](../src/client/panel/Panel.js)、[`views.js`](../src/client/panel/views.js) | 接入三页签、恢复确认互斥、全局键盘事件分发及视图参数传递 |
| [`dialogs.js`](../src/client/panel/dialogs.js) | 直接渲染恢复确认框，处理遮罩、按钮禁用、焦点陷阱与文案 |
| [`useTrash.js`](../src/client/panel/useTrash.js) | 批次读取与代次保护、单批选择、确认快照失效、单飞锁、回执/刷新告警与焦点归还状态 |
| [`trashView.js`](../src/client/panel/trashView.js) | 直接渲染批次/文件列表、选择摘要、加载/错误/空态、异常提示、恢复回执与刷新失败重试 |
| [`restoreSelection.ts`](../src/client/panel/restoreSelection.ts) | 恢复选择保护的纯计算与类型：路径可显示性、禁用原因、请求正文容量、全选资格、动态选择与提交校验 |
| [`restoreTooltip.ts`](../src/client/panel/restoreTooltip.ts) | 恢复提示框的视口边界定位纯函数：测量尺寸输入、左右约束、上下翻转、最大宽高与可滚动判断 |
| [`icons.js`](../src/client/icons.js)、[`theme.js`](../src/client/theme.js) | 内联 SVG 批次展开图标与宿主主题 token 映射 |

客户端按最小 React 运行时约束使用直接渲染函数和自定义 hook，effect 依赖在 effect 前声明。样式沿用宿主 `--dsw-alias-*`、`--dsw-radius-*`、`--dsw-elevation-*`、`--dsw-mask-blur`，禁用 `dsh-client-ui-primitives`、自定蓝色和固定 rgba 底色。

### 12.4 验收与覆盖边界

自动化覆盖范围与当前测试基线见 §9 的 `trash.test.js`、`plugin.test.js`、`client.test.js` 行；构建一致性使用 `npm run build:check`，全量回归使用 `npm test`。恢复与发布策略、已知限制分别见 §3.4、§11。

已在真实 DSH Desktop 中核验：

- 深色及浅色主题；536 px 窄窗口、长路径与大批次滚动。
- 单批选择与其他批次互斥；执行清理后切换到回收站页签可立即看到新批次。
- 同盘恢复及重名自动改名 `(restored 1)` 不覆盖现有文件。
- 跨盘恢复 50 个文件，恢复后内容一致。
- 实际异常计数展示（异常 1、待核实 0）。
- 取消及 Esc 后焦点归还「恢复所选」；Enter 确认提交后焦点归还顶部「刷新」；下一次 Tab 在有剩余批次和空列表时均留在面板内。

清理测试使用插件实际 `moveToTrash()` 创建隔离测试批次，恢复通过真实 Desktop 面板完成。

尚未完整实机覆盖的边界（自动化测试通过不等同于实机通过）：

1. 无当前会话状态下的回收站浏览。
2. 待核实数量大于零的真实场景。
3. 从真实会话分析、面板清理到恢复的完整链路。

## 13. 回收站恢复选择保护（0.8.2）

### 13.1 TypeScript 模块与类型

- [src/client/panel/restoreSelection.ts](../src/client/panel/restoreSelection.ts) 承载恢复选择相关的纯逻辑：路径可显示性判断、文件禁用原因与全选资格、请求正文 UTF-8 字节计算及缓存、选择状态派生、选择状态转移和提交前校验。模块不直接操作 React 状态、DOM、HTTP 或文件系统，浏览器的请求大小计算使用 `TextEncoder`，不使用 Node.js `Buffer`。
- [src/client/panel/restoreTooltip.ts](../src/client/panel/restoreTooltip.ts) 承载提示框定位纯函数：`positionRestoreTooltip` 接收触发元素矩形、提示框实际宽高、视口尺寸及可选的边距/间距，返回 `left`、`top`、`maxWidth`、`maxHeight`、`placement`（`top` / `bottom`）与 `scrollable`；类型包括 `RestoreTooltipRect`、`RestoreTooltipSize`、`RestoreTooltipViewport`、`RestoreTooltipPositionInput`、`RestoreTooltipPosition`。Hook 通过提示框 ref 的 `getBoundingClientRect` 在布局阶段测量实际宽高，不依赖固定行数或硬编码高度推断。
- 类型以只读输入和明确联合类型为主：`TrashFile` / `TrashBatchInput`（回收站文件与批次描述）、`RestoreRequest`、`RestoreSelectionState`、`RestoreSizeCache`、`RestoreRequestMetrics`（请求容量计算结果）、`FileDisableReason`（`path-unavailable` / `other-batch` / `request-limit`）、`SelectAllDisableReason`（`empty` / `all-unavailable` / `other-batch` / `select-all-limit`）、`RestoreFileSelectionState` / `BatchSelectionState` / `TrashSelectionView`（选择状态派生结果）与 `RestoreSubmissionValidation`。不使用无意义 `any`、类型断言或 `ts-ignore`。
- 新增客户端 `.ts` 模块由 [scripts/build-client.mjs](../scripts/build-client.mjs) 使用 esbuild 从 JavaScript 入口打包到 `dist/client.js`。独立严格类型检查与验证流程见 §14。

### 13.2 选择资格、禁用原因与全选

- 文件路径由现有 `displayRelativePath(file.path)` 判断；返回 `null` 时该行保留，文件名位置显示「路径无法安全显示」，复选框禁用，不能进入选择集合、全选、恢复确认或恢复请求。整批均不可安全显示时全选框禁用。
- 禁用原因统一且按优先级确定：`path-unavailable`（路径本身不可安全显示）→ `other-batch`（当前已选择其他批次）→ `request-limit`（加入后会超过请求正文上限）。已选中的文件始终允许取消，不因容量被禁用；跨批次项不参与当前批次的容量计算，也不触发容量提示。不同原因使用不同文案，不把不可显示路径或跨批次禁用误报为容量超限。
- 选择状态只通过 `toggleRestoreFileSelection` / `toggleRestoreSelectAll` 纯函数更新；Hook 在函数式状态更新内读取最新批次和最新选择，重新校验路径成员、可显示性和容量，重复事件、连续快速勾选或旧事件回调也不能把选择集合推过上限。UI 的 `disabled` 只用于呈现，不作为安全边界。
- 全选顺序固定：先排除不可安全显示的路径，再对剩余全部可显示文件计算完整请求正文大小；超过 65536 字节时禁用全选框且不截断、不静默选中前 N 项、不自动拆分请求；未超限时允许全选全部可显示文件。全选框勾选状态按可显示文件集合计算，混合批次中全部可显示文件均已选择时显示全选并可取消；全选排除后显示「已排除 N 个路径无法安全显示的文件。」。
- 全选超限时仍允许逐项选择符合容量的文件。取消任意已选文件后立即重新计算所有候选项，符合条件的禁用项自动恢复；不自动取消其他已选文件。刷新列表、清空选择、切换批次或重新打开面板后不保留旧限制或提示。

### 13.3 请求正文容量计算

- 宿主 `POST /restore` 的 JSON 请求正文上限为 64 KiB = 65536 字节，实际请求为 `{ batchId, root, paths }`。计算以 `new TextEncoder().encode(JSON.stringify({ batchId, root, paths })).byteLength` 为准：65535、65536 字节允许，65537 字节拒绝；不得用 JavaScript 字符串 `length`、文件内容大小或文件数量估算。
- 增量公式为：`emptyRequestBodyBytes(batchId, root) + sum(serializedPathBytes(path)) + Math.max(0, paths.length - 1)`。空数组请求计入 `batchId`、`root` 与 JSON 固定结构；每条路径序列化字节数计入引号、JSON 转义和 UTF-8 多字节字符；多条路径之间计入逗号。当前已选大小只计算一次，候选项判断使用 `bytesAfterAdding = 当前字节数 + serializedPathBytes(candidate) + (已选数量 > 0 ? 1 : 0)`，避免为每个候选重复序列化完整选择集合。
- 缓存空数组请求体字节数（按 `batchId` 与 `root` 区分）与各路径 JSON 序列化字节数；刷新列表、提交后刷新和面板生命周期变化时清空缓存。实际发送与提交前校验使用全量 `requestBodyBytes` 计算，确保与容量判断及真正发出的请求正文一致。

### 13.4 提示与键盘交互

- 单项容量不足提示：「加入此文件将超过单次恢复请求的大小限制（64 KiB）。\n请分次选择恢复。」；全选容量不足提示：「本批次文件的路径信息总量超过单次恢复请求的大小限制\n（64 KiB），请分次选择恢复。」；路径不可显示提示为包含「设置 → 会话清扫 → 回收站」「打开回收站文件夹」「手动复制文件进行恢复」的分行指引（完整文案见 `restoreSelection.ts`），并提示保留回收站原始副本及记录；跨批次与整批不可显示也有各自独立文案。
- 禁用的复选框由外层文件行或全选容器承载鼠标悬停与键盘聚焦（`tabIndex=0`），使用 `role="tooltip"` 的固定定位浮层显示提示（`position: fixed`、`z-index: 1300`，宿主主题背景/文字/边框/圆角/阴影 token），避免被回收站滚动容器裁切；失焦、鼠标移出和 Escape 关闭提示。打开恢复确认时先隐藏提示，全局 Escape 在恢复确认、清理确认和发送确认处理之后才处理提示，不抢占确认框的键盘事件。
- 提示框默认显示在触发元素下方并保留 6px 间距；下方空间不足且上方充足时翻转到触发元素上方；上下空间均不足时选择可用空间较大的一侧，并将 `maxHeight` 限制在该侧可用高度内（至少保留 8px 视口安全边距，极小窗口按可用尺寸合理降级）。实际高度超过 `maxHeight` 时启用 `overflowY: auto` 与可交互的 `pointerEvents`，触发元素聚焦时可用方向键、PageUp/PageDown、Home/End 滚动阅读完整内容；无溢出时保持 `pointerEvents: none`。左右位置始终按实际提示宽度约束在视口安全边距内。
- Hook 在 `useLayoutEffect` 中测量提示框自然内容高度（`scrollHeight + (offsetHeight - clientHeight)` 作为 border-box 高度），首次未测量阶段不施加 `maxHeight` 约束，避免受限 DOMRect 高度被误当作自然高度；仅在测得的宽度或自然高度变化时更新状态，避免首屏跳动、无限渲染与重复测量循环。鼠标悬停和键盘聚焦共用同一测量与定位流程。提示打开期间窗口 resize 时重新读取触发元素矩形、视口尺寸，并按同一自然高度公式重新测量后重定位；连续缩放不会用受限高度覆盖自然高度。
- 捕获阶段 `scroll` 监听通过事件 target 判断来源：提示框自身或其后代滚动保持打开且不改变待关闭计时，鼠标已离开后的迟到内部 `scroll` 不得取消关闭；外部列表或窗口滚动立即安全关闭。提示框自身滚动与内部后代滚动均不关闭提示；`event.target` 非普通 DOM 节点时安全处理 `contains` 调用。
- 可滚动提示从触发元素移出后采用约 150ms 延迟关闭，允许鼠标跨越 6px 间隙；鼠标进入提示框或返回触发元素时取消关闭与待切换计时，鼠标最终离开提示框和触发元素后关闭。普通无需滚动的提示保持立即移出关闭。可滚动提示打开期间，鼠标进入相邻禁用行触发区时保留原提示并安排约 150ms 的可取消切换，以便鼠标穿过相邻行进入原提示框；停留后正常切换，键盘聚焦与同一触发元素保持即时响应。关闭及切换计时器均通过各自 token 与提示 key 防陈旧回调关闭或覆盖新提示，候选触发元素失效时安全关闭，并在提示关闭、切换、刷新、打开确认、切换页签或卸载时清理。Escape 始终立即关闭当前提示且不关闭分析面板。
- `resize` / `scroll` 监听在提示关闭、切换提示或组件卸载时清理；不残留失效定位或监听。
- 原始不可安全显示的路径不出现在可见提示、`title` 或无障碍标签中；禁用项使用 `not-allowed` 鼠标指针。已选统计旁仅在「当前批次已有选择且至少一个原本可显示未选项因容量被禁用」时显示「部分文件已达到单次恢复请求限制，请分次恢复。」；取消选择、仅全选超限但单项仍可加入、仅路径不可显示或跨批次禁用时不显示。提示放在底部统计列中并允许底部栏换行，按钮保持不收缩，不遮挡或替代恢复操作。

### 13.5 提交前最终验证与 HTTP 413

- 打开恢复确认和点击「确认恢复」发送请求前，`validateRestoreSubmission` 重新核对：请求批次和工作区属于当前批次；选择非空且无重复；请求路径与当前有效选择集合一致；确认快照的批次、工作区与路径仍一致；每条路径可安全显示且存在于当前批次；实际 JSON 正文不超过 65536 字节。校验失败时关闭确认并显示中文提示，绝不静默删除已确认的部分路径后继续提交。
- 校验实现只构建一次 `selectedSet` / `requestSet` 完成去重与 O(n) 集合一致性检查（快照仍按路径顺序逐项比较，不改变集合相等语义），并在入口仅序列化/编码一次请求正文，将同一字节数复用于错误返回、超限判断与成功返回；避免逐条扫描完整选择数组的 O(n²) `includes` 开销与重复的 `JSON.stringify` / `TextEncoder.encode`。
- 现有恢复确认快照（增加请求字节数）、提交锁、面板打开代次、列表刷新代次、选择指纹、批次绑定、迟到响应处理和键盘/焦点恢复机制保持不变。
- 客户端依赖 `postJSON` 抛出的可靠 HTTP `status` 区分错误：`status === 413` 时复用 `rejected` 回执并标记 `tooLarge`，显示「恢复请求内容过大，未移动或恢复任何文件。\n请减少勾选数量，分次恢复。」；清空选择、自动刷新列表一次、不自动重试、释放提交锁并沿用焦点归还到「刷新」。刷新失败时保留 413 回执并显示原有刷新失败重试提示。不依据不可靠的错误字符串匹配。
- HTTP 400/409 仍为预检拒绝；500、网络错误和非法 200 回执仍为结果未知；合法 200 回执的成功、部分成功、失败和待核实分类与严格逐项校验不变。

### 13.6 验收与测试覆盖

- [test/client.test.js](../test/client.test.js) 保留原有测试并新增 55 项场景：A01–A08 不可安全显示路径保护与提示、B01–B07 请求正文 UTF-8 字节边界（使用独立 `Buffer.byteLength(JSON.stringify({ batchId, root, paths }), 'utf8')` 验证测试数据与实际请求）、C01–C09 动态选择与全选保护、D01–D04 交互提示、E01–E04 恢复提交与异常分类、F01–F08 提示框视口定位（下方充足、上下翻转、左右/窄窗口边界、实际高度、键盘交互、resize/scroll 与监听清理）、H01–H07 提示框自然高度跨缩放保持、内部滚动不关闭、鼠标跨越间隙与计时器、键盘滚动与 Escape、返回触发元素取消延迟关闭、连续禁用行不抢占可滚动提示与迟到内部滚动不取消关闭、G01–G08 提交校验性能与安全回归（大规模合法选择、集合不一致、重复路径、快照顺序、安全分类、字节边界、线性访问量与单次序列化）。选择边界用例由多条合理长度的路径构造，避免依赖超长文件名。
- 本次仅完成自动化测试（最小 React 运行时中的 bundle 交互与模拟 HTTP），未在真实 DSH 界面验证悬停、键盘焦点、滚动容器裁切和主题效果；真实界面验收需另行进行。项目现已提供独立 TypeScript 类型检查（见 §14），`npm run typecheck` 覆盖现有客户端 TypeScript 模块；它仅做静态检查，不替代上述业务测试与 `npm run build:check` 的 esbuild 构建一致性验证。

## 14. 独立类型检查（TypeScript）

### 14.1 目的与依赖

- 目的：在 esbuild 转译/打包之外，由 TypeScript 编译器独立执行严格静态类型检查，尽早发现类型错误，并让类型错误阻止 CI 与 npm 发布。构建仍由 [scripts/build-client.mjs](../scripts/build-client.mjs) 使用 esbuild 完成，TypeScript 编译器只做 `noEmit` 检查，不生成 JavaScript、声明文件或 `tsbuildinfo`，不改变宿主加载方式和客户端运行时。
- 开发依赖：`typescript` 精确锁定 `6.0.3`（Apache-2.0，官方稳定版，Node.js >=14.17，兼容项目 `^24.22.3 || >=26.13.1`），记录在 `package.json` 的 `devDependencies`，仅本地开发与 CI 类型检查使用；不引入 `@types/node`、`@types/react`、`ts-node`、`tsx` 或额外类型检查/测试框架，也不增加运行时依赖。选择 6.0.3 而非最新稳定版 7.1.2：7.1.2 会引入 22 个平台二进制传递依赖；6.0.3 为稳定版且零传递依赖，支持所需编译参数，锁文件变更最小。升级前需重新评估兼容性、锁文件与 [test/typecheck.test.ts](../test/typecheck.test.ts)。
- 项目当前仍为零运行时依赖。`test/typecheck.test.ts` 继续由 Node.js 原生 TypeScript 执行能力直接运行，不纳入浏览器端 `tsconfig.typecheck.json`。

### 14.2 配置（tsconfig.typecheck.json）

`tsconfig.typecheck.json` 当前入口仅为 `src/client/**/*.ts`，排除 `node_modules` 与 `dist`。

- `target: ES2022` / `module: ESNext` / `moduleResolution: Bundler` / `lib: ["ES2022","DOM"]`：与现有 esbuild 的 es2022 浏览器构建目标和客户端纯逻辑环境一致；DOM 提供 `TextEncoder` 等浏览器类型。
- `types: []`：不向客户端 TS 模块引入 Node.js 全局类型。
- `strict: true`、`noCheck` 未启用、`skipLibCheck: false`：启用完整严格检查；`noEmit: true`、`incremental: false`：不生成 JavaScript、声明文件或 `tsbuildinfo`。
- `allowJs: true` + `checkJs: false`：允许 TS 引用现有 JS 模块（如 `restoreSelection.ts` 引用 `../../diagnostics.js`），不对现有 JS 做全量严格检查。
- `allowImportingTsExtensions: true`：允许显式导入 `.ts` 模块；`isolatedModules: true`、`verbatimModuleSyntax: true`、`forceConsistentCasingInFileNames: true`、`noFallthroughCasesInSwitch: true`：与 esbuild 单文件转译和跨平台文件名大小写约束兼容。
- 不新增根 `tsconfig.json`，避免影响 esbuild；首期不启用 `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes`。

### 14.3 使用与开发流程

- 修改客户端 TypeScript 文件后运行 `npm run typecheck`；该命令调用项目本地 `tsc --project tsconfig.typecheck.json`，新增的 `src/client/**/*.ts` 会自动纳入检查。
- 新增客户端 TypeScript 模块可使用 `.ts` 扩展名显式导入，继续通过现有客户端入口与 esbuild 构建脚本打包。修改客户端源码后仍需运行 `npm run build` 更新 `dist/client.js`，并用 `npm run build:check` 验证产物一致。
- 仍需运行对应业务测试或 `npm test`，以及 `npm run check` 与 `npm run build:check`。新增模块优先使用 TypeScript，已有 JavaScript 模块继续使用 JavaScript。不为通过类型检查而改动业务逻辑、弱化配置或添加无依据忽略指令。
- 首次引入客户端 JSX（`.tsx`）或宿主 `.ts` 时，须同步补齐相应的类型检查、构建、测试、CI 与发布验证。

### 14.4 CI、发布与验收测试

- `.github/workflows/ci.yml` 在 `npm ci` 之后、`npm run check` 之前新增独立步骤 `Type check TypeScript modules`（`npm run typecheck`），适用于现有 Ubuntu/Windows 与 Node.js `24.22.3`/`24.x`/`26.13.1`/`26.x` 全矩阵。
- `.github/workflows/publish.yml` 同样在 `npm ci` 后、`npm run check` 前执行 `npm run typecheck`，类型错误会阻止后续构建一致性检查、测试、工作区干净检查与 `npm stage publish` 待审批提交；OIDC Trusted Publishing、权限、环境与 action 固定版本保持不变。
- 本地验证顺序与 CI 一致：`npm ci` → `npm run typecheck` → `npm run check` → `npm run build:check` → `npm test`。
- 新增 [test/typecheck.test.ts](../test/typecheck.test.ts) 共 22 项工程回归测试 TS01–TS22：本地编译器与锁文件一致、独立命令、严格配置解析、既有 TS 模块纳入、新增嵌套 TS 自动纳入、DOM/严格类型检查、TS2322/TS2741/TS7006/TS18047/TS2345/TS2307 诊断、TS 引用 JS 且不严格检查 JS、不生成 JS/声明/tsbuildinfo、`dist/client.js` 哈希不变、仅开发依赖、CI/发布门禁与 `npm test` 接入。该文件由 Node.js 直接执行，不纳入 `tsconfig.typecheck.json`。
- 当前验收基线见 §9。

## 15. 真实 DSH 双平台集成测试

### 15.1 目的与边界

- [test/integration/](../test/integration/) 是独立于根目录开发依赖的长期集成测试工具链：在 GitHub Actions 的 Windows 与 Linux 托管运行器上，从指定插件源码提交生成唯一候选包，再分别安装到完全隔离的临时 DSH 实例，验证真实宿主加载、工具注册、只读 HTTP 路由、真实 Chromium 客户端、冷启动以及运行时独立性。它不开发业务功能，不改插件运行时依赖，不进入正式 npm 包的发布文件清单。
- 工作流 [.github/workflows/dsh-integration.yml](../.github/workflows/dsh-integration.yml) 仅支持 `workflow_dispatch`，参数 `plugin_sha` 是必填的 40 位小写 Git 提交 SHA，必须明确指定本轮要验证的插件源码提交；核对默认值与目标提交是否一致，验证其他提交时显式传入对应 SHA。权限只有 `contents: read`，所有 Actions 固定完整 commit SHA，checkout 禁用持久凭据，矩阵 `fail-fast: false`；不包含 npm publish、Release、推送或 `continue-on-error`。
- 执行链：`infrastructure-test`（校验输入、安装工具、通过 `environment-record.ts` 生成规范环境记录、类型检查、T01–T38 / S01–S38 回归、生成并校验原始证据清单，再经白名单 staging 上传）→ `package`（在独立检出中验证版本与提交、`npm ci`、类型检查、构建/入口检查、实际 `npm pack --json`，仅生成一次候选包并上传）→ `integration`（Windows/Linux 各下载同一候选包、重算 SHA-256、真实安装与验证）→ `summary`（即使上游失败也执行，检查所有必需 Job、用例、哈希、JSON 结构与证据完整性，未全部通过则以失败退出）。全部证据 Artifact 保留 30 天。
- Artifact 只按当前 `github.run_id` 与 `github.run_attempt` 的精确名称下载/上传，summary 只读取固定目录，不按目录前缀自动挑选；因此只支持完整重跑。只重跑失败 Job 的部分重跑无法为本 Attempt 提供全部精确名称 Artifact，会安全失败并给出缺失/绑定诊断，不会跨 Attempt 混用旧证据。`workflowSha`、候选 `sourceSha` 与候选包 `candidateSha256` 分开绑定；package Job 输出缺失时 summary 必须失败，不能回退为 Artifact 自报哈希。

### 15.2 工具依赖与配置

- [test/integration/package.json](../test/integration/package.json) 与独立 [package-lock.json](../test/integration/package-lock.json) 精确锁定：`@deepseek-ai/dsh@0.4.0-rc.2`（同一精确版本用于两平台；插件最低兼容宿主仍为 `0.4.0-rc.1`）、`playwright@1.66.1`、`pnpm@11.29.1`（DSH `plugin` 命令转发所需，不全局安装）、`typescript@6.0.3`、`yaml@2.9.1`、`@types/node@24.19.5`。运行时仍为零 npm 依赖。当前安装的 `@deepseek-ai/dsh@0.4.0-rc.2` 与锁文件中的同版本包均声明 `engines.node` 为 `^24.22.3 || >=26.13.1`，与根 `package.json` 及独立 `test/integration/package.json` 的 Node 范围一致；主包、集成包及两份锁文件的自身版本为 `0.9.1`。
- [test/integration/tsconfig.json](../test/integration/tsconfig.json) 独立设置 `strict: true`、`noEmit: true`、`types: ["node"]`、`lib: ["ES2023", "DOM"]`（Playwright 类型需要 DOM）、`skipLibCheck: false`、`incremental: false`，只检查 `test/integration/*.ts`，不生成 JS、声明或 `tsbuildinfo`。现有浏览器端 `tsconfig.typecheck.json` 不纳入这些 Node.js 测试脚本。
- 本地独立工具命令：

```sh
cd test/integration
npm ci
npm run typecheck
npm test
npm run validate:workflow
```

- `infra-cases.ts` 是基础设施用例的单一事实来源：T01–T38 与 S01–S38 的编号、名称、分组只在此定义，测试执行计划、fixture 和 `summarize.ts` 必需用例清单均从它派生；`integration.test.ts` 的 `infraTest(id, run)` 不再携带重复名称参数；运行时校验重复、缺失实现、未声明注册和缺失执行结果。该模块无依赖、无副作用，不加载 `node:test`、Playwright 或 DSH，保证 package/summary Job 不安装集成工具依赖也能导入。
- `integration.test.ts` 覆盖 T01–T26 既有回归、T27–T38 及 S01–S38 异常场景：跨平台/跨 Run/跨 Attempt/跨提交证据绑定、PNG 结构、基础设施原始日志、可信 Job 输出缺失、JSON Authorization 与多 Cookie 脱敏、白名单 staging 与链接越界、冷启动进程/端口/浏览器前置条件、自定义 `DSH_HOME` 重叠、`resolve` 后目标变化与 F02 可观测事实、完整 `GET /retention` sweep 状态与延迟宿主日志、跨平台单行 Node 环境入口（含 Windows PowerShell 真实解析与执行）、规范 `process.arch`/`process.platform` 环境记录、结构化 JSON 脱敏与幂等性、嵌套 Cookie/Authorization 脱敏、安全布尔/计数字段（`credentialKeysPassed`/`credentialKeyCount`）保真、非法 JSON/超深结构安全拒绝、完整 raw→staging→summary→staging 链路与重算清单仍拒绝的语义破坏反例，以及单一用例名称来源校验。基础设施测试可用临时 fixture、伪 HTTP 响应和测试子进程；它们不替代真实 DSH 验证。
- 基础设施测试的 CLI 子进程仅继承运行所需的系统环境和显式 fixture 输入。工作流元数据由测试进程保留，用于生成基础设施结果。Actions 文件命令仅在测试显式指定独立临时文件时可用。Windows 证据结构和旧版脱敏反例始终使用可移植 fixture 本地验证。S35–S38 核对工作流目标、独立锁文件、实际安装版本、双平台证据版本绑定和插件最低兼容范围。历史 rc.1 证据使用当时的源码及用例目录重放。

### 15.3 候选包与真实 DSH 隔离机制

- `prepare-package.ts` 必须从包含 `.git` 的干净独立源码目录运行：校验 `HEAD` 完全等于 `--expected-sha`、版本 `0.9.1`、`git status` 前后干净，依次执行 `npm ci`、`npm run typecheck`、`npm run build:check`、`npm run check`，实际执行一次 `npm pack --json`（不得用 `--dry-run` 代替），把 `.tgz` 输出到源码外并计算 SHA-256。候选包会被解压检查必要文件、导出、宿主运行时依赖、locale、图标及禁止进入发布包的开发/凭据文件。包 Job 通过 Job Output 向下游传递可信的 SHA-256 与源码 SHA；下游必须重新计算 `.tgz` 哈希并严格比较。
- `run-integration.ts` 只在 OS 临时目录下创建本次运行根，所有 `DSH_HOME`、profile、`HOME`/`USERPROFILE`、`APPDATA`/`LOCALAPPDATA`、工作区、文档目录、临时目录、浏览器数据与进程配置都在该根下；用官方 `workspace-controller.documentsDirectory` 配置 `--patch` 覆盖默认文档目录，避免读写真实用户目录。隔离检查同时保护当前显式 `DSH_HOME`、默认 `~/.dsh` 与捕获的原始 HOME，拒绝相同、包含、被包含或经链接解析重叠的目录；对合成会话、缓存、patch、浏览器临时目录等实际写入/清理路径在操作前复核，拒绝路径穿越与符号链接/目录联接。DSH 与 Chromium 只继承最小环境变量白名单，不传入 GitHub/npm/模型令牌或完整环境变量。PID 登记在本次实例的注册表中，只有确认进程退出后才释放登记；按注册 PID 及进程树清理，单个清理步骤失败不阻止后续独立清理，禁止按进程名全局结束。
- 首次实例关闭必须同时确认宿主退出、原监听端口释放、Chromium 退出、临时 profile 清理且首个 PID 注册表为空，才能修改合成会话 fixture 或启动冷启动实例；任一条件失败即阻断冷启动并保留失败证据。C07 在 10 秒稳定窗口后除 `retention?policyOnly=1` 外，还同源请求完整 `GET /retention`，校验 policy/defaults/trash/file/sweep 协议，拒绝 failed、incomplete、policy-unavailable、busy、缺失、类型错误及 trash 不可用。`sweep: null` 仅表示未记录异常，不宣称清退函数必然执行成功。`startup.log` 与 `restart.log` 保留 initial、stability/post-verify、pre-stop、post-stop 各阶段带时间戳/PID/端口/清理信息的完整脱敏宿主输出；延迟阶段的插件初始化、清退和真实宿主错误会阻断通过，无关宿主警告不被误判为插件失败。
- 集成工具链目标为 DSH `0.4.0-rc.2`，通过 `dsh plugin --profile web add <候选.tgz>` 安装并自动启用候选 bundle，另安装仅用于读取真实宿主状态的测试观察插件（不模拟插件、不伪造响应）。Web 用 `--no-open --host 127.0.0.1 --port 0` 启动，一次性 token 只存在于内存并用于浏览器正常换取 Cookie；所有日志、URL 与诊断在写入证据前脱敏。HTTP 验证在已认证 Chromium 同源上下文中发起，检查状态码、JSON 类型、协议形状、无重定向登录页；未认证请求必须被 401/403 拒绝。
- 在 `0.4.0-rc.1` 的真实双平台验收中，空白新会话不渲染会话头部操作区，侧边栏空白行也没有会话菜单，因而插件的分析入口不可见。测试先通过真实界面点击“新会话”创建空白会话，停止实例后在隔离的 `DSH_HOME` 中为该会话追加最小合成的 `turn/start(turn=1)` / `turn/end(interrupted)` 标记并清理投影缓存，再于冷启动中从该合成非空白会话的真实头部入口打开分析面板。当前集成流程继续采用此 fixture 验证非空白会话入口，D04 的空分析面板状态也基于该 fixture；空白会话本身的入口行为不在当前自动化覆盖范围内。该 fixture 不发送会话消息、不调用模型，创建方式与原因写入 `synthetic-session.json`；不复制任何真实会话或回收站数据。

### 15.4 正式用例、证据与报告

- 包 Job 覆盖 A01、B01–B07；Windows 覆盖 A02、A04–A05、C01–C08、D01–D07、E01–E03、F01–F03，Linux 覆盖 A03、A04–A05 及相同 C/D/E/F 用例；B08 由汇总 Job 核对 Windows 与 Linux 下载的是同一 SHA-256 候选包。每个平台用例必须实际执行并 PASS；缺项、重复、未知编号、平台归属错误、FAIL、BLOCKED、SKIP 或 NOT_APPLICABLE 都不会被视为整体成功，`summary` 必须以失败退出。
- D06/D07 在隔离临时环境中构造合成回收站批次与工作区原件（两个路径、不同大小的副本），不复制真实用户数据。前置 C08 冷启动及清理、D03/D04/D05 必须 PASS，并且 D05 冷实例端口、进程与浏览器清理完成后才创建 fixture。任一条件失败则 D06/D07 记为 BLOCKED 而不继续。D06 通过真实界面选择单个副本，先打开独立永久删除确认框并取消，确认零 `/trash-delete` 请求、选择保留，且磁盘、清单、版本、工作区原件均未变。随后再次打开确认并确认一次，校验同一来源 `POST /trash-delete` 携带真实 `batchId`、`root`、`revision` 与精确路径，返回 200 且 `deleted`、`failed`、`pending`、`freedBytes` 与磁盘一致。未选副本与工作区原件保持不变，清单、列表、容量与 `revision` 更新。D07 通过真实界面全选剩余副本并确认删除，校验第二次请求使用新 `revision`，界面、列表与容量归零，批次目录移除。随后停止该阶段所有 DSH 与 Chromium 进程，确认端口释放、注册表为空，再重启同一隔离 `DSH_HOME`、profile 与工作区，在真实面板复验空态、容量零、批次目录与磁盘副本不存在、工作区原件未变且宿主日志无异常。D02 汇总全部阶段的插件运行时诊断，F01、F02 覆盖新增阶段的进程、端口与隔离事实。
- 每个平台证据白名单包含 `environment.json`、`isolation-check.log`、`isolation-facts.json`、`install.log`、`startup.log`、`cold-startup.log`、`plugin-registration.log`、`http-results.json`、`browser-console.log`、`restart.log`、`cleanup.log`、`candidate-verification.log`、`results.json`、`screenshots/{settings,analysis,trash}.png`、`synthetic-session.json` 与重新生成的 `evidence-sha256.csv`；汇总包含 `summary.json`、`summary.md` 与 `evidence-sha256.csv`。不直接上传整个 `DSH_HOME`、用户目录、环境变量、浏览器存储或认证材料。
- `upload-staging.ts` / `prepare-upload.ts` 只按显式白名单复制允许的文件到全新 staging 目录，工作流四个 Job 均通过单行 `node test/integration/prepare-upload.ts` 与环境变量（`ARTIFACT_KIND`、`EVIDENCE_DIR`、`UPLOAD_STAGING_DIR`，继承顶层 `EXPECTED_VERSION`）调用，且拒绝缺失、非法或与 CLI 冲突的输入，避免 Windows/Linux shell 语法差异。JSON 文件按 parse → 递归结构化脱敏 → stringify → re-parse → `evidence-json.ts` 结构校验 → 残留扫描 → 写入 → 回读解析/校验处理；仅对合法类型的 `credentialKeysPassed`（布尔）、`credentialKeyCount`（非负整数）和 `credentialKeys`（安全环境变量名数组）保留原值，非法类型或超深/超限结构明确阻断并写入 `upload-report.json`。文本自动脱敏后再次扫描残留认证模式，嵌套序列化 JSON 与转义 Cookie/Authorization 均做结构化脱敏且保持幂等；候选包 `.tgz` 与 PNG 只做结构与字节完整性校验，绝不按文本改写。符号链接/目录联接不跟随，非白名单调试文件不进入上传目录；测试失败时仍可保留经过脱敏的白名单诊断。`browser-console.log` 区分插件相关异常与宿主无关信息；所有文本证据在 staging 前重新脱敏并重新生成最终清单。
- `environment-record.ts` 仅依赖 Node.js 运行时生成规范 `environment.txt`（`arch`、`node_platform`、`platform`、`runner_os`），拒绝 `x86_64` 等非规范值或错误平台，并通过 Node 执行 `npm-cli.js`（或校验 `NPM_VERSION` 语义版本）获取 npm 版本；`workflow.ts` 静态校验顶层 `env`、四类单行 staging 步骤、`environment-record.ts` 步骤以及矩阵共享步骤的无换行/无 Bash 续行/无 shell 特定语法约束。
- `summarize.ts` 输出的 `summary.json` 固定包含 `schema: 1` 与 `kind: 'integration-summary'`，并必须同时验证：固定目录与当前 Run/Attempt 绑定、`results.json`/`environment.json`/实际 `process.platform`/观察器平台/runner OS/A02 或 A03 一致性、Workflow/候选源码/候选包哈希绑定、可信 package Job 输出、候选包内容与文件清单、PNG 签名/IHDR/CRC/IDAT/IEND/尺寸、基础设施 `environment.txt`（含规范架构与平台）/`typecheck.log`/`infrastructure-test.log`/`infrastructure-results.json` 及清单、package 与平台关键日志（含 `isolation-facts.json` 与 `cold-startup.log`）、全部 JSON 结构校验与残留扫描、F02 布尔/计数与事实校验、Manifest 覆盖与符号链接拒绝。失败时仍写出 `summary.json`、`summary.md`（overallStatus=FAIL、明确失败原因、B08 结果）但进程退出码非零。
- 本地第一阶段证据与本机可行性探测统一放在 `%TEMP%\dsh-session-tidy-issue4-integration-<时间戳>\` 的独立目录中（`00-baseline`、`01-red`、`02-green`、`03-refactor`、`04-local-regression`、`05-github-actions`、`06-protected-hashes`、`07-summary`），不覆盖旧证据。复审返工证据分别放在独立的 `%TEMP%\dsh-session-tidy-issue4-phase1-rework-<时间戳>\` 和 `%TEMP%\dsh-session-tidy-issue4-phase1-rework2-<时间戳>\`（含基线、Red、各问题域 Green、Refactor、证据链路验证、Windows 真实回归、根目录回归与完整性）。真实 GitHub Actions 运行不由本地脚本触发；必须在主控获得推送授权并明确通知第二阶段后，由主控受控触发并归档 Run ID、Attempt、Job/Step 结果、Artifact 与下载证据；模拟双平台汇总 fixture 不能冒充真实 Linux/双平台加载证据。

## 16. 回收站永久删除（0.9.0 #6）

本节记录 0.9.0 的 D1–D4 实现与验证事实。永久删除仅作用于用户明确选择的回收站副本，不改变工作区原文件，也不修改自动清退策略。自动清退策略仍由设置决定。

### 16.1 批次版本与只读列表

- `GET /plugins/dsh-session-tidy/trash-batches` 的每个有效批次新增 `revision` 字段（64 位小写十六进制 SHA-256），与 §3.4 的清单和目录树只读校验一起返回。列表仍严格只读，不创建目录，不清退，不对账写入，不修改清单。
- `revision` 由 `session-tidy-trash-revision-v1\0`、原始清单文本、清单文件强身份指纹（设备、inode、size、mtime、ctime 等）与按路径排序的每个登记副本强身份指纹计算。清单字节、清单文件身份或任一登记副本的身份变化都会得到不同版本。预检与逐项删除前会再次核对强身份。v1 清单未记录内容哈希，删除只核对清单与强身份，不检查副本内容哈希，因此同时保持 inode 与全部已记录 stat 字段不变的内容改动无法识别（与现有恢复校验的限制一致）。
- 面板读取列表时校验 `revision` 格式，缺失或非法版本不能提交永久删除。刷新列表后版本变化会使旧确认失效。批次只在成功永久删除部分副本后重写 `manifest.json`，剩余副本的 `revision` 随之变化，旧版本请求返回 409，不能重放。

### 16.2 HTTP 契约与错误状态

`POST /plugins/dsh-session-tidy/trash-delete` 经与 `/restore` 相同的逐请求准入与 `readJsonBody`（64 KiB 上限）。请求与成功回执示例：

```json
{
  "batchId": "batch-b",
  "root": "E:\\work\\demo",
  "paths": ["out/report.txt"],
  "revision": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

```json
{
  "batchId": "batch-b",
  "deleted": [{ "path": "out/report.txt", "size": 512 }],
  "failed": [],
  "pending": [],
  "freedBytes": 512
}
```

部分失败时未删除项列入 `failed`，待核实项列入 `pending`（同样为 `{ path, error }`）。`deleted` 与 `freedBytes` 只包含已确认删除的副本。宿主对请求体只提取 `batchId`、`root`、`paths`、`revision`，额外字段被忽略。响应不返回回收站物理路径、内部记录、堆栈或工作区文件内容。

| 状态码 | 触发条件与响应 |
|---|---|
| 200 | 已进入执行并返回逐项回执，可为全部成功、部分成功、全部失败、待核实或执行阶段逐项失败。预检失败和校验失败不会进入该路径 |
| 400 | JSON 解析失败（`body is not JSON`）或字段、路径校验失败。要求 `batchId`、`root`、非空 `paths` 与非空且无首尾空白的 `revision`。路径须为规范正斜杠相对路径，无重复或大小写冲突，且精确属于该批次。零删除，错误为白名单诊断 `{ error }` |
| 401 / 403 | 逐请求准入在任何正文解析或回收站 I/O 前拒绝。401 回纯文本 `unauthorized`，其余 403 回纯文本 `forbidden`，均带 `cache-control: no-store`，不返回 JSON |
| 405 | 非 POST 请求，返回 `{ error: "POST required" }` |
| 409 | 批次不存在或失效、工作区 `root` 不符、`revision` 过期或不匹配、清单或目录树或副本身份变化、批次目录含额外条目、占用中或存在待核实冲突。预检整批零删除，错误为白名单诊断 `{ error }` |
| 413 | 正文超过 64 KiB，立即返回 `{ error: "body too large" }`，不再解析业务或进入删除。后续正文按 §6 有界丢弃（16 MiB 或 10 秒资源限制），不改变 64 KiB 准入上限 |
| 415 | `content-type` 不是以 `application/json` 开头，返回 `{ error: "application/json required" }` |
| 500 | 预检或执行前的底层 I/O 或意外异常，返回脱敏通用 `{ error: "operation failed" }`（或白名单诊断），不暴露路径、堆栈或内部标记 |

客户端容量判定独立于恢复请求。它按实际 `JSON.stringify({ batchId, root, paths, revision })` 的 UTF-8 字节数计算，边界为 65535 和 65536 允许、65537 拒绝。空数组基线单独缓存（含 `batchId`、`root`、`revision`），再累加每条路径的 JSON 序列化字节与逗号分隔符。恢复请求容量计算不包含 `revision`，两套判定互不替代。逐项勾选仍受恢复请求 64 KiB 限制约束。永久删除按钮在版本合法、选择非空、无在途操作且删除正文不超过 65536 字节时可用，超限禁用，且不自动截断、拆分或静默重试。打开确认和点击「确认永久删除」前会再次校验批次、工作区、版本、路径、快照顺序与完整正文大小。宿主若仍返回 413，面板明确提示删除请求内容过大、未删除任何文件，并清空选择、刷新列表一次，不显示结果未知或待核实，也不自动重试。

### 16.3 逐项回执与状态分类

- 服务器仅在 `startOperation(batch, 'delete', ...)` 与删除前预检通过后进入执行。逐项 `unlinkSync` 前核对目录身份、操作记录一致性、清单与副本强身份。某项失败且该副本仍未改变时停止后续删除并逐项标记 `failed`，已确认删除项保留在 `deleted`。若删除中途无法确认副本状态、操作记录被改动、清单重写或空目录清理失败，则保留证据并返回待核实回执（`deleted` 为空、`pending` 覆盖全部选中路径、`freedBytes` 为 0）。`startOperation` 发布失败返回 500 且不开始删除。
- 仅已确认删除的条目从 v1 清单移除并重算 `bytes`。仍有剩余副本时清理已空父目录并原子重写清单。全部删空时移除 `manifest.json`、空 `files` 目录、操作记录及批次目录。工作区原文件从不参与上述流程。
- 客户端先校验 200 回执结构。`batchId` 必须一致，`deleted`、`failed`、`pending` 须无重复且恰好覆盖全部请求路径，路径可安全显示，`deleted[].size` 与确认快照中该路径大小一致，`failed` 和 `pending` 错误文本非空，`freedBytes` 为安全非负整数且等于 `deleted` 大小之和。否则按结果未知处理且不应用回执。状态优先级为 `pending`（存在任一待核实项）→ `success`（全部删除且无失败）→ `partial`（有删除且有失败）→ `failed`（全部未删除）。待核实提示优先并保留所有明细。400 和 409 显示拒绝诊断与未删除提示。413 按 64 KiB 独立判定显示专用过大提示。500、网络中断或非法 200 回执记为 `unknown`，不自动重试，只刷新一次列表供核对。刷新失败保留删除回执并单独提供刷新重试。

### 16.4 互斥、单飞锁与确认代次

- 恢复与永久删除共用回收站操作在途状态和单飞锁。任一操作在途时两个提交入口均禁用，重复点击、旧确认回调重放或跨关闭重开都不会再次发送请求。确认框提交中禁用按钮并阻止取消、Esc 或遮罩关闭。迟到响应由当前面板打开周期（opening）与尝试代次核对后丢弃。恢复与永久删除确认框互斥，也不能与清理确认或发送确认同时打开。
- 永久删除确认快照绑定打开周期、回收站页签、批次 ID、工作区、创建时间、`revision`、路径顺序与选择指纹、列表刷新代次、文件数、总字节、恢复请求正文大小与删除请求正文大小。选择变化、刷新、切页签、关闭重开或版本变化会使未提交确认失效，旧点击处理器会被同步复核拒绝。取消、Esc 或遮罩后焦点回到「永久删除所选」。有效提交完成（含拒绝、未知、待核实）后焦点回到顶部「刷新」。面板关闭重开、迟到响应和独立刷新不抢焦点。
- 永久删除按钮与恢复共用单批互斥选择，支持勾选单项和全选整批（含最新受保护批次），没有跨批次或一键清空全部入口。确认框默认焦点在「取消」，显示批次工作区、时间、文件数、总大小，以及不可恢复、不影响工作区原文件的说明。提交后列表刷新并清空旧选择。

### 16.5 中断隔离、启动对账与自动清退边界

- 删除操作记录 `kind: 'delete'` 保存原始清单及身份、批次与 `files` 目录身份、选中项，`workspace: null`。启动对账和每轮清扫前对账遇到删除记录时直接按待核实保留，不续删，不重写清单，不根据清单猜测中间状态，也不自动删除残留副本和记录。
- 中断的删除批次保留在磁盘上，但被 `pendingBatches` 识别为待核实。该批次自身不进入只读有效列表、容量统计与清退候选，恢复和再次永久删除也会因目录布局不符或待核实状态返回 409。删除不触碰工作区原文件。合法 `kind: 'delete'` 记录不会产生工作区路径冲突（`pendingConflicts` 跳过合法删除记录），同一工作区的其他批次仍可正常移入和恢复。损坏或无法校验的记录仍按原有保守规则隔离其工作区。极端二次 I/O 故障下，例如操作记录已移除后目录删除失败且重新登记也失败，可能无法恢复原操作记录，回执为待核实。该批次需人工核对目录、清单与操作记录后再处理。
- 自动清退与永久删除是两套入口。自动清退只在启动约 3 秒后或工具 `purge` 生成已确认清单后触发，按 30 天或 1 GiB（或配置值）整批清理旧的有效批次，始终保护最新有效批次并排除异常、待核实批次。永久删除由用户在面板逐批核对后主动触发，可删除最新保护批次和任意选中的清单副本，完成后更新或移除批次，不触发自动清退。`/trash-delete`、面板刷新、恢复或删除操作不触发清退。保存设置可修改保留策略，但不会立即清扫，新策略在下次启动或工具确认移入回收站时生效。

### 16.6 真实 DSH 集成覆盖（D06/D07）

D06/D07 的合成隔离 fixture、真实界面取消与确认删除流程、重启复验及证据要求见 §15.4。隔离边界、候选包和证据脱敏规则见 §15.1 至 §15.3。

### 16.7 当前验收与测试覆盖

根目录测试覆盖见 §9 测试表（`trash.test.js`、`plugin.test.js`、`client.test.js` 行），当前验收基线见 §9。集成测试见 §15。

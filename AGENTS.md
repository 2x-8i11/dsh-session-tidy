# AGENTS.md — dsh-session-tidy

若仓库根目录存在 `AGENTS.local.md`，开始工作前须一并读取。本地约定不得放宽项目安全与授权要求。

## 项目概述

DSH 插件 **会话清扫**（**Session tidy**，包名 `@2x-8i11/dsh-session-tidy`）盘点会话产物，给出保留、待定或清理建议，确认后移入可恢复的回收站。[宿主](src/index.js)负责扫描、判定、模型调用和回收站操作，[客户端](src/client/)经同源 HTTP 访问宿主，负责面板、设置、确认和状态展示。标题栏和侧边栏会话菜单均可打开 `shell.overlay` 分析面板。详见[开发文档](docs/DEVELOPMENT.md)。

## 核心业务与安全约束

- **会话隔离**。宿主通过 `llm.prepareCall` 直调模型，使用合成 `sessionId` `cleanup-review`。基础策略仅用文件和会话元数据，显式启用深度分析时才向模型提供只读对话摘录。分析不得写回任何会话，禁止调用 `session.append`、`agent.inject()` 或 `followup()`。
- **显式交由会话处理**。「交由被分析会话自行处理...」是独立入口，展示目标并经用户确认后，才用 `remote.session.prompt` 将清理流程作为一条用户消息排入目标会话，写入该会话的历史与上下文。发送不移动文件，实际清理须在该会话内另行确认。
- **HTTP 清理校验**。`POST /purge` 必须校验已完成且仍有效的 `analysisId`、当前清单 `digest` 和全部所选路径。任一路径不在该清单内即整批拒绝。
- **工具清理校验**。`cleanup_files` 的 `purge` 每次为目标会话重新生成清单，以该清单校验请求路径，逐项报告清单外路径，只移动命中项。两种入口均经 `moveToTrash`，拒绝越界、链接和非普通文件，禁止提供直接删除路径。
- **勾选与确认**：默认全不勾。「选中建议清理」包含全部建议清理项（含时间近似项）。时间近似项须在行内醒目标注「时间近似」，确认框单列「其中 N 条时间近似」。
- **判定与降级**：优先用工作区 `.dsh/cleanup.json` 的 keep/purge glob，再用结构信号（临时或产物目录、日志或备份后缀、根目录文档），不写死目录名。模型超时、无法解析或无路由时标注「模型未复核」并注明原因，规则结果不得冒充模型结论。

## 工程规范

**模块与依赖管理**

- 项目采用纯 ESM，优先使用宿主提供的能力及 Node.js 原生 API。
- 新增模块优先使用 TypeScript（`.ts`）。已有 JavaScript 模块继续使用 JavaScript（`.js`、`.mjs`），修改时保留原文件格式，不迁移到 TypeScript。
- 默认保持零运行时依赖，避免为简单功能引入第三方库。
- 当成熟第三方库能够显著降低实现复杂度、维护成本或安全风险时，可在评估兼容性、许可证、包体积及维护状态后，经用户确认引入。
- 构建、测试等开发依赖按需引入，不增加宿主运行负担。
- `npm run typecheck` 使用 `tsconfig.typecheck.json` 独立执行严格静态检查，当前入口仅为 `src/client/**/*.ts`，不生成 JavaScript、声明文件或 `tsbuildinfo`。首次引入客户端 JSX（`.tsx`）或宿主 `.ts` 时，须同步补齐相应的类型检查、构建、测试、CI 与发布验证。
- 禁止以弱化严格检查配置的方式绕过类型错误（如 `strict: false`、`noCheck`、`skipLibCheck: true`、`@ts-nocheck` 或无依据的 `@ts-ignore`）；现有 JavaScript 文件不强制迁移。
- Node.js 支持范围跟随项目所兼容的 DSH 官方发布版本，以官方 `@deepseek-ai/dsh` 包的 `engines.node` 为依据。调整宿主兼容范围或发布新版本时，同步核对 `package.json`、锁文件、开发文档及 CI 测试矩阵。未经确认，不自动提高最低版本要求。

**实现约束**

- 独立实现所需功能，不得整体 fork 其他插件。扩展预留须经用户确认方可实现。
- **配置隔离**：仅用插件自己的 `config.json`，分析与回收站设置走 `/preferences`、`/retention`。读旧值后只合并对应分区（`panel`、`analysis`、`trash`），经临时文件和 `rename` 原子写入。
- **模型调用**：设单次硬截止（abort + grace）与任务看门狗，支持取消。流式结果用 `deltas || blocks`，禁止拼接 `text-delta` 与 `block-end`。
- **HTTP**：仅挂 `/plugins/dsh-session-tidy/*`，逐请求用 `connection.requestRejection`，回退到同源或回环校验，禁止调用 `connection.admit()`。
- **React**：最小测试运行时不展开嵌套函数组件。`Panel` 与 `SettingsPage` 用直接渲染函数或自定义 hook 拆分。effect 依赖项须在 effect 前声明，避免 TDZ。
- **UI**：中文文案，沿用宿主 `--dsw-alias-*`、`--dsw-radius-*`、`--dsw-elevation-*`、`--dsw-mask-blur`。图标均用内联 SVG，禁用 `dsh-client-ui-primitives`、自定蓝色和固定 rgba 底色。

## 构建与测试

- 当前宿主 JavaScript 入口 `src/index.js` 可直接加载。可按需引入宿主 TypeScript 类型检查以及编译或打包，确保发布产物可在受支持的 Windows、Linux 环境中由相应版本的 DSH 和 Node.js 加载。
- 客户端按面板、设置、图标、主题、API 等拆分 ES 模块，由[构建脚本](scripts/build-client.mjs)用开发依赖 `esbuild` 打包到 `dist/client.js`。修改 `src/client/*` 后运行 `npm run build` 更新产物，或用 `npm run build:check` 校验产物。修改客户端 TypeScript 文件后同时运行 `npm run typecheck`。`npm run check` 检查产物存在与宿主导出。
- 测试逐文件直跑（`node test/<file>.test.js`），按风险选最小充分范围。
  - 纯文案或样式：`node --test-name-pattern="..." test/client.test.js`。
  - 客户端交互：`node test/client.test.js`，以最小 React 运行时执行 bundle。
  - 单后端模块：直跑对应文件。跨模块、清理逻辑或安全机制：`npm test`。
- 真实 DSH 集成测试位于独立目录 `test/integration/`，使用独立锁文件与严格类型检查；不接入根目录 `npm test`。基础设施回归用 `cd test/integration && npm ci && npm run typecheck && npm test`，工作流结构用 `npm run validate:workflow`。T01–T38 / S01–S38 用例目录由 `test/integration/infra-cases.ts` 单一维护，不得在测试、fixture、注册参数或汇总中另写固定数量或第二份用例名称。跨平台共享 staging 步骤通过单行 `node test/integration/prepare-upload.ts` 与环境变量驱动（`ARTIFACT_KIND`、`EVIDENCE_DIR`、`UPLOAD_STAGING_DIR`，继承顶层 `EXPECTED_VERSION`），规范环境元数据由 `environment-record.ts` 生成，全部暂存及汇总 JSON 由 `evidence-json.ts` 校验结构与安全字段类型。详见[开发文档](docs/DEVELOPMENT.md) §15。
- `.github/workflows/dsh-integration.yml` 仅手动触发，必须用指定提交生成的候选包在完全隔离的临时 `DSH_HOME`、profile、HOME、文档目录与浏览器数据中验证真实 DSH；禁止接触正式 DSH、真实会话或模型凭据，禁止通过模拟宿主、跳过断言或发布行为取得绿灯。Artifact 仅按当前 Run ID/Attempt 精确下载并只上传经白名单脱敏的 staging 目录；仅支持完整重跑，部分重跑必须安全失败。空白会话入口限制、最小合成会话 fixture、冷启动前置、完整 retention sweep 校验、延迟日志、证据脱敏与清单要求均见§15。

## 文档与交付

- README 只写用户上手、功能与常见问题。安装命令、接口、配置路径、验收细则和内部流程放开发文档。日常小改按需简短更新 README 或 CHANGELOG，行为变更或发布时同步相关文档和版本号。禁止新增台账、路线图或修复计划文档。
- 一个提交只做一件事，须能独立回滚。未经明确授权，禁止安装、修改 profile 或 `cordis.patch.yml`、重载、重启、推送和部署。远程部署默认仅预演，实际执行前须告知重启 DSH 和中断会话的风险并获同意。

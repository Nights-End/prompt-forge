# Prompt Forge — 项目现状说明

> 供 AI 助手快速了解本项目。修改代码前先读本节；重要约定见文末。

## 项目是什么

Web 应用：**提示词管理 + 文生图提示词工作台 + 本地生成管线**。

- 提示词库：CRUD、分类/标签/搜索/收藏、`{variable}` 模板渲染、变量池与批量随机渲染、图片/视频/文件资产（**附件排序**、生成参数）、JSON/ZIP 导入导出、默认分类、列表分页。
- 工作台（`/workshop`）：AI 编写/优化提示词，多轮聊天、SSE 流式、会话持久化、破限提示词、自定义预设、参考图视觉分析（描述/打标签/反推提示词）、模板化、联网检索（Tavily / Exa / DuckDuckGo）。
- 生成（`/api/gen`）：文生图**重新生成**（t2i）与图生视频（i2v，Wan2.2 GGUF via ComfyUI）。任务落 SQLite、重启恢复、失败重试、ComfyUI output 自动清理。
- 外部写入：`POST /api/ext/prompts`（SillyTavern 扩展，回环 + Origin 白名单 + 共享 token，幂等入库）。
- 回收站：删除先进 `uploads/.trash`，默认保留 7 天；支持容量统计与一键清空。

状态：功能已实现并通过测试（15 个测试文件、190+ 用例，以实际运行结果为准）+ `pnpm run typecheck`。**没有 CI**（曾删除，用户决定不要；质量闸靠本地 typecheck + 测试）。

## 技术栈

| 层 | 选型 |
|----|------|
| 前端 | React 18 + Vite 6 + TypeScript，CSS Modules，react-router 7 |
| 后端 | Node.js 20+ + Express 4 + TypeScript（ESM） |
| 数据库 | SQLite（better-sqlite3），迁移 `PRAGMA user_version`（**v1~v15**；v8 为 data-only：genParams→assets；v13 删除废弃 isDefault；v14 data-only：条目级 parameters 收尾搬运+零图存档；v15 删除条目级 parameters 列——参数只住 `assets.metadata.genParams`） |
| 生成 | 本地 ComfyUI HTTP API（t2i / i2v） |
| 共享包 | `packages/shared`（类型 + 预设 + SSE 解析 + 模板渲染） |
| 包管理 | **pnpm 10**（勿用 npm 混装；`pnpm.onlyBuiltDependencies: ["better-sqlite3"]`） |
| 部署 | Docker + docker-compose（api 3200 / web 8080） |

## 常用命令

```bash
pnpm install
pnpm run dev                     # api(3200) + web(5273) 同时启动
pnpm run typecheck               # 全 workspace 类型检查
pnpm --filter @prompt-forge/api test   # 后端测试（vitest）
pnpm run build                   # shared → api → web
pnpm --filter @prompt-forge/shared build  # shared 改动后必须先 build
node tools/import-st-prompts.mjs # 导入酒馆提示词清单（--dry 只统计）
```

`start-dev.bat`：Windows 一键启动，并设置 `FORGE_HOST=0.0.0.0` 以便手机通过 mesh 访问（**等于把无鉴权 API 暴露到局域网，项目所有者已明确接受**）。

## 代码结构速览

```
apps/api/src/
  index.ts             # 监听宿主/端口（默认 127.0.0.1:3200）
  app.ts               # 路由注册；json limit 20mb；全局 nosniff
  db/index.ts          # 迁移 v1~v15
  db/prompts.ts        # 提示词仓库（排序: createdAt DESC, id DESC）
  db/assets.ts         # 资产仓库
  db/conversations.ts  # 会话 + 消息
  db/genJobs.ts        # 生成任务
  db/extDedupe.ts      # /api/ext 幂等账本
  llm/config.ts        # provider/vision 配置（provider.json / vision.json）
  llm/provider.ts      # chatCompletions / buildMessages / accumulateToolCalls / vision / templatize
  search/config.ts     # 搜索配置（search.json）
  search/execute.ts    # 搜索执行（8s 超时）
  workshop/config.ts   # 工作台配置（workshop.json）
  prompts/config.ts    # 默认分类（prompts.json）
  comfy/config.ts      # ComfyUI output 目录/清理开关（comfy.json）
  comfy/output.ts      # 清理 forge-t2i / forge-i2v 产物
  t2i/template.ts      # t2i workflow 图
  i2v/template.ts      # i2v workflow 图
  i2v/comfyClient.ts   # ComfyUI HTTP 客户端
  i2v/router.ts        # /api/gen 路由 + 轮询/重试/取消
  ext/{config,dedupe,middleware,router}.ts  # 外部写入面
  routes/{prompts,meta,assets,settings,llm,workshop,trash}.ts
  trash.ts / uploads.ts / validation.ts
apps/web/src/
  pages/{ListPage,DetailPage,NewPromptPage,WorkshopPage,SettingsPage}.tsx
  components/{PromptForm,ParamEditor,FilePreview,icons}.tsx
  api/client.ts        # fetch 封装 + streamChat/streamReverse（SSE）
packages/shared/src/
  types.ts / presets.ts / constants.ts / sse.ts / render.ts
```

## API 一览

```
GET    /api/health

/api/prompts
  GET  /                        列表（?q=&category=&tag=&favorite=&type=&limit=&offset=）
  POST /                        新建
  GET|PUT|DELETE /:id
  GET  /:id/variables
  POST /render                  {promptId|content, values, variablePools, count}
  GET|POST /:id/assets          列表 / 上传（multipart files）
  PUT  /:id/assets/order        附件排序
  DELETE /:id/assets/:assetId   删除单图（进回收站）
  PATCH  /:id/assets/:assetId   改 genParams
  POST /:id/generate-tags       视觉打标签
  POST /:id/templatize          LLM 拆模板 + 变量

/api/meta/categories | /tags
/api/export      GET  默认 ZIP；?format=json 导出 JSON
/api/import      POST JSON 或 ZIP（有解压上限与失败回滚）
/api/assets/by-prompts?ids= | /:assetId/file   （nosniff；非媒体类型强制下载）
/api/settings   provider | vision | search | comfy | prompts（GET/PUT；/provider/models POST）
/api/llm/chat | /api/llm/title
/api/workshop   presets | config | conversations | chat(SSE) | undo | title | reverse
/api/gen        status | jobs | assets/:id/i2v | prompts/:id/regenerate | jobs/:id/retry | output
/api/trash      GET 统计 | DELETE 清空
/api/ext/prompts POST  外部写入（鉴权 + 幂等）
```

## 关键机制（改代码前必读）

- **聊天消息流**：`POST /api/workshop/conversations/:id/chat` 接收 `{content, currentPrompt?, images?}`，SSE 事件 `chunk` → `tool_search` → `vision` → `done` / `error`。消息按 `system → user → assistant(tool_calls) → tool → assistant` 落库；tool 消息回放时转为 `[Web search result]` user 内容。
- **整轮回滚**：本次请求追加的所有消息 id 统一记录，上游失败/空回复/持久化失败/客户端断开时全部删除；成功才保留。
- **并发**：同一会话同时只允许一个 chat；chat/undo/delete 并发返回 409，响应结束释放。
- **搜索**：会话 `enableSearch=1` 才带 `search_web` 工具；检测到 tool_call 后执行搜索，第二轮不带 tools。**每轮最多一次搜索**。
- **参考图**：前端 Canvas 压缩（1024px / JPEG 80%），最多 5 张，base64 存 `conversation_messages.multimodal_content`；历史请求最多带最近 5 张。
- **生成任务**：状态 `pending/running/success/failed/cancelled`；进程内 5s 轮询 + single-flight（`ticking`/`inFlight`），创建路由也走同一把锁；`MAX_ACTIVE_JOBS=3`；重启后 `reconcile()` + 恢复轮询；stale 1h（已提交看 `updatedAt`，未提交看 `createdAt`）。
- **取消**：排队任务只 `POST /queue {delete:[id]}`；运行中任务 `POST /interrupt`；**绝不发 `clear:true`**（会清空整个 ComfyUI 队列）。
- **ComfyUI output 清理**：成功后按 `forge-t2i` / `forge-i2v` 子目录 + jobId 前缀删原文件；可在设置页配置 output 目录与开关（`comfy.json` / `COMFY_OUTPUT_DIR`）。
- **回收站**：删除先 rename 到 `uploads/.trash` 并写 manifest；rename 失败时不删数据库行；`TRASH_KEEP_DAYS`（0=永久），启动时 prune。
- **资产服务**：`X-Content-Type-Options: nosniff` + CSP `sandbox`；只有图片/音视频 MIME 白名单内联，其余 `Content-Disposition: attachment`。
- **导入**：ZIP 先校验条目数（5000）与解压后总大小（2 GiB），manifest ≤32 MiB；中途失败删除已写文件与已建条目。
- **ext 幂等**：`chat|line|seq` 或 body hash 作为 dedupe key；重复请求复用原提示词，只补新图。

## 安全与数据（重要）

- `apps/api/data/` 运行数据**全部被 .gitignore 排除**：`*.db`、`uploads/`、`provider.json`、`search.json`、`workshop.json`、`prompts.json`、`vision.json`、`comfy.json`、`ext.json`、`ext-token.txt`、`parameters-archive-v14.json`（v14 迁移存档，含提示词标题）。**禁止把这些文件加入 git**。
- 远程仓库 `github.com/Nights-End/prompt-forge` 是**公开仓库**。API key 只通过环境变量或本地 data 文件配置，绝不可出现在代码/提交中。
- 除 `/api/ext` 外，API **没有鉴权**（单用户本地工具）。`start-dev.bat` 绑定 `0.0.0.0` 是所有者接受的局域网暴露；不要默认再扩大。
- `/api/ext` 默认只允许 `http://localhost:8000` / `127.0.0.1:8000`，token 只存 sha256，比较用 `timingSafeEqual`。
- 提交前运行 `git status` + `git diff` 核对，只暂存预期文件。

## 约定

- 代码注释只写"为什么"；不引入新依赖需先说明。
- 共享常量放 `packages/shared/src/constants.ts`（前后端共用，勿两端硬编码）。
- 后端测试沿用 `deps.fetchImpl` 注入 mock fetch 的模式（见 `workshop.test.ts` / `llm.test.ts` / `i2v.test.ts`）。
- **shared 包改动后必须先 `pnpm --filter @prompt-forge/shared build`**，api 通过 dist 引用；测试同理。
- 计划文档在 `.kilo/plans/`；新命令/agent 放 `.kilo/` 下（不用 `.kilocode/`）。
- 迁移只追加、不修改历史项；data-only 迁移在对应 index 的版本事务内执行一次。
- 依赖升级后跑 `pnpm audit`（当前应为 0）；间接依赖漏洞用根 `package.json` 的 `pnpm.overrides` 锁到已修复版本，不要只改直接依赖。

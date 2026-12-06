# Prompt Forge ⚒

提示词管理 / 生成工具（Monorepo）。创建、编辑、分类、搜索、收藏提示词；模板支持 `{variable}` 占位符，变量池可批量随机渲染。内置**文生图提示词工作台**（多轮聊天、SSE 流式、参考图视觉分析、联网检索、反推提示词），并接入本地 **ComfyUI**：文生图重新生成（t2i）与图生视频（i2v）。

## 功能

- **提示词库**：CRUD、分类/标签/搜索/收藏、默认分类、分页加载、附件排序、生成参数（genParams）、JSON/ZIP 导入导出。
- **模板**：`{variable}` 提取与渲染、变量池批量随机渲染、LLM 一键模板化（templatize）。
- **工作台**：多轮对话、预设（标签式/Midjourney/简洁/自定义）、破限提示词、会话持久化、参考图分析、自动打标签、图生提示词（reverse）、联网搜索（Tavily / Exa / DuckDuckGo）。
- **生成**：重新生成图片（可改正文/采样参数）、图生视频（Wan2.2 GGUF）、任务队列、失败重试、取消、重启恢复、ComfyUI output 自动清理。
- **回收站**：删除先进 `.trash`，默认保留 7 天，可统计与一键清空。
- **外部写入**：`POST /api/ext/prompts`，供 SillyTavern 扩展幂等入库（回环 + Origin 白名单 + 共享 token）。

## 技术栈

| 层 | 选型 |
|----|------|
| 前端 | React 18 + Vite + TypeScript，CSS Modules |
| 后端 | Node.js 20+ + Express 4 + TypeScript（ESM） |
| 数据库 | SQLite（better-sqlite3），`PRAGMA user_version` 迁移 v1~v13 |
| 生成 | 本地 ComfyUI（HTTP API） |
| 共享 | `packages/shared`（类型 + SSE 解析 + 渲染 + 预设） |
| 部署 | Docker + docker-compose |

## 目录结构

```
prompt-forge/
├─ packages/shared/     # 共享类型、SSE 解析、模板渲染、预设
├─ apps/web/            # React + Vite 前端
├─ apps/api/            # Express 后端 + SQLite + ComfyUI 客户端
├─ docker-compose.yml
└─ package.json         # pnpm workspace 根脚本
```

## 本地开发

前置要求：Node.js >= 20，pnpm 10（勿用 npm 混装）。

```bash
pnpm install
pnpm run dev      # api http://localhost:3200 + web http://localhost:5273
```

- Vite 已代理 `/api/*` 到后端。
- SQLite / 上传目录位于 `apps/api/data/`（自动创建）。
- `start-dev.bat`：Windows 一键启动；会设置 `FORGE_HOST=0.0.0.0`，方便手机通过 mesh 打开（**同网段可无鉴权访问 API，仅在可信网络使用**）。

其它脚本：

```bash
pnpm run build       # shared → api → web
pnpm run typecheck   # 全 workspace 类型检查
pnpm --filter @prompt-forge/api test   # 后端测试（vitest）
pnpm --filter @prompt-forge/shared build   # 改动 shared 后必须先执行
```

## 配置

运行时配置都在 `apps/api/data/`（已被 .gitignore 排除），也可用环境变量覆盖：

| 配置 | 文件 / 环境变量 | 说明 |
|------|------------------|------|
| LLM provider | `provider.json` / `PF_LLM_API_KEY` | `local`=Ollama，`cloud`=OpenAI 兼容 |
| 视觉模型 | `vision.json` / `PF_VISION_API_KEY` | 参考图描述 / 打标签 / 反推 |
| 联网搜索 | `search.json` / `PF_SEARCH_API_KEY` | tavily / exa / duckduckgo / none |
| 工作台 | `workshop.json` | 默认破限提示词、自定义预设 |
| 默认分类 | `prompts.json` | 新建提示词时的默认分类 |
| ComfyUI | `comfy.json` / `COMFY_OUTPUT_DIR` | output 目录 + 成功后是否删除原文件 |
| ComfyUI 地址 | `COMFY_URL` | 默认 `http://127.0.0.1:8188` |
| 外部写入 | `ext.json` / `ext-token.txt` | Origin 白名单 + 共享 token（首次启动自动生成） |
| 回收站保留 | `TRASH_KEEP_DAYS` | 默认 7 天，0 = 永久 |
| 监听 | `PORT` / `FORGE_HOST` | 默认 `3200` / `127.0.0.1` |

> 公开仓库：**不要把任何 key 或 data 文件提交进 git**。

## REST API

```
GET    /api/health

GET    /api/prompts               列表（?q=&category=&tag=&favorite=&type=&limit=&offset=）
POST   /api/prompts               新建
GET    /api/prompts/:id           详情
PUT    /api/prompts/:id           更新
DELETE /api/prompts/:id           删除（文件进回收站）
GET    /api/prompts/:id/variables 解析变量
POST   /api/prompts/render        渲染 {content|promptId, values, variablePools, count}
GET    /api/prompts/:id/assets    附件列表
POST   /api/prompts/:id/assets    上传附件（multipart `files`）
PUT    /api/prompts/:id/assets/order   排序
DELETE /api/prompts/:id/assets/:assetId
PATCH  /api/prompts/:id/assets/:assetId  改 genParams
POST   /api/prompts/:id/generate-tags    视觉打标签
POST   /api/prompts/:id/templatize       LLM 模板化

GET    /api/meta/categories | /api/meta/tags
GET    /api/export                导出 ZIP；?format=json 导出 JSON
POST   /api/import                导入 JSON 或 ZIP
GET    /api/assets/by-prompts?ids= | /api/assets/:id/file
GET/PUT /api/settings/provider|vision|search|comfy|prompts
POST   /api/settings/provider/models
POST   /api/llm/chat | /api/llm/title
GET    /api/trash | DELETE /api/trash   回收站统计 / 清空
```

### 工作台（`/api/workshop`）

```
GET    /api/workshop/conversations            会话列表（?promptId=）
POST   /api/workshop/conversations            创建
GET    /api/workshop/conversations/:id        详情 + messages
PUT    /api/workshop/conversations/:id        更新 title/providerId/presetId/extraSystemPrompt/enableSearch
DELETE /api/workshop/conversations/:id
POST   /api/workshop/conversations/:id/undo   撤销最后一轮
POST   /api/workshop/conversations/:id/title  自动标题
POST   /api/workshop/conversations/:id/chat   SSE 聊天 {content, currentPrompt?, images?}
POST   /api/workshop/conversations/:id/reverse  图生提示词 SSE
GET/POST /api/workshop/presets | PUT/DELETE /presets/:id
GET/PUT  /api/workshop/config
```

- SSE 事件：`chunk` →（`tool_search` / `vision`）→ `done` / `error`。
- `presetId`：`tags` / `mj` / `plain` 或自定义预设；自定义同 id 覆盖内置。
- `extraSystemPrompt` 会话级附加指令（≤4000 字符）；创建时未传则用全局默认。
- `enableSearch`：开启后模型可调用 `search_web`（每轮最多一次搜索）。
- 同一会话同时只允许一个 chat；chat/undo/delete 并发返回 409。
- 失败/中断会删除本轮追加的全部消息（不会留下残缺的 tool 记录）。

### 生成（`/api/gen`）

```
GET    /api/gen/status                          ComfyUI 可达性 + 队列 + 活跃任务
GET    /api/gen/jobs?assetId=                   任务列表
GET    /api/gen/jobs/:id
POST   /api/gen/assets/:assetId/i2v             图生视频（?force=1 重跑）
POST   /api/gen/prompts/:id/regenerate          重新生成图片 {content, params}
POST   /api/gen/jobs/:id/retry                  失败任务重试
DELETE /api/gen/jobs/:id                        取消（排队 delete / 运行中 interrupt）
GET/DELETE /api/gen/output                      ComfyUI output 统计 / 清理
GET    /api/gen/models                          ComfyUI UNET 模型列表
```

- 任务状态：`pending/running/success/failed/cancelled`；并行上限 3。
- 5s 轮询 single-flight；重启后自动恢复；stale 1h。
- 采样参数会被夹到安全范围（steps 1~150、cfg 0~30、宽高 64~4096 且 8 对齐）。
- 成功后按任务前缀清理 ComfyUI output 里的重复文件（可关）。

### 外部写入（`/api/ext`）

```
POST /api/ext/prompts   multipart: meta(JSON) + images
```

- 默认监听回环 + Origin 白名单（`http://localhost:8000` / `127.0.0.1:8000`）+ `X-Forge-Token`。
- token 明文在 `ext-token.txt`，库里只存 sha256；删掉明文重启即可轮换。
- 通过 `chat|line|seq` 或 body hash 幂等：重复请求复用原提示词，只补新图。

## 工作台使用

1. **Settings** 配置 provider（Ollama 或 OpenAI 兼容）、可选的视觉模型与搜索服务。
2. 顶部 **工作台** → 选预设与模型 → 输入想法，Enter 发送。
3. 结果流式渲染，可继续追问；刷新页面会话不丢。
4. assistant 消息的 **采用** 会带入右侧编辑区，可保存为提示词。
5. **破限提示词** 面板可写附加 system 指令，**保存为默认** 后新会话自动带上。
6. 详情页 **AI 优化** 直接带提示词进工作台续聊。
7. **参考图**：粘贴/拖拽/选择图片（压缩到 1024px），最多 5 张，可用于描述、打标签或反推提示词。
8. **联网搜索** 开关打开后，模型可主动搜索趋势/风格。
9. **重新生成**：详情页图片卡可改正文与采样参数直接出图；正文改了会新建条目并记 `remixOf`。
10. **图生视频**：图片悬浮工具条提交到本地 ComfyUI，任务在详情页轮询展示。

## 回收站

- 删除提示词/附件时文件移动到 `apps/api/data/uploads/.trash`，并写 `manifest.jsonl`。
- 启动时按 `TRASH_KEEP_DAYS` 清理过期项。
- 设置页可查看占用并 **一键清空**（不可恢复）。

## Docker 部署（Linux 服务器）

```bash
docker compose up -d --build
# 访问 http://<服务器IP>:8080
```

- `api` 容器：`PORT=3200`、`FORGE_HOST=0.0.0.0`，带 `/api/health` 健康检查；以非 root 的 `node` 用户运行，数据在命名卷 `api-data`。
- `web` 容器：unprivileged nginx（容器内 8080，非 root），托管静态文件并反代 `/api` 到 `api:3200`；等 api healthy 后启动。
- **从旧版本升级**：旧数据卷是 root 创建的，而 api 现在以 `node` 运行。先修一次所有权再启动：

```bash
docker compose run --rm --user root api chown -R node:node /app/apps/api/data
docker compose up -d
```
- 可选 Ollama：`docker compose --profile ollama up -d`，provider baseUrl 填 `http://ollama:11434/v1`。
- 升级：`docker compose build && docker compose up -d`。
- 备份（建议先停 api，避免 WAL 快照不一致）：

```bash
docker compose stop api
docker run --rm -v prompt-forge_api-data:/data -v $PWD:/backup alpine \
  tar czf /backup/api-data.tar.gz -C /data .
docker compose start api
```

## 说明

- 现阶段为单用户场景；除 `/api/ext` 外没有鉴权。
- 本地 Windows 若 `better-sqlite3` 编译失败（缺 VS C++ 工具），会优先使用预编译二进制。
- 迁移只追加、不修改历史项；升级前请备份数据库。

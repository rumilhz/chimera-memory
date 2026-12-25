<div align="center">

# 奇美拉记忆 · Chimera Memory

面向 **DeepSeek Harness (DSH)** 的持久化长期记忆插件 — 支持任意 OpenAI 兼容模型、HTTP Reranker 与本地部署

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-c8a052?style=flat-square)](./LICENSE)
[![Release](https://img.shields.io/badge/Release-v1.1.5-2563eb?style=flat-square)](https://github.com/rumilhz/chimera-memory/releases/tag/v1.1.5)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.1-1f2937?style=flat-square)](https://github.com/rumilhz/chimera-memory)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Models](https://img.shields.io/badge/Models-BYOM%20%7C%20Cloud%20%26%20Local-6366f1?style=flat-square)](#模型与接口配置)

**简体中文** · [English](./README.en.md)

<br />

<img src="./assets/chimera-memory-preview.gif" alt="奇美拉记忆 3D 记忆星图与面板演示" width="760" />

</div>

---

## 核心能力

- **自动召回与注入**：四路检索（字面 FTS / 向量 / 精确 / 标签）+ RRF 融合 + 判官精排，按需注入精简短索引（默认预算 1500 字，不污染主对话）。
- **模型完全可插拔（BYOM）**：判官与向量后端**彼此解耦**，可自由组合：
  - **任意 OpenAI 兼容 Chat LLM**：OpenAI / DeepSeek / OpenRouter / SiliconFlow / DashScope / GLM / Ollama / vLLM / LM Studio 等；
  - **任意 HTTP Rerank API**：SiliconFlow / Jina / Cohere / vLLM `/v1/rerank` / Xinference / DashScope / TEI 等；
  - **任意 OpenAI 兼容 Embedding API**（自动适应任意一致维度，不写死 1024）或**本机 Python 模型**；也可设 `embedProvider: none` 关闭向量路，仅用三路召回。
- **后台提取与对账**：基于 `v2` 两阶段 Reconciler 持久化关键事实、决策与约束，写入本地 SQLite + Markdown 正文与演化账本。
- **3D 记忆星图面板**：支持 **`浅色 · 细丝白芯`** 与 **`深色 · 暗夜神经丛`** 双主题切换、悬停聚焦、搜索定位、一键钉选、行内确认标为过时、待审提案审批与打开原文。
- **空白盒子开箱即用**：不包含任何预设记忆或私有项目。新用户安装后从零开始，对话会自动积累记忆，也可直接让助手调用 `project_register` / `remember` 记录第一个项目与条目。

---

## 前置条件

- **Node.js >= 24**（`node -v` 确认）
- **DeepSeek Harness >= 0.3.0-rc.1**（推荐最新桌面/Web 版）
- **模型接口（二选一或自由组合）**：
  - **云端 / 远程 API**：填入任意兼容接口的 `Base URL`、模型名及 API Key 环境变量名（不限 DeepSeek 或 GLM）；
  - **本机服务（Ollama / vLLM / LM Studio / TEI 等）**：回环地址 `127.0.0.1` / `localhost` / `::1` **免 API Key**；
  - **本机 Python 推理**：设 `judgeProvider: local` / `embedProvider: local`（需自备 Python 环境）。

---

## 快速安装

### 方式一：标准 DSH 一键安装（推荐）

仓库已包含编译好的纯 JS 产物（`lib/`），无需手动构建，直接通过 DSH CLI 安装并自动挂载前后端：

```bash
dsh plugin --profile desktop add github:rumilhz/chimera-memory
```

> 装好后按下方配置模型接口与密钥（如需修改预设），重启 DSH 即可在会话右上角看到「奇美拉记忆」入口。

### 方式二：脚本安装（使用 Release 发行包）

从 GitHub Release 下载 `chimera-memory-cloud-v1.1.5.zip` 并解压，在解压目录执行（详细参数见 [README-INSTALL.md](./README-INSTALL.md)）：

- **Windows (PowerShell 5.1)**：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
  ```
- **macOS / Linux**：
  ```bash
  chmod +x scripts/install.sh scripts/uninstall.sh
  ./scripts/install.sh
  ```

安装完成后可运行自检：

```bash
node scripts/verify.mjs --offline --dsh-home ~/.dsh
node scripts/verify.mjs --live
```

> **安装后必看 / Post-Install Setup**：默认预设（`deepseek-chat` + 智谱 `embedding-2`）只是开箱示例。云端模式必须在 `cordis.patch.yml` 中填入你自己的 API Key（或改用本地/回环模型并留空 Key），否则判官调用会静默失败、本轮不注入任何记忆（面板顶部会出现一条克制提示条）。向量端点同理：请确认 `embedApiKeyEnv` 对应的变量已配置，或把 `embedApiBase` 指向本地免 Key 服务。

---

## 模型与接口配置

默认预设仅提供一套开箱即用的云端示例值（`deepseek-chat` + 智谱 `embedding-2`），你可以在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `chimera-memory.config` 中自由替换为任意服务商或本地模型：

### 示例 A：任意云端 OpenAI 兼容接口

```yaml
judgeProvider: openai          # 支持 cloud | openai | llm
judgeApiBase: 'https://api.openai.com/v1'
judgeApiModel: 'gpt-4o-mini'
judgeApiKeyEnv: OPENAI_API_KEY # 可写任意自定义环境变量 / 凭据键名
judgeApiNoThink: auto          # auto 仅对 DeepSeek/GLM 附带 thinking.disabled；亦可设 true/false
embedProvider: openai          # 支持 http | openai | glm
embedApiBase: 'https://api.openai.com/v1'
embedApiModel: 'text-embedding-3-small'
embedApiKeyEnv: OPENAI_API_KEY
embedApiDim: null              # null = 自动适应任意一致正维度；可按需填写期望维度
embedApiDimensions: null       # 可选：向支持降维的模型传递 dimensions 参数
embedTimeoutMs: 2500
```

### 示例 B：全本地 Ollama / vLLM / LM Studio（免 API Key）

```yaml
judgeProvider: openai
judgeApiBase: 'http://127.0.0.1:11434/v1'
judgeApiModel: 'qwen2.5:7b'
judgeApiKeyEnv: ''             # 回环地址留空即可，自动免 Key
embedProvider: openai
embedApiBase: 'http://127.0.0.1:11434/v1'
embedApiModel: 'bge-m3'
embedApiKeyEnv: ''
embedTimeoutMs: 2500
```

### 示例 C：HTTP Reranker + 任意 Embedding（或关闭向量路）

```yaml
judgeProvider: rerank          # 支持 rerank | http-rerank（SiliconFlow/Jina/Cohere/vLLM/TEI）
judgeApiBase: 'https://api.siliconflow.cn/v1'
judgeApiModel: 'BAAI/bge-reranker-v2-m3'
judgeApiKeyEnv: SILICONFLOW_API_KEY
judgeRerankScoreSpace: auto    # auto | prob | logit
embedProvider: none            # 亦可填 openai/http/local；设 none 时保留字面/精确/标签三路
```

> **关于 API Key 的读取方式**：插件支持从任意自定义的环境变量名（`judgeApiKeyEnv` / `embedApiKeyEnv`）或 `~/.dsh/.credentials.yaml`（遵循 `DSH_HOME`）中读取对应键值；例如：
>
> ```yaml
> OPENAI_API_KEY: <你的 key>
> SILICONFLOW_API_KEY: <你的 key>
> ```
>
> 如使用默认预设（DeepSeek + GLM），对应键名为 `DEEPSEEK_API_KEY` 与 `GLM_API_KEY`。切勿将真实密钥提交到任何仓库。

---

## 首次使用（空白记忆库）

安装完成重启 DSH 后，记忆库默认保存在 `~/.dsh/memory/`（与插件目录分离，卸载默认保留数据）：

1. 初始星图与项目列表为空属于正常状态；
2. 正常开始对话，插件会按需自动提取持久结论；
3. 也可以直接对助手说：“帮我新建项目 `<你的项目名>` 并记住 `<一条关键约定>`”，助手会自动调用 `project_register` 与 `remember`。

---

## 内置工具（注册给主智能体）

| 工具 | 说明 |
| --- | --- |
| `remember` | 保存或更新一条持久记忆 |
| `project_register` / `project_switch` / `project_list` / `project_delete` | 注册、切换、查看、软归档项目 |
| `memory_inspect` | 按精确 `memoryId` / `episodeId` 展开正文与证据原文 |
| `memory_history` | 按精确 `memoryId` 查看修订历史、关联边与账本事件 |
| `memory_backfill` | 按轮次窗口对已导入的 `episodes` 重新入队提取（默认 dry-run） |
| `memory_env` | 只读探测当前设备环境信息 |

---

## 开发与构建

```bash
npm run build     # 编译 src/ -> lib/ 并生成单包入口 lib/client.js
npm run release   # 构建 dist/chimera-memory-cloud-v<version>.zip 并执行泄漏扫描
```

---

## 数据与隐私边界

- 所有记忆数据均存储在本地 `~/.dsh/memory/`（`index.sqlite` + `bodies/*.md` + `_meta/*.jsonl`）。
- 发行包与仓库不包含任何历史记忆、数据库、私钥或个人配置。
- 多设备间记忆同步暂不在 v1.1.5 核心范围内，将在后续版本作为可选扩展提供。

---

## 许可证

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**，详见 [LICENSE](./LICENSE)。

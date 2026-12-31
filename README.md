<div align="center">

# 奇美拉记忆 · Chimera Memory

DeepSeek Harness (DSH) 的本地长期记忆插件

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-c8a052?style=flat-square)](./LICENSE)
[![Release](https://img.shields.io/badge/Release-v1.2.0-2563eb?style=flat-square)](https://github.com/rumilhz/chimera-memory/releases/tag/v1.2.0)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.1-1f2937?style=flat-square)](https://github.com/rumilhz/chimera-memory)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)

**简体中文** · [English](./README.en.md)

<br />

<img src="./assets/chimera-memory-preview.gif" alt="奇美拉记忆面板演示" width="760" />

</div>

---

## 功能简介

- **自动召回与筛选**：每轮对话前自动检索相关记忆，过一遍判官模型挑出真正有用的几条再注入，不往上下文里硬塞无关内容。
- **后台沉淀**：把对话里值得长期保留的事实、决定和踩坑记录整理进本地 SQLite 与 Markdown 正文，带版本记录，不会直接删旧记录。
- **3D 记忆星图面板**：支持浅色/深色两套主题，可在侧边栏和全屏下浏览项目记忆、搜索定位、钉选、标为过时以及审批待确认提案。
- **模型自由选择**：判官模型和向量模型分开配置——可以接云端 API，也可以用小模型 API（含 Reranker）或自己本地部署的小模型。

---

## 安装

需要 **Node.js >= 24** 和 **DeepSeek Harness >= 0.3.0-rc.1**。

### 直接通过 DSH 安装（推荐）

```bash
dsh plugin --profile desktop add github:rumilhz/chimera-memory
```

### 或者使用 Release 压缩包安装

从 GitHub Release 下载最新 `chimera-memory-cloud-v*.zip` 解压后运行（详见 [README-INSTALL.md](./README-INSTALL.md)）：

- Windows：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
  ```
- macOS / Linux：
  ```bash
  chmod +x scripts/install.sh scripts/uninstall.sh && ./scripts/install.sh
  ```

安装后在 `cordis.patch.yml` 里配好自己的模型和 Key，重启 DSH 即可使用。

---

## 模型配置

在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `chimera-memory.config` 中按需要修改即可：

- **判官模型**：可选云端大模型/小模型 API、HTTP Reranker（`judgeProvider: rerank`）或本地部署的小模型（Ollama / vLLM / LM Studio / 本地 Python）。
- **向量模型**：可选云端或本地 Embedding 接口，也可以设 `embedProvider: none` 关闭向量路。
- **常见供应商开箱兼容**：内置 DeepSeek、OpenCode Go、OpenRouter、智谱 GLM、通义千问（DashScope）、Kimi / Moonshot、小米 MiMo、SiliconFlow、火山方舟、MiniMax、OpenAI、Anthropic、Gemini、Ollama、vLLM 等常见接口的默认地址、必需请求头和思考开关格式；直接把 `judgeProvider` 写成供应商名，或者改 `judgeApiBase` 都会自动适配。遇到特殊中转站还可以用 `judgeApiHeaders` 和 `judgeApiExtraBody` 补请求头或请求体字段。
- **面板内直接切换**：也可在奇美拉记忆面板的「⚙ 模型设置」里选择 DSH 主路由模型或常见供应商预设，测试连接并保存后热生效，无需改配置文件或重启。

配置示例（按自己用的接口改这几项就行）：

```yaml
judgeProvider: opencode-go        # 也可填 deepseek / openrouter / glm / qwen / xiaomi / ollama / rerank / local 等
judgeApiModel: deepseek-v4.1-flash
judgeApiKeyEnv: OPENCODE_API_KEY  # 环境变量或 ~/.dsh/.credentials.yaml 里的键名；本机回环地址留空即可
# judgeApiBase: 'https://...'     # 自定义地址时填写
# judgeApiHeaders: { ... }        # 需要额外请求头时填写
# judgeApiExtraBody: { ... }      # 需要额外 body 字段时填写

embedProvider: glm                # 可改 openai / ollama / siliconflow / local / none
embedApiModel: embedding-2
embedApiKeyEnv: GLM_API_KEY
```

---

## 提供给主智能体的工具

| 工具 | 作用 |
| --- | --- |
| `remember` | 写入或更新一条记忆 |
| `project_register` / `project_switch` / `project_list` / `project_delete` | 管理项目归属 |
| `memory_inspect` | 按 ID 查看记忆正文和证据原文 |
| `memory_history` | 查看某条记忆的修改历史和关联关系 |
| `memory_backfill` | 按历史轮次补提记忆（默认 dry-run） |
| `memory_env` | 读取本机环境信息 |

---

## 数据位置与开发

- 所有记忆保存在本地 `~/.dsh/memory/`，卸载插件默认不会删数据。
- 构建与打包：`npm run build` / `npm run release`。
- 许可证：**MIT + NO CLAUDE License (MITNC-1.0)**，见 [LICENSE](./LICENSE)。

<div align="center">

# Chimera Memory · 奇美拉记忆

Persistent long-term memory plugin for **DeepSeek Harness (DSH)** — bring any OpenAI-compatible LLM, HTTP Reranker, embedding API, or local model

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-c8a052?style=flat-square)](./LICENSE)
[![Release](https://img.shields.io/badge/Release-v1.1.4-2563eb?style=flat-square)](https://github.com/rumilhz/chimera-memory/releases/tag/v1.1.4)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.1-1f2937?style=flat-square)](https://github.com/rumilhz/chimera-memory)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Models](https://img.shields.io/badge/Models-BYOM%20%7C%20Cloud%20%26%20Local-6366f1?style=flat-square)](#model--provider-configuration)

[简体中文](./README.md) · **English**

<br />

<img src="./assets/chimera-memory-preview.gif" alt="Chimera Memory 3D neural graph and panel demo" width="760" />

</div>

---

## Key Features

- **Automatic Recall & Injection**: Four-route retrieval (FTS literal / vector / exact / tag) + RRF fusion + judge reranking, injecting compact short indexes (default budget: 1500 chars) without cluttering the conversation.
- **Pluggable Models (BYOM)**: Judge and embedding backends are **fully decoupled** and freely combinable:
  - **Any OpenAI-compatible Chat LLM**: OpenAI, DeepSeek, OpenRouter, SiliconFlow, DashScope, GLM, Ollama, vLLM, LM Studio, etc.;
  - **Any HTTP Rerank API**: SiliconFlow, Jina, Cohere, vLLM `/v1/rerank`, Xinference, DashScope, TEI, etc.;
  - **Any OpenAI-compatible Embedding API** (auto-accepts any consistent vector dimension — not hardcoded to 1024) or **local Python inference**; or set `embedProvider: none` to keep the other 3 routes.
- **Background Extraction & Reconciliation**: Two-phase `v2` Reconciler persists key facts, decisions, and constraints to local SQLite + Markdown bodies with an append-only evolution ledger.
- **3D Neural Memory Graph Panel**: Dual themes (**Light · Fine Silk** and **Dark · Obsidian Plexus**), hover focus, search & locate, one-click pin, inline supersede confirmation, proposal approval queue, and jump-to-source.
- **Blank-Box Out of the Box**: Ships zero preset memories or private projects. Starts clean on install, learns automatically from conversations, or via `project_register` / `remember`.

---

## Prerequisites

- **Node.js >= 24** (check with `node -v`)
- **DeepSeek Harness >= 0.3.0-rc.1** (latest desktop/web release recommended)
- **Model endpoints (mix and match as you like)**:
  - **Cloud / remote APIs**: point `Base URL`, model name, and any API key env var name to your preferred provider (not limited to DeepSeek or GLM);
  - **Local servers (Ollama / vLLM / LM Studio / TEI)**: loopback URLs (`127.0.0.1` / `localhost` / `::1`) require **no API key**;
  - **Local Python inference**: set `judgeProvider: local` / `embedProvider: local` (bring your own Python environment).

---

## Quick Install

### Option 1: Standard DSH One-Click Install (Recommended)

Precompiled plain-JS artifacts (`lib/`) are included in the repository for zero-build installation:

```bash
dsh plugin --profile desktop add github:rumilhz/chimera-memory
```

> Configure your preferred model endpoints and keys below (if overriding the default preset), then restart DSH to see the Chimera Memory entry in the top-right corner of the conversation view.

### Option 2: Script Install (Release Zip)

Download `chimera-memory-cloud-v1.1.4.zip` from GitHub Releases, extract it, and run (see [README-INSTALL.md](./README-INSTALL.md) for options):

- **Windows (PowerShell 5.1)**:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
  ```
- **macOS / Linux**:
  ```bash
  chmod +x scripts/install.sh scripts/uninstall.sh
  ./scripts/install.sh
  ```

Verify the installation:

```bash
node scripts/verify.mjs --offline --dsh-home ~/.dsh
node scripts/verify.mjs --live
```

> **Post-Install Setup (安装后必看)**: the bundled preset (`deepseek-chat` + Zhipu `embedding-2`) is only a ready-to-run example. In cloud mode you must supply your own API keys in `cordis.patch.yml` (or switch to a local/loopback model with no key) — otherwise judge calls fail silently and nothing is injected that turn (the panel shows a single discreet warning bar). The same applies to the embedding endpoint: make sure the `embedApiKeyEnv` variable is configured, or point `embedApiBase` at a local keyless service.

---

## Model & Provider Configuration

The bundled preset ships a ready-to-run default (`deepseek-chat` + Zhipu `embedding-2`). Override `chimera-memory.config` in `~/.dsh/profiles/desktop/cordis.patch.yml` to connect any provider or local server:

### Recipe A: Any Cloud OpenAI-Compatible API

```yaml
judgeProvider: openai          # cloud | openai | llm
judgeApiBase: 'https://api.openai.com/v1'
judgeApiModel: 'gpt-4o-mini'
judgeApiKeyEnv: OPENAI_API_KEY # any env var / .credentials.yaml key name
judgeApiNoThink: auto          # auto sends thinking.disabled only for DeepSeek/GLM; or true/false
embedProvider: openai          # http | openai | glm
embedApiBase: 'https://api.openai.com/v1'
embedApiModel: 'text-embedding-3-small'
embedApiKeyEnv: OPENAI_API_KEY
embedApiDim: null              # null = auto-accept any consistent dimension
embedApiDimensions: null       # optional Matryoshka dimensions request field
embedTimeoutMs: 2500
```

### Recipe B: Local Ollama / vLLM / LM Studio (No API Key)

```yaml
judgeProvider: openai
judgeApiBase: 'http://127.0.0.1:11434/v1'
judgeApiModel: 'qwen2.5:7b'
judgeApiKeyEnv: ''             # keyless by default for loopback URLs
embedProvider: openai
embedApiBase: 'http://127.0.0.1:11434/v1'
embedApiModel: 'bge-m3'
embedApiKeyEnv: ''
embedTimeoutMs: 2500
```

### Recipe C: HTTP Reranker + Any Embedding (or Vector Off)

```yaml
judgeProvider: rerank          # rerank | http-rerank (SiliconFlow/Jina/Cohere/vLLM/TEI)
judgeApiBase: 'https://api.siliconflow.cn/v1'
judgeApiModel: 'BAAI/bge-reranker-v2-m3'
judgeApiKeyEnv: SILICONFLOW_API_KEY
judgeRerankScoreSpace: auto    # auto | prob | logit
embedProvider: none            # or openai/http/local; none keeps FTS/exact/tag routes
```

> **How API keys are resolved**: Specify any env var name in `judgeApiKeyEnv` / `embedApiKeyEnv` and define it either in your environment or in `~/.dsh/.credentials.yaml` (respects `DSH_HOME`):
>
> ```yaml
> OPENAI_API_KEY: <your key>
> SILICONFLOW_API_KEY: <your key>
> ```
>
> For the default preset (DeepSeek + GLM), the key names are `DEEPSEEK_API_KEY` and `GLM_API_KEY`. Never commit real keys to any repository.

---

## First Run (Empty Memory Store)

Memory data lives in `~/.dsh/memory/` (decoupled from the plugin directory and preserved on uninstall):

1. An empty graph and project list on first boot is expected.
2. Chat normally — durable conclusions are extracted in the background.
3. Or ask your assistant: *"Create a project named `<your-project>` and remember `<a key convention>`"*, which invokes `project_register` and `remember`.

---

## Built-in Agent Tools

| Tool | Description |
| --- | --- |
| `remember` | Save or update a durable memory entry |
| `project_register` / `project_switch` / `project_list` / `project_delete` | Register, switch, list, or soft-archive projects |
| `memory_inspect` | Expand full body and source evidence by exact `memoryId` / `episodeId` |
| `memory_history` | Inspect revision history, edges, and ledger events by `memoryId` |
| `memory_backfill` | Re-queue extraction over imported `episodes` (dry-run by default) |
| `memory_env` | Read-only probe of current host environment metadata |

---

## Development & Build

```bash
npm run build     # Compile src/ -> lib/ and emit single-package lib/client.js
npm run release   # Build dist/chimera-memory-cloud-v<version>.zip and run leak scan
```

---

## Data & Privacy

- All memory data is stored locally under `~/.dsh/memory/` (`index.sqlite` + `bodies/*.md` + `_meta/*.jsonl`).
- Neither the repository nor release packages contain historical memories, databases, private keys, or personal configs.
- Cross-device memory sync is outside the v1.1.4 core scope and planned as an optional extension.

---

## License

Licensed under the **MIT + NO CLAUDE License (MITNC-1.0)**. See [LICENSE](./LICENSE) for details.

<div align="center">

# Chimera Memory · 奇美拉记忆

Local persistent memory plugin for DeepSeek Harness (DSH)

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-c8a052?style=flat-square)](./LICENSE)
[![Release](https://img.shields.io/badge/Release-v1.2.0-2563eb?style=flat-square)](https://github.com/rumilhz/chimera-memory/releases/tag/v1.2.0)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.1-1f2937?style=flat-square)](https://github.com/rumilhz/chimera-memory)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)

[简体中文](./README.md) · **English**

<br />

<img src="./assets/chimera-memory-preview.gif" alt="Chimera Memory panel preview" width="760" />

</div>

---

## Overview

- **Automatic recall & filtering**: Retrieves candidate memories before each turn and lets a judge model pick only what is useful for the current prompt.
- **Background extraction**: Distills durable facts, decisions, and lessons into local SQLite and Markdown files with revision history.
- **3D memory graph panel**: Light and dark themes with project browsing, search, pinning, supersede marking, and proposal approval.
- **Flexible models**: Configure judge and embedding models independently — use cloud APIs, HTTP rerankers, or locally hosted small models.

---

## Install

Requires **Node.js >= 24** and **DeepSeek Harness >= 0.3.0-rc.1**.

### Install via DSH CLI (Recommended)

```bash
dsh plugin --profile desktop add github:rumilhz/chimera-memory
```

### Or install from a Release zip

Download the latest `chimera-memory-cloud-v*.zip` from GitHub Releases, extract it, and run (see [README-INSTALL.md](./README-INSTALL.md)):

- Windows:
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
  ```
- macOS / Linux:
  ```bash
  chmod +x scripts/install.sh scripts/uninstall.sh && ./scripts/install.sh
  ```

Configure your model and key in `cordis.patch.yml`, then restart DSH.

---

## Model Configuration

Edit `chimera-memory.config` in `~/.dsh/profiles/desktop/cordis.patch.yml`:

- **Judge**: Cloud LLM API, HTTP reranker (`judgeProvider: rerank`), or a local small model (Ollama / vLLM / LM Studio / local Python).
- **Embedding**: Cloud or local embedding endpoint, or `embedProvider: none` to disable vector search.
- **Built-in provider compatibility**: Includes presets and auto-detection for DeepSeek, OpenCode Go, OpenRouter, Zhipu GLM, Qwen (DashScope), Kimi / Moonshot, Xiaomi MiMo, SiliconFlow, Volcengine Ark, MiniMax, OpenAI, Anthropic, Gemini, Ollama, vLLM, and more (default URLs, required headers such as `x-opencode-session`, and provider-specific thinking-off fields). For custom gateways, `judgeApiHeaders` and `judgeApiExtraBody` are also supported.
- **Switch from the panel**: Open "⚙ Model Settings" in the Chimera Memory panel to pick a configured DSH model or provider preset, test the connection, and apply changes without editing config or restarting.

### Official Local Models: Chimera-G Series (Apache-2.0)

For **zero-cost, fully offline local judging & routing**, see the companion **[Chimera-G Series](https://github.com/rumilhz/chimera-g)** (weights hosted on **[Hugging Face · Chimera-G Series](https://huggingface.co/collections/Rumilhz0/chimera-g-series-6b371aef99d3dc65db3041b5)** in safe `.safetensors` format, tiered across 4 GB / 6 GB / 8–12 GB / 16 GB+ GPUs):

| VRAM Tier | Model | Measured VRAM / `p50` | Hugging Face |
| --- | --- | --- | --- |
| 4 GB / Zero-Timeout | **Chimera-G-0.6B** *(BF16)* | `1.29 GB` / `454 ms` | [Rumilhz0/Chimera-G-0.6B](https://huggingface.co/Rumilhz0/Chimera-G-0.6B) |
| 6 GB Daily Driver ⭐ | **Chimera-G-1.7B** *(NF4)* | `1.85 GB` / `750 ms` | [Rumilhz0/Chimera-G-1.7B](https://huggingface.co/Rumilhz0/Chimera-G-1.7B) |
| 8–12 GB High-Precision | **Chimera-G-2B-Hybrid** | `2.5–3.8 GB` / `972 ms` | [Rumilhz0/Chimera-G-2B-Hybrid](https://huggingface.co/Rumilhz0/Chimera-G-2B-Hybrid) |
| 16 GB+ Flagship | **Chimera-G-4B** | `~8.5 GB` (BF16) / `2.0 GB` (NF4+CPU embed) | [Rumilhz0/Chimera-G-4B](https://huggingface.co/Rumilhz0/Chimera-G-4B) |
| Companion L0 Router | **Chimera-G-Spinal-0.3B** | `0.45 GB` / `~35 ms` | [Rumilhz0/Chimera-G-Spinal-0.3B](https://huggingface.co/Rumilhz0/Chimera-G-Spinal-0.3B) |

Point `chimera-memory` to `judgeProvider: rerank`, `judgeApiBase: 'http://127.0.0.1:18474/v1'` (and optionally `spinalUrl: 'http://127.0.0.1:18474/v1/spinal'`). See [rumilhz/chimera-g](https://github.com/rumilhz/chimera-g) for full setup instructions.

Example:

```yaml
judgeProvider: opencode-go        # or deepseek / openrouter / glm / qwen / xiaomi / ollama / rerank / local
judgeApiModel: deepseek-v4.1-flash
judgeApiKeyEnv: OPENCODE_API_KEY  # env var or ~/.dsh/.credentials.yaml key; leave blank for localhost
# judgeApiBase: 'https://...'     # optional custom endpoint
# judgeApiHeaders: { ... }        # optional extra headers
# judgeApiExtraBody: { ... }      # optional extra body fields

embedProvider: glm                # or openai / ollama / siliconflow / local / none
embedApiModel: embedding-2
embedApiKeyEnv: GLM_API_KEY
```

---

## Built-in Agent Tools

| Tool | Purpose |
| --- | --- |
| `remember` | Save or update a memory entry |
| `project_register` / `project_switch` / `project_list` / `project_delete` | Manage project scopes |
| `memory_inspect` | Inspect full memory body and source evidence by ID |
| `memory_history` | View revision history and edges for a memory |
| `memory_backfill` | Re-extract memories from past turns (dry-run by default) |
| `memory_env` | Read current machine environment info |

---

## Local Data & Development

- Memories are stored locally under `~/.dsh/memory/` and preserved on uninstall.
- Build & package: `npm run build` / `npm run release`.
- License: **MIT + NO CLAUDE License (MITNC-1.0)** — see [LICENSE](./LICENSE).

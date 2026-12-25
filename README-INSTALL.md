# 奇美拉记忆（chimera-memory）安装说明

面向 DeepSeek Harness 的持久记忆插件，**判官与向量后端完全解耦**：可自由接入任意 OpenAI 兼容 Chat LLM、HTTP Rerank API、任意维度 Embedding API、免 Key 本地服务（Ollama / vLLM / LM Studio / TEI），或本机 Python 推理。数据（记忆库）默认落在 `~/.dsh/memory/`（遵循 `DSH_HOME`），与安装目录分离。

## 前置条件

- Node.js >= 24（`node -v` 确认）
- DeepSeek Harness >= 0.3.0-rc.1（支持最新桌面/Web 版及后续兼容版本）
- 模型接口（任选组合）：任意云端 OpenAI 兼容 / Rerank API，或本地免 Key 服务 / 本机 Python（向量单次超时默认 2500ms，超时自动降级保留字面 / 精确 / 标签三路）

## 方式一：标准 DSH 一键安装（推荐）

```bash
dsh plugin --profile desktop add github:rumilhz/chimera-memory
```

安装后无需手动改 `cordis.patch.yml` 或建立目录联接；按需配置模型接口与密钥（见下文）并重启 DSH 即可使用。

## 方式二：Windows 脚本安装（解压发行包后）

在解压后的包目录下用 PowerShell 5.1 执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

可选参数：`-Profile <name>`（默认 `desktop`）、`-MemoryDir <dir>`、`-DshHome <dir>`（默认读环境变量 `DSH_HOME`，否则 `~/.dsh`）、`-NoExtract`（关闭后台自动提取）。安装是幂等的，重复运行不会产生重复注册；改 profile 文件前会自动备份为 `.bak-<时间戳>`。

## 方式三：macOS / Linux 脚本安装

```bash
chmod +x scripts/install.sh scripts/uninstall.sh
./scripts/install.sh            # 可选：--profile <name> --memory-dir <dir> --dsh-home <dir> --no-extract
```

## 安装后必看 / Post-Install Setup

默认预设（`judgeApiModel: deepseek-chat` + 智谱 `embedding-2`）只是开箱示例。云端模式必须填入你自己的 API Key（或改成本地/回环模型并留空 Key），否则判官调用会静默失败、本轮不注入任何记忆（面板顶部会出现一条克制提示条）。向量端点同理：请确认 `embedApiKeyEnv` 对应的变量已配置，或把 `embedApiBase` 指向本地免 Key 服务。

## 自定义模型接口与 API 密钥

默认预设仅作为示例（`deepseek-chat` + 智谱 `embedding-2`）。可在 `~/.dsh/profiles/desktop/cordis.patch.yml` 中按需改写：

- `judgeProvider`：`openai` / `cloud` / `llm`（任意 OpenAI 兼容 Chat LLM）、`rerank` / `http-rerank`（SiliconFlow / Jina / Cohere / vLLM / TEI）、或 `local`（本机 Python）。
- `embedProvider`：`openai` / `http` / `glm`（任意 OpenAI 兼容 `/embeddings`，自动适应任意一致维度）、`local`（本机 Python）、或 `none`（关闭向量路）。
- `judgeApiKeyEnv` / `embedApiKeyEnv`：填写**任意自定义键名**；插件优先读环境变量，其次读 `~/.dsh/.credentials.yaml`。连接 `127.0.0.1` / `localhost` / `::1` 本地服务时可留空（免 API Key）。

示例 `~/.dsh/.credentials.yaml`（按实际所选服务商填写，切勿提交到仓库）：

```yaml
# 默认预设键名（如改用 OpenAI/SiliconFlow 等，请与 cordis.patch.yml 中的 *ApiKeyEnv 一致）
DEEPSEEK_API_KEY: <填入你的 key>
GLM_API_KEY: <填入你的 key>
```

安装脚本只检查默认预设键名是否存在（不打印值），缺失时仅作提示，不会中断安装。

## 安装后验证

```bash
node scripts/verify.mjs --offline --dsh-home ~/.dsh
node scripts/verify.mjs --live     # DSH 启动后：检查 hooks 就绪与本地面板端口（默认 17890）
```

然后重启 DSH（或在 DSH 里重载该 profile），在会话界面右上角应能看到「奇美拉记忆」入口。

## 卸载

- **一键安装方式**：
  ```bash
  dsh plugin --profile desktop remove chimera-memory
  ```
- **脚本安装方式**：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
  # 或 ./scripts/uninstall.sh
  ```

卸载只移除 profile 里的注册与安装目录，**默认绝不删除记忆数据**（`~/.dsh/memory/` 保留）。确需连数据一起删除时，用 `-PurgeData` / `--purge-data` 并按提示输入 `PURGE` 二次确认。

## 范围与许可

- 本发行包只含程序代码，不含任何人的记忆数据、预设项目、数据库或密钥文件；新设备启动后为空白记忆库。
- 多台设备同步同一份记忆库不在本包范围内（将在后续版本作为可选扩展提供）。
- 许可证：**MIT + NO CLAUDE License (MITNC-1.0)**，详见 [LICENSE](./LICENSE)。

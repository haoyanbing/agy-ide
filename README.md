# agy-ide

Antigravity CLI（`agy`）的 IDE 集成插件：配合 JetBrains 插件 [**agy-ide-jetbrains**](https://github.com/haoyanbing/agy-ide-jetbrains)，让你在 IntelliJ IDEA / GoLand / WebStorm / PyCharm 中选中的代码或光标位置，实时自动成为 `agy` 对话上下文的一部分。

## 核心功能

- **无感自动注入提示词**：通过 `PreInvocation` Hook 在发消息前自动拉取当前 IDE 激活文件、选区代码（含未保存的内存修改）或光标位置，直接作为 `<ide_context>` 注入模型上下文，无需手动复制粘贴或触发工具调用。
- **智能去重省 Token**：按会话记录注入快照，工具调用循环和未变化选区的连续追问不重复注入；切换文件、清空选区或 `/compact` 压缩历史后自动更新。
- **回复首行回显**：通过 `rules/AGENTS.md` 在新注入选区的当轮回复首行简洁回显 `> 📎 IDEA: File.java:23-26 (4 lines)`。
- **底部状态栏提示**：内置 `dist/statusline.mjs`，在 AGY CLI 输入框下方以清新天蓝色实时显示 `● idea File.java:23-26 (4L)`；在 macOS / Linux 下会自动按选区变化触发刷新，无需按键唤醒。
- **多窗口匹配与 `/ide` 管理**：默认按工作目录（含子目录）自动匹配对应的 IDE 项目，同时提供 `/ide` 斜杠命令和 stdio MCP 工具（`ide_list` / `ide_status` / `ide_connect` / `ide_disconnect` / `ide_get_selection`）手动查看、切换或暂停同步。
- **零运行时依赖**：`dist/*.mjs` 为 `esbuild` 打包的单文件产物，仅需 Node.js 18+，无需 `npm install` 即可直接安装使用。

## 前置要求

1. 已安装 **Antigravity CLI (`agy`)** 与 **Node.js 18+**。
2. 已在 IntelliJ IDEA（或任意 IntelliJ Platform 2024.2+ IDE）中安装并启用配套插件：[**agy-ide-jetbrains**](https://github.com/haoyanbing/agy-ide-jetbrains)。

## 安装方法

### 1. 安装 AGY 插件

方式一：直接从 GitHub 安装（推荐）

```bash
agy plugin install https://github.com/haoyanbing/agy-ide
```

方式二：克隆到本地后安装

```bash
git clone -b v0.0.2 https://github.com/haoyanbing/agy-ide.git
agy plugin install ./agy-ide
```

安装完成后可通过以下命令确认已加载（包含 `1 skill, 1 rule, 1 MCP server, 1 hook`）：

```bash
agy plugin list
```

### 2. 开启底部状态栏（推荐）

在 `~/.gemini/antigravity-cli/settings.json` 中添加 `statusLine` 配置（将路径中的 `~` 替换为你的用户目录绝对路径或使用 `$HOME`）：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node $HOME/.gemini/config/plugins/agy-ide/dist/statusline.mjs",
    "enabled": true,
    "padding": 0,
    "stack_with_default": true
  }
}
```

可选环境变量：

- `AGY_IDE_WATCH_INTERVAL_MS`：选区监听间隔（毫秒，默认 `500`，范围 `300`–`5000`）。
- `AGY_IDE_STATUSLINE_WATCH=0`：关闭后台自动刷新，仅在 AGY 自身重绘时刷新。

## 使用方式

打开 IDEA 并加载项目，在对应项目目录启动 `agy`：

- **直接提问**：在 IDEA 中划选任意代码，切到 `agy` 直接提问（如“解释下这段代码”），插件会自动注入选区并在回复首行回显。
- **`/ide` 命令**：
  - `/ide` 或 `/ide status`：查看当前绑定的 IDE 实例、项目及实时选区状态
  - `/ide <项目名或路径>`：手动绑定到指定已打开的 IDE 项目
  - `/ide auto`：恢复按工作目录自动匹配
  - `/ide disconnect`：暂停当前工作区的自动选区同步
  - `/ide selection`：手动查看当前捕获到的选区详情

## 本地开发与测试

```bash
npm install
npm run typecheck
npm run build
npm test
agy plugin validate --strict .
```

本地通信协议见 [docs/protocol.md](docs/protocol.md)。

## 开源协议

[MIT](LICENSE)

# pi-provider-proxy

用 `/proxy` 为 Pi 的每个模型服务商单独设置 HTTP、HTTPS 或 SOCKS5 代理。例如，让 ChatGPT 订阅账号走 SOCKS5，保留本地 Ollama 直连。菜单自动跟随设备语言，支持中文和英文。

## 安装与更新

```sh
pi install npm:@zllf/pi-provider-proxy
```

已通过 npm 安装的用户可以单独更新此扩展。

```sh
pi update npm:@zllf/pi-provider-proxy
```

在已打开的 Pi 会话中运行 `/reload`，然后输入 `/proxy`。也可以用 `pi install git:github.com/Zllf/pi-provider-proxy@v0.2.6` 固定 GitHub 版本。要求 Node.js 22.19 或更高版本，已在 Pi 1.7.0 验证。

## 配置代理

1. 在 `/proxy` 中选择「共享代理配置」→「添加配置」，起个简称，再粘贴完整地址，例如 `socks5://127.0.0.1:1080`。`socks5` 在本机解析目标域名，`socks5h` 由代理解析。
2. 在「选择服务商」中选中目标，再用「更改服务商路由」选择代理、直连或继承 Pi 设置。修改从下一次请求生效。
3. 如果希望额度查询、自动命名等扩展也走当前模型的出口，在 `/proxy` 打开「Pi 网络跟随当前模型」。切换模型或更改绑定时，新请求立即使用新的出口。开关默认关闭。
4. 用「测试路由」检查能否连到服务商。收到 `401` 表示已收到目标站点的响应，账号权限可通过实际对话验证。

同一 Pi 会话内，同一服务商的多轮模型请求会复用代理连接。每个目标站点最多并发使用 4 条连接，空闲连接最长保留 90 秒，实际时长取决于上游。换代理后，新请求使用新路由，已开始的回答继续走原连接。SOCKS5 建连时限为 20 秒，调用方可以设置更短的请求期限。

扩展接管的连接在请求发出前遇到重置时，会在同一路由上静默补试，最多 3 次。补试在首次建连后的 5 秒内启动，耗尽后按原有方式报告最后一次错误。调用方发起的新请求有自己的补试次数。

**带密码的代理**可以直接粘贴 `socks5://用户名:密码@主机:端口`。输入时显示星号，完整地址以明文保存在 `~/.pi/agent/provider-proxy.json`，macOS 和 Linux 文件权限为 `0600`。也可以用 `$NAME` 引用保存完整地址的环境变量。

## 支持范围

- **模型对话**支持 `openai-codex`、`openai`、`anthropic`、`google`、`deepseek` 和 `openrouter`。`models.json` 自定义服务商可使用 `openai-completions`、`openai-responses`、`anthropic-messages` 或 `google-generative-ai`，同一服务商下的模型须使用同一种协议。
- **ChatGPT 订阅**选择 `openai-codex`，即可复用 `/login` 的已有凭据。指定路由后，对话会优先使用 Codex WebSocket，并在需要时回退到 SSE。开启「Pi 网络跟随当前模型」后，WebSocket 和 SSE 都走当前 Provider 的代理。Pi 端登录换票和令牌续期也走该路由。浏览器授权页面使用浏览器的网络设置。
- **Pi 网络跟随当前模型**覆盖会话中使用默认 `fetch`、Undici、WebSocket 和 Node `http` / `https` 客户端的请求。当前模型选择「继承」或关闭开关时，恢复 Pi 原有网络设置。回环地址沿用原有连接方式，适用于本地 Ollama 和 OAuth 回调。显式指定连接代理的客户端、独立进程（如 `git`、`npm`、`curl`）和系统浏览器使用各自的网络设置。

## 本地开发

```sh
npm ci
npm test
pi -e .
```

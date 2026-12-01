# pi-provider-proxy

在 Pi 终端输入 `/proxy`，给不同的模型服务商指定 HTTP、HTTPS 或 SOCKS5 代理。已通过 Node.js 版 Pi 1.7.0 验证，要求 Node.js 22.19 或更高版本。

## 使用

从项目目录运行以下命令可以临时试用。

```sh
npm ci
pi -e .
```

1. 在 Pi 输入 `/proxy`，选择「共享代理配置」→「添加配置」。输入名称和代理地址，例如 `socks5h://127.0.0.1:1080`。
2. 在「选择服务商」中选 `openai-codex`，再用「更改服务商路由」绑定刚添加的配置。每个服务商都可以独立选择共享配置、直连或继承 Pi 设置。
3. 选择「测试路由」。扩展向当前模型的源站发送一条无认证的 `HEAD /` 请求，显示目标、HTTP 状态和耗时。如果选的服务商与当前模型不同，则采用该服务商列表中的首个模型。401、403、404 等响应也能表明已连接到该站点。模型生成和订阅权限须通过实际对话验证。
4. 用 `/model` 选择模型，正常对话。修改路由对本会话的下一次请求生效，已开始的请求继续使用原连接。

常驻安装时，在项目目录运行 `pi install "$PWD"`，然后在现有 Pi 会话输入 `/reload`。卸载时运行 `pi remove "$PWD"`。

## 显示语言

扩展自动使用设备界面语言。macOS 读取系统首选语言列表，Windows 读取 `Get-UICulture`，Linux 按 `LC_ALL`、`LC_MESSAGES`、`LANGUAGE`、`LANG` 读取消息语言。无法取得这些值时使用 Node 的 `Intl` 区域设置。首版中，`zh` 及其地区变体使用简体中文，其余语言使用英文。系统语言更改后可重启 Pi。Pi 自带的 `/login` 对话由 Pi 绘制。

## 服务商和订阅

- **模型对话**支持 Pi 内置的 `openai-codex`、`openai`、`anthropic`、`deepseek` 和 `openrouter`。`models.json` 中的自定义服务商可使用单一的 `openai-completions`、`openai-responses` 或 `anthropic-messages` 协议，例如按 OpenAI Chat Completions 配置的 Ollama。菜单按已识别的协议列出服务商。
- **ChatGPT 订阅**请选择 `openai-codex`。现有账号直接复用 Pi 凭据。首次登录可先绑定代理，再执行 `/login`。Pi 端的浏览器授权码换票、设备码登录与令牌续期都使用所选路由。浏览器页面使用浏览器的网络设置。指定直连或代理时，Codex 对话使用 SSE。
- 其他服务商的登录和续期、模型目录刷新、图像生成、分类以及 Pi 工具请求使用各自原有的网络设置。第三方扩展重复注册同一服务商可能覆盖其处理函数，每个服务商请交由一个扩展管理。更改 `models.json` 的协议或模型列表后请 `/reload`。如果原绑定无法覆盖新的对话协议，扩展会拦截该服务商的请求。在 `/proxy` 中可以选「继承」解除旧绑定，也可以恢复原协议后再 `/reload`。
- Codex 的指定路由登录在单独的 Node worker 中执行。它需要能从扩展或 Pi CLI 找到物理安装的 `@earendil-works/pi-ai`。从源码运行 `npm ci` 可满足此条件。

## 配置与凭据

`http://` 和 `https://` 代理使用 CONNECT 隧道。`socks5://` 在本机解析目标域名，`socks5h://` 让代理解析。指定代理连接失败时，请求返回错误。直连使用独立的连接池；继承将请求交给 Pi 的默认传输。

配置保存在 Pi 的 agent 目录，默认是 `~/.pi/agent/provider-proxy.json`。添加或编辑配置时选择「粘贴代理地址」，即可直接输入 `socks5://用户名:密码@主机:端口`。Pi 终端在输入地址和配置名称时显示星号。旧版本中误用完整地址作为名称的配置，加载后会显示为 `proxy-1` 等可用简称，下次保存时写回文件。用户名或密码中的 `@`、`/` 等特殊字符需要按 URL 编码。完整地址会以明文保存在本机配置文件中，macOS 和 Linux 上扩展以 `0600` 权限写入。保存后菜单只显示协议、主机和端口。也可以选择环境变量并保存 `$NAME` 引用。下面的例子让 Codex 和 Anthropic 分别使用不同出口。

```json
{
  "profiles": {
    "local": "socks5h://127.0.0.1:1080",
    "office": "$OFFICE_PROXY"
  },
  "bindings": {
    "openai-codex": "local",
    "anthropic": "office"
  }
}
```

其他 Pi 会话和手动文件修改通过 `/reload` 载入。两个会话同时保存发生冲突时，重新加载后再编辑即可。若进程在写盘中途被强制终止，确认没有会话正在保存后，可删除同目录遗留的 `provider-proxy.json.lock`。

## 验证

```sh
npm test
```

测试使用本地 HTTP CONNECT、SOCKS5 和 TLS 服务以及模拟凭据。CLI 集成测试运行真实 Pi，验证指定的对话请求抵达各自代理，并验证 Pi 在订阅令牌过期时向同一服务商的代理发起续期连接。

# LongRun Proxy

一个 Windows 便携式本地代理：把 Responses 请求中超过阈值的 assistant runs 无损折叠进第 N 轮，供 DeepSeek Harness 等兼容 Responses API 的客户端使用。控制台在浏览器里运行，不需要安装 Node，也不需要管理员权限。

> 它只改变请求中 assistant run 的结构，不减少 token，也不绕过上下文窗口、计费、配额或服务方条款。请只用于你拥有或获授权的 API，并在使用前确认服务方允许这种请求重写。

## 它做什么

- 只处理 `POST .../responses`，其他路径原样转发。
- 前 99 轮 assistant run 保持原生、顺序不变；超出的部分转换成连续的 assistant 消息，接在同一轮之后。
- 不摘要、不裁剪、不压缩；原文、工具参数、工具输出都逐字保留，按原顺序编码。
- 折叠后的历史会带上来源标识（如 `[history:user message]`），因此模型仍能区分历史用户要求、助手陈述和工具证据；工具调用/输出保留 `call_id`、`name`、`arguments`/`input`、`output` 等关键字段。
- 图片、音频、文件等非文本内容块保持原始结构，不会被编码成文本字符串。
- 未完成的工具调用（没有对应 output）保持原生，避免把仍在进行的工具回合拆成文本。
- 保留最新的用户提示词或当前工具回合为原生结构，避免孤立的 tool call / output。
- 透传 SSE 流、认证头和响应头；只覆盖 User-Agent（可留空）。
- 控制台只记录元数据（runs、状态、耗时、字节数），不记录正文、请求头或密钥。
- 识别 `context_length_exceeded` 等 SSE 内错误，避免把 HTTP 200 误报成成功。

**不解决**：token 上下文窗口、会话轮次限制、计费/配额、服务方授权或条款。遇到 `context_length_exceeded` 时，仍要按服务方允许的方式压缩、开新会话或更换模型。

## 快速开始

1. 把整个目录解压到一个你有写权限的位置。
2. 双击 `start.cmd`。会打开一个控制台窗口，并自动打开浏览器控制台：
   `http://127.0.0.1:8788/`
3. 在控制台里填写：
   - **上游 Base URL**：你的 API 根地址，例如 `https://your-api.example`。可以带路径前缀，例如 `https://host/v1`；不要填写路径后的 `/responses`。
   - **User-Agent 覆写**：如果上游有 UA 白名单，填允许的 `product/version`；留空则透传客户端 UA。
   - **最大 assistant runs**：默认 `99`。
4. 点击“保存设置”。代理立即生效，不需要重启。
5. 在 Harness 的 provider 配置中，把 `baseURL` 指向：
   `http://127.0.0.1:8787/v1`
   并把 `api` 保持为 `openai-responses`。API key 继续放在 Harness 的凭据配置里。
6. 先在控制台点击“运行本地自检”，看到 `PASS` 后再从 Harness 发起对话。
7. 停止时，按 `Ctrl+C` 或关闭控制台窗口。

## Harness 配置示例

下面只示意需要改的字段，具体 provider 结构以你当前 Harness 版本为准：

```yaml
# 只改 baseURL；api 使用 openai-responses
baseURL: http://127.0.0.1:8787/v1
api: openai-responses
```

如果你的 provider 配置长这样：

```yaml
providers:
  my-provider:
    api: openai-responses
    baseURL: http://127.0.0.1:8787/v1
    models:
      my-model:
        contextWindow: 1000000
```

请把原有 `baseURL` 替换成本地代理地址。原有的 API key、模型名和 `contextWindow` 不要改动。不要在控制台里填 API key；控制台没有 key 输入框。

## 配置

第一次点击“保存设置”后，程序会在目录下生成 `config.json`。可以手动编辑，`config.example.json` 是模板：

```json
{
  "upstream": "",
  "userAgent": "deepseek-harness/0.2.2-rc.5 (Windows)",
  "maxRuns": 99,
  "proxyPort": 8787,
  "uiPort": 8788,
  "foldEncryptedReasoningWithCall": false
}
```

- `upstream`：上游根地址，空字符串表示尚未配置。
- `userAgent`：空字符串表示透传客户端 UA。
- `maxRuns`：折叠阈值，1–999 的整数；默认 99。
- `proxyPort` / `uiPort`：代理和控制台端口；修改后需要重启 `start.cmd`。两个端口不能相同。
- `foldEncryptedReasoningWithCall`：布尔值，默认 `false`。`false` 时保持 1.0.0 行为——折叠区内的加密 reasoning 条目保持原生，可能与其文本化的配对调用处于不同形态。设为 `true` 时，加密 reasoning 会连同配对工具调用一起折叠成历史文本，消除这种混合形态。该开关不改变 runs 数与折叠边界。控制台没有对应输入框，直接改 `config.json` 后重启即可。
- 也支持同名环境变量：`LONGRUN_UPSTREAM`、`LONGRUN_USER_AGENT`、`LONGRUN_MAX_RUNS`、`LONGRUN_PROXY_PORT`、`LONGRUN_UI_PORT`、`LONGRUN_FOLD_ENCRYPTED_REASONING`、`LONGRUN_CONFIG`。`LONGRUN_FOLD_ENCRYPTED_REASONING` 接受 `true/false`、`1/0`、`yes/no`、`on/off`。

上游地址不能包含账号密码、查询参数或锚点；路径前缀可以保留。

## 自检与验证

控制台里的“运行本地自检”不会访问网络。它会构造 100 轮纯文本和 100 轮工具调用，检查：

- 原始 run 数是否为 100；
- 发送 run 数是否降到当前阈值（默认 99）；
- 条目数量是否保持不变；
- 前 99 轮前缀是否原样保留；
- 正文以及工具参数（`arguments`/`input`）和工具输出（`output`）是否按原顺序出现。

自检还包含一个负向用例：故意篡改工具参数后必须判定为失败，以证明载荷校验确实生效，而不是只校验 `text` 字段。

也可以在命令行运行：

```bat
runtime\node.exe verify.mjs
runtime\node.exe verify.mjs 99
runtime\node.exe --test test\app.test.mjs
```

应看到 `ALL PASS`，以及 16 个通过的接口/投影测试。

## 故障排查

**端口被占用**

如果启动时提示 `EADDRINUSE`，说明 8787 或 8788 已被占用。关闭旧的代理进程（例如以前启动的 `local-proxy.mjs`），或修改 `config.json` 里的端口后重启。

**503 `upstream_not_configured`**

还没有保存上游地址。打开控制台填写并保存。

**502 `proxy_upstream_failed`**

本机无法连接上游：检查 `upstream`、网络、DNS、TLS 或代理设置。控制台窗口会打印简短原因，不包含请求正文和 key。

**400 `invalid_json`**

客户端发来的不是有效 JSON；本代理不会转发该请求。

**HTTP 200，但记录里出现 `context_length_exceeded`**

这是上游在 SSE 流里返回的错误，不是 run 数限制。投影不会减少 token。请开新会话、按服务方允许的方式压缩历史，或换用窗口更大的模型。

**`session_turn_limit_exceeded`**

这是会话轮次限制，和 assistant run 数不是同一件事。本工具不会绕过它。

**UA 被拒绝**

在上游有白名单时，把控制台的 User-Agent 覆写改为允许的 `product/version` 形式。

**缓存命中变化**

前 99 轮保持原顺序、原字节，不会为了投影重排前缀。合成后缀在跨过折叠边界时可能变化；实际缓存命中由上游策略决定，无法保证固定百分比。

## 安全与隐私

- 只监听 `127.0.0.1`，不会暴露到局域网或公网。
- 不包含遥测、不联网校验、不上传配置。
- 不保存 API key；代理只在内存中转发客户端的 `Authorization` 头。
- 控制台和日志不记录正文、请求头、响应正文或密钥。
- 不要把本工具反向代理到公网；不要把 API key 写进控制台、`config.json` 或 README。
- 上游连接在本机发起；上游仍然能看到请求内容，隐私边界与直连相同。

## 分发与运行环境

- 当前包是 **Windows x64 便携版**，内含 Node.js v24.14.0，见 `runtime/LICENSE`。
- 解压即用；不需要安装，不需要管理员权限。
- 如果要给 macOS/Linux 用户使用，请安装 Node.js 20+，然后运行：
  `node app/server.mjs --open`
  `start.cmd` 只适用于 Windows。
- 分发时不要把 `config.json`（可能含你的上游地址）、日志或任何凭据一起打包。API key 应由每个使用者自己在客户端配置。

## 目录

```
longrun-proxy/
  app/
    server.mjs                  启动代理与控制台
    proxy.mjs                   Responses 转发与投影
    ui.mjs                      控制台 HTTP API / 静态资源
    config.mjs                  配置校验与保存
    responses-run-projector.mjs 无损 run 投影核心
    self-test.mjs               本地自检
  public/                       控制台页面（无外部依赖）
  runtime/node.exe              Node.js 便携运行时
  runtime/LICENSE               Node.js 许可证
  config.example.json           配置模板
  start.cmd                     Windows 启动入口
  verify.mjs                    命令行自检
  test/app.test.mjs             接口与投影回归测试
  README.md
```

## 边界与授权

LongRun Proxy 是一个请求结构兼容层，不是“破解”或“无限配额”工具。它只把超过阈值的 assistant runs 改写成同一轮的连续内容，从而让某些兼容 Responses 的客户端继续工作。它不会改变上游看到的 token 数，也不会改变计费。

在使用或分发前，请确认你有权向目标 API 发送这种重写后的请求，并遵守服务方条款。如果服务方明确禁止请求重写，请改用服务方提供的长上下文、批量或会话管理方案。

## 可选：加密推理随配对调用一起折叠

默认行为与 1.0.0 完全一致（`foldEncryptedReasoningWithCall: false`）。默认情况下，折叠区内的 `encrypted_content` reasoning 条目保持原生，而它的配对工具调用会被转成文本，两者处于不同形态。

若你的上游要求 reasoning 必须与产生它的工具调用保持同一形态，可在 `config.json` 中设置：

```json
{ "foldEncryptedReasoningWithCall": true }
```

开启后，加密 reasoning 条目会**连同配对调用一起折叠**成历史文本，折叠区内不再残留原生 reasoning，从而消除「原生 reasoning + 文本化调用」的混合形态。

该开关**不改变折叠边界**：同一请求在开启与关闭时，`maxRuns`、实际 runs 数与 `foldStart` 完全一致。控制台没有对应输入框，修改后重启 `start.cmd` 生效。

也可以用环境变量启用：`LONGRUN_FOLD_ENCRYPTED_REASONING=true`。
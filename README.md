# dsh-connect-autoclaw

**中文** | [English](README.en.md)

让 DeepSeek Harness（DSH）直接使用本机 **AutoClaw（智谱 AutoClaw 2.x）已登录的账号模型**。

思路和 `dsh-connect-workbuddy` 一致：**不新建 OAuth、不复制密码**，直接复用 AutoClaw 桌面端已经落盘并会自动轮换的登录态。

---

## 它做了什么

1. 从 `%APPDATA%\AutoClaw-official\Local State` 取 `os_crypt.encrypted_key`，
   剥掉 `DPAPI` 前缀后走 Windows DPAPI（CurrentUser）解出 32 字节 AES 主密钥。
2. 用 `device/active-product-account.json` 找到当前账号目录，
   解密 `accounts/<accountKey>/account-credentials.enc`（Electron `v10` / AES-256-GCM）拿到 access token。
3. 带网关签名头请求 `autoclaw-model-config`，拿到官方模型目录。
4. 注册一个 DSH provider（id = `autoclaw`，显示名 = `AutoClaw`），
   把模型目录映射成 pi-ai 的 `openai-completions` 模型。
5. 每次请求时**现算**一次网关签名（`X-Auth-Sign` 是秒级时间戳，不能缓存），
   并把 `X-Authorization` / `X-Request-Model` 注入到 pi 模型的 `headers`。
6. 把网关的 406 / 429 错误翻译成中文可读提示。

token 每次调用前重读文件，所以 **AutoClaw 自己续期后插件自动跟上**，无需重启。

---

## 模型

| 模型 id | 显示名 | 上下文 | 最大输出 | 输入 |
|---|---|---|---|---|
| `zai_auto` | Auto | 1048576 | 393216 | 图 + 文 |
| `zai_auto-fast` | Auto-Fast | 1048576 | 131072 | 文 + 图 |
| `zaicoding_glm-5.3` | GLM-5.3 | 1048576 | 307200 | 文 |
| `zai_glm-5.3-flash` | GLM-5.3-Flash | 1048576 | 131072 | 文 + 图 |
| `zai_glm-5.3-flashx-legal` | GLM-5.3-FlashX-Legal | 204800 | 131072 | 文 + 图 |

目录来自网关的 `GET /autoclaw-proxy/proxy/autoclaw-model-config`，网关不可达时回落到内置的同一份 5 条目录。

---

## 环境要求

* Windows（DPAPI 依赖 `powershell.exe`）
* 本机已安装 **AutoClaw 桌面端（2.x）** 并且**已登录**（插件只读它落盘的登录态）
* 已安装 **DSH**（DeepSeek Harness）
* Node.js `^22.19.0 || >=24.0.0`（DSH 自带，用它来跑安装脚本即可）

## 安装

```powershell
git clone https://github.com/Dristior/dsh-connect-autoclaw.git
cd dsh-connect-autoclaw
node scripts/install.mjs
```

脚本会做三件事（全部在 `<你的 .dsh>/profiles/desktop` 里，改 `package.json` 前自动留 `.bak-<时间>`）：

1. 把本目录 junction 进 `<profile>/node_modules/dsh-connect-autoclaw`
2. 在 `<profile>/package.json` 的 `dependencies` 里写入 `"dsh-connect-autoclaw": "file:<本目录>"`
3. 把 `dsh-connect-autoclaw` 追加进 `dsh.profile.bundles`

然后**重启 DSH**，在模型设置里选 provider「AutoClaw」即可。

可选参数：

```powershell
node scripts/install.mjs --profile default                 # 默认是 desktop
node scripts/install.mjs --dsh-home "D:\my\.dsh"           # DSH 主目录不在默认位置时
node scripts/install.mjs --uninstall                       # 卸载（删链接 + 依赖 + bundle 条目）
```

手动安装（等价，不想跑脚本时）：

```powershell
cmd /c mklink /J "<你的 .dsh>\profiles\desktop\node_modules\dsh-connect-autoclaw" "<本目录>"
# 再在 profile 的 package.json 里加 dependencies["dsh-connect-autoclaw"] = "file:<本目录>"
# 以及 dsh.profile.bundles 追加 "dsh-connect-autoclaw"
```

插件依赖（`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-llm-pi-ai`、`@earendil-works/pi-ai`）
全部走 `peerDependencies`，由 DSH 宿主自己解析，**不要在 profile 里 npm install**。

---

## 自检

```powershell
node <本目录>\lib\bin.js status
node <本目录>\lib\bin.js doctor   # 失败退出码 1
```

`status` 打印 AutoClaw 数据目录、账号、token 过期时间、剩余有效期、模型列表。

**注意**：`lib/bin.js` 会 import `lib/index.js`（含 pi-ai），
在普通终端里跑会因为解析不到 peerDependencies 而失败；要在宿主环境里跑，或用 DSH 里的模型设置页自检。

---

## 品牌身份校验（406 的真正原因）

AutoClaw 网关会对「调用方是不是官方客户端」做内容级校验：**只有 system 消息里出现下面这句
完整的品牌身份句时，请求才被放行；否则一律返回 406（空 body，`content-length: 0`）。**

```
You are AutoClaw. Answer the user directly and concisely.
```

实测（用官方客户端的真实 header 逐字节重放）：

| system 内容 | 结果 |
|---|---|
| 无 system，只发 user 消息 | 406 |
| `You are AutoClaw.` | 406 |
| `You are AutoClaw. Answer the user directly and` | 406 |
| `You are a helpful AI assistant. …` | 406 |
| **`You are AutoClaw. Answer the user directly and concisely.`** | **200** |
| 上面这句前面再拼任意文字 | 200 |

所以插件在每次请求前用 `withAutoClawIdentity()` 注入这句。
注入有三个坑，改代码时别踩：

1. **必须带 `timestamp` 字段。** pi-ai 的 `getCurrentSystemMessage()`（`dist/utils/transcript.js`）
   有门槛 `if (timestamp === undefined && tools.length === 0) return undefined;`——
   system 消息没有 `timestamp` 也没有 `toolsAdded` 时会被判定为「不存在」，
   随后在 `collapseSystemMessages()` 里被直接丢弃，body 里就看不到 system 了。
2. **注入点必须在 `api.stream` 之前。** `createProvider({api: guardedApi})` 里 pi-ai 优先用
   `input.api.stream`，所以 `guardedApi` 要把 `stream` 和 `streamSimple` 都包上。
3. **content 必须写成 block 数组**（`[{type:"text", text:"…"}]`），不能是裸字符串。
   `dsh-llm` 的 `contentHasImage()` 直接调 `message.content.some(...)`，
   字符串会抛 `TypeError: content.some is not a function`。

顺带一个读事件的坑（写测试时踩过）：流式文本在 **`text-delta` 事件的 `text` 字段**，
不是 `delta`；推理文本在 `reasoning-delta` 的 `text` 字段，也不是 `delta`。
工具调用是 `tool-call-delta` 的 `name` + `argumentsDelta`。

## 已知限制

* 身份句校验是**内容级**的。智谱若改这句话的措辞，需要同步更新 `lib/index.js` 里的
  `AUTOCLAW_IDENTITY_SENTENCE`。
* 权益仍然由账号决定：`GLM Coding Plan` 到期或积分不足时，网关/开放平台会分别给
  **406** 或 **429 / code 1309 / 1113**。插件会把它们翻成中文提示。
* 网关签名密钥（`X-Auth-Appid` / `X-Auth-Sign`）取自 AutoClaw 2.4.3 客户端，
  智谱若更换 appId/appKey，需要同步更新 `lib/index.js` 里的 `AUTH_APP_ID` / `AUTH_APP_KEY`。
* 只支持 Windows（DPAPI 依赖 `powershell.exe`）。

---

## 实现注记

* `model.headers` 用 **getter** 而不是普通对象：签名含秒级时间戳，
  每次请求必须重算，否则一分钟后就过期。
* 错误改写挂在 `stream.push` 上：pi-ai 的错误事件形状是
  `{type:"error", reason, error: <assistant message 对象>}`，
  **不是** `error: Error`，所以要读 `error.errorMessage` 而不是 `error.message`。
* 注册顺序必须是 `registerAdapter` → `registerConfigurableProviders` → `registerModelDiscovery`，
  并且前两个要在 `finally` 里做「部分失败回滚」+ `ctx.effect` 里做「卸载释放」。
* `settingsNs` 必须取 `ctx.fiber.entry.options.id`（宿主按精确匹配查表），
  不能硬写包名。

---

## 许可

MIT © cbs48 — 见 [LICENSE](LICENSE)。

本项目与智谱 / AutoClaw 官方无关联，只是复用本机已登录客户端的会话。

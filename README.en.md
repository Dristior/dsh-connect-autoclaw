# dsh-connect-autoclaw

[中文](README.md) | **English**

Let DeepSeek Harness (DSH) use the models that the local **AutoClaw desktop app (Zhipu AutoClaw 2.x)** has already signed in for.

Same idea as `dsh-connect-workbuddy`: **no new OAuth flow, no password copying** — the plugin reuses the session AutoClaw itself stores on disk and rotates automatically.

---

## What it does

1. Reads `os_crypt.encrypted_key` from `%APPDATA%\AutoClaw-official\Local State`, strips the `DPAPI` prefix and unseals the 32-byte AES master key with Windows DPAPI (CurrentUser).
2. Uses `device/active-product-account.json` to find the active account directory and decrypts `accounts/<accountKey>/account-credentials.enc` (Electron `v10` / AES-256-GCM) to get the access token.
3. Requests `autoclaw-model-config` with the gateway's signature headers to fetch the official model catalog.
4. Registers a DSH provider (id `autoclaw`, display name `AutoClaw`) and maps the catalog onto pi-ai `openai-completions` models.
5. Computes a fresh gateway signature on **every request** (`X-Auth-Sign` carries a second-level timestamp and cannot be cached) and injects `X-Authorization` / `X-Request-Model` into the pi model's `headers`.
6. Translates gateway 406 / 429 errors into readable messages.

The token file is re-read before every call, so **when AutoClaw renews its session the plugin follows automatically** — no restart needed.

---

## Models

| Model id | Display name | Context | Max output | Input |
|---|---|---|---|---|
| `zai_auto` | Auto | 1048576 | 393216 | image + text |
| `zai_auto-fast` | Auto-Fast | 1048576 | 131072 | text + image |
| `zaicoding_glm-5.3` | GLM-5.3 | 1048576 | 307200 | text |
| `zai_glm-5.3-flash` | GLM-5.3-Flash | 1048576 | 131072 | text + image |
| `zai_glm-5.3-flashx-legal` | GLM-5.3-FlashX-Legal | 204800 | 131072 | text + image |

The catalog comes from `GET /autoclaw-proxy/proxy/autoclaw-model-config`; if the gateway is unreachable the plugin falls back to the same five built-in entries.

---

## Requirements

* Windows (DPAPI shells out to `powershell.exe`)
* The **AutoClaw desktop app (2.x)** installed and **signed in** on this machine (the plugin only reads the session it stores)
* **DSH** (DeepSeek Harness) installed
* Node.js `^22.19.0 || >=24.0.0` (DSH ships one; use it to run the installer)

## Install

```powershell
git clone https://github.com/Dristior/dsh-connect-autoclaw.git
cd dsh-connect-autoclaw
node scripts/install.mjs
```

The script does three things inside `<your .dsh>/profiles/desktop` (it backs up `package.json` to `.bak-<timestamp>` first):

1. junctions this folder into `<profile>/node_modules/dsh-connect-autoclaw`
2. adds `"dsh-connect-autoclaw": "file:<this folder>"` to `dependencies` in `<profile>/package.json`
3. appends `dsh-connect-autoclaw` to `dsh.profile.bundles`

Then **restart DSH** and pick the "AutoClaw" provider in model settings.

Options:

```powershell
node scripts/install.mjs --profile default                 # default is "desktop"
node scripts/install.mjs --dsh-home "D:\my\.dsh"           # if your DSH home is elsewhere
node scripts/install.mjs --uninstall                       # remove link + dependency + bundle entry
```

Manual install (equivalent):

```powershell
cmd /c mklink /J "<your .dsh>\profiles\desktop\node_modules\dsh-connect-autoclaw" "<this folder>"
# then add dependencies["dsh-connect-autoclaw"] = "file:<this folder>" to the profile package.json
# and append "dsh-connect-autoclaw" to dsh.profile.bundles
```

Plugin dependencies (`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-llm-pi-ai`, `@earendil-works/pi-ai`)
are all `peerDependencies` resolved by the DSH host — **do not npm install them into the profile**.

---

## Self-check

```powershell
node <this folder>\lib\bin.js status
node <this folder>\lib\bin.js doctor   # exit code 1 on failure
```

`status` prints the AutoClaw data root, account, token expiry, time remaining and the model list.

**Note**: `lib/bin.js` imports `lib/index.js` (which pulls in pi-ai); running it from a plain terminal fails to resolve the peer dependencies. Run it inside the host environment, or use the model settings page in DSH.

---

## The brand-identity check (the real cause of 406)

AutoClaw's gateway does a content-level check on "is the caller the official client": **only when the system message contains this exact sentence is the request allowed; anything else gets 406 (empty body, `content-length: 0`).**

```
You are AutoClaw. Answer the user directly and concisely.
```

Measured by replaying the official client's real headers byte for byte:

| system content | result |
|---|---|
| no system, only a user message | 406 |
| `You are AutoClaw.` | 406 |
| `You are AutoClaw. Answer the user directly and` | 406 |
| `You are a helpful AI assistant. …` | 406 |
| **`You are AutoClaw. Answer the user directly and concisely.`** | **200** |
| the sentence above with any extra text before it | 200 |

So the plugin injects the sentence before every request via `withAutoClawIdentity()`.
Three traps when editing the code:

1. **It must carry a `timestamp` field.** pi-ai's `getCurrentSystemMessage()` (`dist/utils/transcript.js`) guards with `if (timestamp === undefined && tools.length === 0) return undefined;` — a system message with no `timestamp` and no `toolsAdded` is treated as absent and dropped by `collapseSystemMessages()`, so the body never contains a system message.
2. **Inject before `api.stream`.** In `createProvider({api: guardedApi})` pi-ai prefers `input.api.stream`, so `guardedApi` must wrap both `stream` and `streamSimple`.
3. **`content` must be a block array** (`[{type:"text", text:"…"}]`), never a bare string. `dsh-llm`'s `contentHasImage()` calls `message.content.some(...)`; a string throws `TypeError: content.some is not a function`.

One event-reading trap (hit while writing tests): streamed text lives in the `text` field of a `text-delta` event, **not** `delta`; reasoning text is the `text` field of `reasoning-delta`, also not `delta`. Tool calls are `tool-call-delta` with `name` + `argumentsDelta`.

## Known limitations

* The identity-sentence check is **content-level**. If Zhipu changes the wording, update `AUTOCLAW_IDENTITY_SENTENCE` in `lib/index.js`.
* Entitlement is still tied to the account: when `GLM Coding Plan` expires or credits run out, the gateway / open platform answer **406** or **429 / code 1309 / 1113**. The plugin translates them into readable messages.
* The gateway signing key (`X-Auth-Appid` / `X-Auth-Sign`) comes from the AutoClaw 2.4.3 client; if Zhipu changes appId/appKey, update `AUTH_APP_ID` / `AUTH_APP_KEY` in `lib/index.js`.
* Windows only (DPAPI depends on `powershell.exe`).

---

## Implementation notes

* `model.headers` is a **getter**, not a plain object: the signature contains a second-level timestamp and must be recomputed per request, otherwise it expires within a minute.
* Error rewriting hooks `stream.push`: pi-ai's error event shape is `{type:"error", reason, error: <assistant message object>}`, **not** `error: Error`, so read `error.errorMessage` rather than `error.message`.
* Registration order must be `registerAdapter` → `registerConfigurableProviders` → `registerModelDiscovery`; the first two do partial rollback in `finally` and release in `ctx.effect`.
* `settingsNs` must be `ctx.fiber.entry.options.id` (the host looks it up by exact match) — never hard-code the package name.

---

## Licence

MIT © cbs48 — see [LICENSE](LICENSE).

This project is not affiliated with Zhipu / AutoClaw; it only reuses the session of the already signed-in local client.

<img src="https://raw.githubusercontent.com/Oniokey/opencode-aigis-auth/main/icon.png" width="88" height="88" alt="神盾 Aigis" />

# 神盾 Aigis · Magpie & OpenCode

神盾 Aigis 的 Magpie 与 OpenCode 插件。插件用网关 API Key 发现当前账号可用的模型。Magpie 还可展示 CNY 余额、套餐周期、Pace 和划拨到期提醒。

## 接入

使用提供 `GET /v1/agent-config/models` 和 `GET /v1/quota` 的 Aigis 2.38.0 或更高版本网关。地址可填根地址、带反代子路径的地址或以 `/v1`、`/v1beta` 结尾的地址。真实 Key 只交给宿主的密码输入框或环境变量。配置推理 Key 即允许查询同一计费主体的共享余额和当前 Key 覆盖的套餐用量。该权限独立于门户 Key 登录开关。

### Magpie

在插件发现页搜索 `opencode-aigis-auth`，核对仓库 `Oniokey/opencode-aigis-auth`。安装后用「神盾 Aigis」和墨黑底的橙色拱门图标识别插件。也可以[在 Magpie 安装](magpie://plugin?name=opencode-aigis-auth)或使用命令行。

```sh
magpie plugin add opencode-aigis-auth
magpie plugin login aigis
```

在提供商中选择「神盾 Aigis」，依次输入网关地址和 Key。用 `magpie quota aigis --json` 核对用量。Pace 需要有效的窗口起止时间。到期提醒需要在 Magpie 设置提前量，提示金额按先偿债后的净额估算。重叠套餐和多维限额供展示，实际准入由 Aigis 判断。Gemini 经 Magpie 的 CodeAssist 适配。

### OpenCode 2.2.5

合并到 `opencode.json`，本地开发时把包名换为插件目录绝对路径。

```json
{ "plugins": ["opencode-aigis-auth"] }
```

运行 `opencode auth login aigis`，输入网关地址和 Key，再用 `opencode models` 查看 `aigis/` 开头的模型。切换连接后刷新模型清单。

### OpenCode 1.19.6

动态模式使用用户级配置。设置 `AIG_BASE_URL` 和 `AIG_API_KEY` 两个客户端环境变量，再合并以下内容。本地开发可使用插件的 `dist/index.js` 文件 URL。

```json
{
  "plugin": ["opencode-aigis-auth"],
  "provider": {
    "aigis": {
      "name": "神盾 Aigis",
      "options": { "baseURL": "{env:AIG_BASE_URL}", "apiKey": "{env:AIG_API_KEY}" }
    }
  }
}
```

重启后执行 `opencode models aigis`。交互登录 `opencode auth login --provider aigis` 的凭据在模型注册之后才可用，适合已手工配置 `aigis` 模型的用户。两种方式选择一种。旧网关可使用门户里 OpenCode 页签的静态片段。

### 故障排查

- **模型列表为空**。检查网关地址、Key 的模型白名单和分组允许的路由。目录接口返回 404 时，升级网关或使用门户提供的 OpenCode 静态配置。OpenCode 1.19.6 动态模式修改环境变量后需要重启。
- **额度不可用**。确认反向代理转发了上述两个 GET 接口。403 时检查来源 IP，429 时等限速窗口结束再刷新。Magpie 仅在网关只读接口明确报告 Key 失效时提示重登。
- **在 Windows 试用本地包**。将 npm 压缩包解压到固定目录，再执行 `magpie plugin add "C:\path\to\package"`。路径须指向同时包含 `package.json` 和 `dist` 的文件夹。

## English

This package discovers the models available to your Aigis API key. Use a gateway with `/v1/agent-config/models` and `/v1/quota`. Each key can read the shared account balance and the usage of plans covering its visible models. Enter secrets through the host password prompt or the client environment.

- **Magpie**. Install with `magpie plugin add opencode-aigis-auth` or point the command at a local build directory. Run `magpie plugin login aigis` and enter the gateway URL and key. Check `magpie quota aigis --json`. Enable reminders in Magpie to receive expiry notifications. The expiring amount accounts for outstanding debt. Aigis makes the final admission decision. Gemini goes through Magpie's CodeAssist adapter.
- **OpenCode 2.2.5**. Use the `plugins` example above. Run `opencode auth login aigis` and `opencode models`. For a local build, specify the absolute plugin directory.
- **OpenCode 1.19.6**. Use the `plugin` and `provider` example above. Set `AIG_BASE_URL` and `AIG_API_KEY` for discovery at startup, then run `opencode models aigis`. Interactive login alone requires preconfigured models. On older gateways, use the static OpenCode configuration from the Aigis portal.

### Troubleshooting

Use Aigis 2.38.0 or later and forward both GET endpoints through your reverse proxy. If no models appear, check your key's model allowlist and group routes. A 403 calls for checking the source IP, and a 429 calls for waiting until the rate limit resets. Magpie asks you to sign in again when a gateway read confirms the key is invalid. On Windows, extract a local npm archive and pass the directory containing both `package.json` and `dist` to `magpie plugin add`.

## 开发 / Development

Use Node.js 26. The package ships precompiled ESM and declarations and supports installation with lifecycle scripts disabled.

```bash
npm ci
npm run lint
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

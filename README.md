# DSH Go 本机插件打包（节点监控 + WorkBuddy）

本仓库打包了两个本机 DSH Go 插件，供新机器下载安装：

| 插件 | 版本 | 说明 |
| --- | --- | --- |
| [`local-vps-monitor`](plugins/local-vps-monitor/) | 0.6.1 | 节点监控：延迟三层测量（TCP / Reality / 出口 IP）、连续采样中位数、SSH `tc` 限速三档；原生面板 `vps-panel`、`daily-panel` |
| [`local-workbuddy`](plugins/local-workbuddy/) | 1.2.0 | WorkBuddy：原生面板 `accounts`、输入框积分胶囊 `credit`、合并原 `dsh-connect-workbuddy` 的 provider / 账号池 / 签到 / 额度路由 / 设备 SDK |

## 一键安装（推荐）

要求：已安装并启动过一次 DSH Go（带 `dsh` 命令），Linux / proot Ubuntu 环境，root 或对该环境有写权限。

```sh
git clone https://github.com/<GITHUB_USER>/dsh-go-local-plugins.git
cd dsh-go-local-plugins
bash install.sh
```

`install.sh` 会：

1. 在 `$DSH_HOME/profiles/web/package.json` 的 `dependencies` 与 `dsh.profile.bundles` 中加入两个插件；
2. 把 `local-workbuddy/node_modules` 链接到宿主运行时 `node_modules`（DSH-GO 通常为 `/opt/dsh/node_modules`），供其解析 `@deepseek-ai/*`、`@earendil-works/pi-ai` 等宿主包；
3. 执行 `dsh --profile web --dump-config` 做配置展开检查。

安装后在 DSH Go 中：**对话列表 → 底部「本机引擎」→ 重启**，然后在插件页签 / 输入框胶囊看到效果。

可选环境变量：`DSH_HOME`（默认 `~/.dsh`）、`DSH_PROFILE`（默认 `web`）、`DSH_INSTALL_DIR`（DSH 包目录，脚本默认会根据 `dsh` 自动推断）。

## 离线包 / 手动安装

`dist/` 下有 `npm pack` 生成的压缩包及 `SHA256SUMS`：

- `dist/local-vps-monitor-0.6.1.tgz`：可直接通过 DSH Go 的「从本地导入」安装，或 `dsh plugin --profile web add ./dist/local-vps-monitor-0.6.1.tgz`。
- `dist/local-workbuddy-1.2.0.tgz`：包含宿主半侧完整构建产物；因为依赖宿主运行时的包，安装后需要让
  `node_modules` 指向宿主 `node_modules`（`install.sh` 会自动处理）。如果单独导入 tgz，请再执行：
  ```sh
  DSH_HOME="$HOME/.dsh" bash install.sh   # 会重新以 link 方式安装并建立链接
  ```

## 验证新机安装

```sh
bash verify-fresh.sh
# 追加真实引擎启动验证：
VERIFY_BOOT=1 bash verify-fresh.sh
```

脚本会新建一个隔离的临时 `DSH_HOME`（不接触现有会话、凭据和状态），执行 `install.sh`，然后检查：

1. profile 的 `dependencies` 与 `dsh.profile.bundles` 是否包含两个插件；
2. 两个插件的 `lib/index.js` 是否能被 Node 正常导入；
3. `dsh --profile web --dump-config` 是否包含两个插件条目；
4. 原生插件检查器 `dsh-go-plugin`（若本机存在）是否报告面板可见、无错误；
5. `VERIFY_BOOT=1` 时启动隔离引擎，确认 HTTP 可达且日志无模块解析错误。

2026-12-18 的验证结果见 [`docs/VERIFY-2026-12-18.md`](docs/VERIFY-2026-12-18.md)。

## 配置说明

### local-workbuddy

- 仓库不包含任何 WorkBuddy 账号 token、vault、设备状态或使用记录。
- 新机安装后，在 WorkBuddy 面板点「添加账号」走浏览器 OAuth；token 写入本机 `$DSH_HOME/workbuddy-vault/`。
- 需要 WorkBuddy 模型时，在 profile 的 `cordis.patch.yml` 配置 provider 或使用插件设置页。

### local-vps-monitor

- 仓库不包含 SSH 私钥。默认读取 `/root/workspace/clash-build/id_ed25519`，可用 `VPS_SSH_KEY`、`VPS_SSH_PORT`、`VPS_SSH_USER` 覆盖。
- 未配置私钥时面板仍可用，限速操作会显示不可用；目标服务器地址写在 `lib/index.js` 中。

## 目录结构

```
.
├── install.sh                     # 一键安装到 web profile
├── verify-fresh.sh                # 隔离环境验证
├── dist/                          # npm pack 产物与 SHA256SUMS
├── plugins/
│   ├── local-vps-monitor/
│   └── local-workbuddy/
├── THIRD_PARTY_NOTICE.md          # 第三方来源与许可说明
└── docs/VERIFY-2026-12-18.md      # 本次验证记录
```

## 许可与第三方

`local-workbuddy` 的宿主半侧构建产物源自 `dsh-connect-workbuddy`（MIT，Copyright (c) 2026 LaoDing），
原许可与第三方清单见 `THIRD_PARTY_LICENSE_dsh-connect-workbuddy.txt` 和 `THIRD_PARTY_NOTICES.md`。
`local-vps-monitor` 为本机自用插件。

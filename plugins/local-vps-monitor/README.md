# local-vps-monitor · 节点监控

DSH Go 手机原生插件，版本 `0.6.1`。

## 功能

- 面板 `vps-panel`（节点状态）与 `daily-panel`（每日汇总），入口在插件页签中。
- 延迟测试分三层：裸 TCP（标注可能被本地代理伪造）、Reality TLS 握手、出口 IP 核对，并连续采样取中位数。
- 限速三档（保守 100Mbit / 500Mbit / 解除），通过 SSH 对目标服务器执行 `tc qdisc`，操作前读取真实状态，幂等执行。

## 依赖与配置

- 目标主机与默认参数写在 `lib/index.js` 中。
- SSH 私钥默认从 `/root/workspace/clash-build/id_ed25519` 读取，可用环境变量覆盖：
  - `VPS_SSH_KEY`：私钥路径
  - `VPS_SSH_PORT`（默认 `22`）
  - `VPS_SSH_USER`（默认 `root`）
- 仓库不包含任何 SSH 私钥；未配置私钥时延迟测试仍可用，限速按钮显示不可用。

## 安装

在仓库根目录执行 `bash install.sh`：会把本目录以 `link:` 方式加入 `web` profile，并注册为 bundle。

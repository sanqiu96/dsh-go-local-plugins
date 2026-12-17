# local-workbuddy · WorkBuddy

DSH Go 手机原生插件，版本 `1.2.0`。本包已合并原 `dsh-connect-workbuddy` 的宿主能力：

- 原生面板 `accounts`（WorkBuddy 账号）：余额、今日签到、切换账号、添加账号（浏览器 OAuth）。
- 输入框胶囊 `credit`：当前账号积分概览。
- 宿主半侧：WorkBuddy 模型 provider、账号池、每日签到、额度路由、设备 SDK 与 `/plugins/dsh-connect-workbuddy/*` 路由。

## 依赖说明

宿主半侧依赖 DSH 运行时自带的 `@deepseek-ai/schemastery`、`@deepseek-ai/dsh-llm`、
`@deepseek-ai/dsh-llm-pi-ai`、`@earendil-works/pi-ai`。
仓库根目录的 `install.sh` 会在安装后把本插件的 `node_modules` 指向宿主运行时的
`node_modules`（DSH-GO 通常为 `/opt/dsh/node_modules`），以复用宿主依赖。单独拷贝
本目录时需手动建立该软链接，否则加载时会报 `ERR_MODULE_NOT_FOUND`。

## 凭据

本包不包含任何 WorkBuddy 账号凭据、vault、设备状态或使用记录。新机安装后需在
面板里点「添加账号」通过浏览器 OAuth 登录；登录后的 token 保存在本机
`$DSH_HOME/workbuddy-vault/`。

## 第三方许可

宿主半侧构建产物源自 `dsh-connect-workbuddy`（MIT，Copyright (c) 2026 LaoDing）及
其参考项目，详见同目录 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。

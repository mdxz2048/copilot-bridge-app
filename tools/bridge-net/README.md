# Windows tsnet 开发助手

在 App 根目录执行 npm run typecheck，然后到本目录构建与测试。

```powershell
$env:BRIDGE_TEST_DESKTOP = "1"
go test -tags ts_omit_logtail -count=1 .
node ../../scripts/build-network.mjs test -run TestBridgeRetry tailscale.com/net/netcheck
node ../../scripts/build-network.mjs build -ldflags "-s -w" -o bridge-net.exe .
```

不带参数运行时只做合成探测。设置 BRIDGE_CONTROL 为独立 Headscale HTTPS 地址、BRIDGE_GATEWAY 为网关产品 IPv4。首次用一次性 BRIDGE_AUTH_KEY 登记。BRIDGE_OBSERVE=short 在就绪时及第 5 秒采样，设为 1 增加第 15、30 和 60 秒。BRIDGE_TRIAL=1 核对中继角色和域名。

serve 仅供开发版 Electron 主进程拉起。打包版不启动。开发环境需要 BRIDGE_TRIAL=1、BRIDGE_TRIAL_ACCOUNT（用户 UUID）、BRIDGE_TRIAL_DEVICE（安装 UUID）、BRIDGE_GATEWAY 和 BRIDGE_GATEWAY_ID（网关 StableID）。首次为该测试账户提供独立单次 BRIDGE_TRIAL_KEY，切勿写入代码、日志或安装包。网关管理员必须核对该账户和设备后，将新节点的 StableID 设为网关 BRIDGE_CLIENT_ID。助手与命令行探针的状态目录分开。

助手从父进程标准输入读取配置，使用当前用户的随机 Windows 命名管道和独立会话凭据，不开本地 TCP 代理。退出或切换用户时父进程关闭标准输入。每 8 秒检查一次 mTLS 健康端点，直连且低于 350 ms 才报告可用，主进程 12 秒后丢弃过期状态。未就绪、账号不符、超过 128 MiB 或助手不可用时新请求走原 HTTPS。已经提交的请求发生网络错误时不自动换线重发。原协议明确报告 TOKEN_EXPIRED 时仍遵循原有刷新策略。

当前仅供单设备试验。发布前需接入 Cloud 动态登记、撤销、受保护的状态存储、助手签名校验和服务端灰度开关。禁用时退出开发进程并取消 BRIDGE_TRIAL，测试节点在控制面单独撤销。

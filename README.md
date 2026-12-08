# magpie-monitor（Magpie 监控）

零依赖、纯只读的 **Magpie 侧边栏独立监控页面插件**，支持 **K8s Pod / Docker 容器 / Linux 物理机与虚拟机 / macOS**：

- **内存水位与 Cgroup 限额**：自动识别 Linux Cgroup v2 / v1 容器上限（例如 20 GiB WorkingSet / Anon / Page Cache / Peak / OOMKill 计数），在物理机或虚拟机上自动切换为主机物理内存视角。
- **agy-tui / agy-cli 会话与子进程树剖析**：按 `magpie tui-helper (PTY) → agy (+ mcp-helper / sidecar)` 递归归组每个会话单元，展示实测单会话均值 / 中位数 / P90 / 峰值内存、生命周期内存增长量、平均每会话进程数、FD/PTY 占用与长会话标记，点击展开完整子进程树。
- **并发容量估算器**：基于当前安全水位（默认 85%，页面可实时切换 80% / 85% / 90% 及手动模拟单会话内存）和实测单会话内存（自动累计近期已完成会话样本校准），结合 PTY 与 PIDs 槽位上限，实时给出「**还能再开几个并发**」与「**理论总承载上限**」。
- **Magpie 运行指标、网络与磁盘卫生**：聚合 `magpie` 主进程、`bun` 插件宿主、`/v1/magpie/concurrency` 在途请求与排队通道、今日请求/Prompt 缓存命中率、网卡实时 Rx/Tx 带宽、TCP 各状态连接数（含 `CLOSE_WAIT` 预警）、FD/PTY 配额、`/config` 与 `/tmp/agy-tui-*` 临时目录残留监控。
- **零侵入与安全设计**：
  - 不修改 Magpie 主代码，不注册任何请求转发 middleware / fetch 钩子，对 AI 请求延迟 0 影响；
  - Linux 下直接读取 `/proc` 与 `/sys/fs/cgroup` 虚拟文件，**不 fork `ps`/`top`/`df`**，绝不读取 `/proc/<pid>/environ`（防密钥泄漏）；
  - 仅监听 `127.0.0.1`，在 `magpie web` 远程浏览器模式下由 Magpie 原生 `/_magpie/service/` 自动反代并复用登录鉴权；切走页面自动暂停高频刷新。

## 安装

### 方式一：通过本地路径或 Git 仓库安装

```sh
# 从 Git 仓库安装（推送到 GitHub 或公司内网 GitLab 后）
magpie plugin add github:<你的用户名>/magpie-monitor

# 或在容器/本机直接通过路径安装
magpie plugin add /path/to/magpie-monitor
```

安装并启用后，刷新 Magpie 界面，在左侧边栏 **插件（Plugins）** 下点击 **「Magpie 监控」** 即可打开。

### 方式二：本机独立预览（无需 Magpie 即可调试界面）

```sh
node server.mjs
# 浏览器打开 http://127.0.0.1:3458/
```

## 插件配置项（Options）

可在 Magpie `Plugins → Installed → Magpie Monitor → Options` 修改：

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `port` | `3458` | 插件本机只读服务监听端口（仅绑定 `127.0.0.1`） |
| `sampleIntervalSec` | `10` | 后台环形缓冲低频采样间隔（秒，3~120） |
| `historyPoints` | `180` | 内存中保留的历史曲线点数（默认 180 点，内存占用 < 1MB） |
| `safeMemoryPct` | `85` | 并发容量估算默认安全内存水位（50~95%） |
| `fallbackSessionMb` | `512` | 尚未观测到任何 `agy` 会话时的参考单会话估值（MiB，产生请求后自动校准） |
| `gateway` | `""` | 可选手动指定 Magpie 网关地址（留空自动探测本机 `MAGPIE_ADDR` / `gateway.json` / `127.0.0.1:3425`） |

## 测试

```sh
npm test
```

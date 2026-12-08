# FOR AI — 本仓库交接说明（AI 助手必读）

> 本文件供 AI 助手阅读，用于理解本仓库、回答用户问题、指导部署与排错。
> 全部为事实陈述与判定规则，请据此作答，不要凭空发挥。人类用户请看 `docs/快速上手-人话版.md`。

## 0. 一句话定位

这是一套让 Komari 面板显示**被监控机 CPU 温度 + 电量**的完整方案，外加 CPU 型号/分级/跑分链接等展示定制。服务端与主题**零改动**，只靠「乙机换改造 Agent + 甲机装合并插件」实现。本仓库同时是 Go 源码仓库、插件仓库、编译产物仓库和文档仓库。

## 1. 角色与拓扑

- **甲机（面板端）**：运行 Komari 服务端 + Web 面板，装插件。
- **乙机（被监控机）**：跑本仓库编译出的改造 Agent，负责采集上报。
- 两端走 Komari 原生 agent→server 协议；插件在服务端 HTTP 响应阶段改写数据，服务端源码不改。

## 2. 当前版本状态（判定基准，勿用旧信息作答）

| 组件 | 当前有效版本 | 位置 |
|---|---|---|
| 改造 Agent | 基于官方 `44b9eaa`，含 CPU 温度 + 电量采集，18 平台 | `releases/komari-agent-温度电量版-全平台.tar.gz` |
| 面板插件 | **合并版 v3.0.0（五合一）** | `plugin/suite/komari-monitor-suite-v3.0.0.zip` |
| 主题 | Glassmorphism v3.4.5，原版未改 | `theme/komari-theme-Glassmorphism-v3.4.5.zip` |
| 人类入门文档 | 小白版快速上手 | `docs/快速上手-人话版.md` |
| 技术文档 | README / 插件说明 / 改造指南 | `README-CUSTOM.md`、`plugin/suite/说明.md`、`docs/Agent改造文档-给其他版本用.md` |

**历史版本已废弃，不要推荐用户安装**：
- 纯温度插件 v2、v3.0.0 初版（`module.exports` 报错）、v3.0.0-1（`req.body` 判断 bug）、**v3.0.1**（单插件，已被合并版取代）。
- 旧的 `cpu-model-manager` + `cpu-temp-report` 两个插件也已合并，不要再让用户装这两个。

## 3. 核心数据流（务必理解，否则答不准）

```
乙机 Agent 读本机 CPU 温度 (/sys/class/thermal + hwmon) 与电量 (/sys/class/power_supply 或 acpi)
  └─ 伪装成两个 GPU 设备塞进 report.gpu.detailed_info:
       device_name="CPU_Temp"  → Temperature=CPU温度
       device_name="Battery"   → Temperature=电量百分比(0-100)
  └─ Agent 照常上报 → 服务端 metricstore 存为 gpu.temperature，tag: device_name=CPU_Temp / Battery
       └─ 甲机合并插件拦截 /api/rpc2 响应，串行处理同一份 res.body：
            ① cpu_name 改写（型号覆盖）
            ② 注入 metric_key="temperature" 的 series → 主题「系统温度」独立曲线/卡片
            ③ 回填 records / latest map 里的 temp 字段 → 卡片显示真实值
            ④ 从 gpu.temperature 里剔除 CPU_Temp 和 Battery 假设备 → GPU 曲线只剩真显卡
       └─ 电量另有独立通道：设备脚本 POST /api/cpu-model/battery → 插件存 battery.json → GPU 卡旁徽章显示
```

**为什么借道 GPU**：主题「系统温度」读的是独立指标 `temperature`，但服务端 metricstore 没定义也没组件写入它；Agent report 顶层也没有 temperature 字段，只有 GPU 设备结构里有 `Temperature`。所以在服务端零改动约束下，借道 GPU 通道再由插件搬回独立指标是最优解。不要建议改服务端，除非用户明确要求真正的独立指标（那需要改 metrics 定义且失去官方镜像可升级性）。

## 4. 为什么两个插件必须合并（用户常问）

两个插件原本都往 `/api/rpc2` 挂 `response` hook 且都改 `res.body`，同时装会互相覆盖、行为不确定。合并版改成**单一 hook**：先改 cpu_name，再做温度注入/回填，串行处理同一份响应。同时把 `Battery` 电量假设备也从 GPU 曲线剔除，电量改走独立 POST 徽章，两条路互不干扰。

## 5. 五大功能（合并版）

1. **按服务器指定 CPU 型号**：管理页按 UUID 改写 `cpu_name`（HTTP + WebSocket）
2. **手动分级与标签**：S/A/B/C/D/? 与主题内置标签
3. **自定义跑分链接**：按服务器/按型号/默认三级优先
4. **GPU 旁实时电量**：脚本 POST 上报，3 分钟无上报判离线，徽章显示百分比+充电状态
5. **CPU 温度独立显示**：注入 temperature 指标 + 回填 temp + GPU 曲线去污

## 6. 部署步骤（标准流程）

1. **乙机换 Agent**：从 `releases/` 压缩包按平台选二进制。Linux x86_64 → `komari-agent-custom-linux-amd64`；ARM64 → `...-linux-arm64`；老路由器 MIPS → `...-linux-mipsle-softfloat` / `...-mips-softfloat`（用 `uname -m` 判断架构，放错浮点版本会 `Illegal instruction`）。替换原 Agent、保留原文件名与可执行权限、重启服务。**配置/token/UUID 沿用，无需改动**。
2. **甲机装插件**：面板后台 → 插件 → 上传 `plugin/suite/komari-monitor-suite-v3.0.0.zip`，权限**五项全勾**（`node`、`allowHooks`、`allowRoutes`、`allowSystemRPC`、`allowHTMLInject`），启用。
3. 若装过旧插件：先卸载旧的再装合并版；配置不丢（`short` 仍是 `cpu-model-manager`，各 json 沿用原路径）。
4. 强刷详情页（Ctrl+F5），等 1~2 分钟预热缓存。

## 7. 验证与成功判据（按此判断，不要猜）

- 访问 `http://面板/cpu-temp-status`，返回 `{"ok":true,"latestByNode":{"<uuid>":<温度>},"points":N}`：
  - `points > 0` 且 `latestByNode` 有正数 → 温度链路通。
  - `points == 0` → 乙机没上报，问题在 Agent，不在插件。
- 详情页：「系统温度」卡片显示真实值（非 0.0），出现独立曲线；GPU 曲线里**既没有 CPU_Temp 也没有 Battery**。
- 电量：管理页看在线状态；详情页 GPU 卡旁徽章显示百分比。
- 曲线特征：真实温度约 45~48℃、每分钟一点、波动约 2℃，平缓有起伏为正常；完全水平直线才异常。

## 8. 排错决策树

- 卡片 0.0 / 曲线空：先看 `/cpu-temp-status` 的 `points`。`points=0` → 乙机问题（Agent 是否换了、服务在跑、`cat /sys/class/thermal/thermal_zone*/temp` 有无毫摄氏度值）；`points>0` 但页面 0 → 插件问题（确认 v3.0.0 合并版、权限给全、清缓存重启面板）。
- 温度数值离谱 → 传感器选错，按 `for z in /sys/class/thermal/thermal_zone*; do echo $z $(cat $z/type); done` 调整 `cputemp_linux.go` 关键字重编。
- Windows/macOS/FreeBSD Agent 无温度 → 正常，采集函数在这些平台返回 0；被测机是 Linux 即可。
- 电量徽章不显示 → 设备脚本没跑或超 3 分钟；检查 POST 接口与 token。
- `/api/rpc2` 响应未被改写 → 关键事实：**response hook 里 `req.body` 恒为空**（Komari 运行时 `hookRequestObject(vm, r, nil)`），插件只能按 `res.body` 内容特征判断类型。此 bug 已修复，勿再建议用 `req.body`。
- 装插件报 `module is not defined` → 说明用的是废弃版本；合并版已删除 `module.exports`， Komari 运行时从全局找 `load/unload`。

## 9. 回答用户时的注意事项

- 用户技术能力强（RTOS、固件、逆向、Go 编译都聊过），直接给结论和源码级依据，不要过度科普；偏好简洁直接，但判断依据要给实测数据/源码事实。
- 涉及"能不能单独显示/为什么在 GPU 里"——用第 3 节标准答案，别说成主题不支持（主题其实支持独立 `temperature`，只是没数据源）。
- 始终指向**合并版 v3.0.0 插件**和**温度电量版 Agent**，不要指向任何历史版本。
- 文件交付路径：最终文件在 `/workspace/`，本仓库是分发与源码中心。
- 重新编译/打包/推仓库**不会影响已安装运行的插件**——插件跑的是面板服务器本地文件，与仓库无自动同步；只有用户在面板主动替换 zip 才会重载。
- 推送 GitHub 若遇 502：是 git 默认 HTTP/2 走代理被拦，用 `git -c http.version=HTTP/1.1 push`；大文件走 HTTP/1.1 可成功，GitHub 会给超过 50M 的警告但不影响使用。

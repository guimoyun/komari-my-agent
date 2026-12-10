# Komari CPU 温度方案 — 最终总结

> 历史方案：本文保留早期实现与部署记录，可能包含旧安装包或过时结论。当前部署以 [仓库首页](../README.md)、[合并插件说明](../plugin/suite/说明.md) 和 [电量说明](Agent电量采集-说明.md) 为准。

## 一句话方案

乙机 Agent 把 CPU 温度**借道 GPU 通道**上报；甲机插件把温度抽出来，喂给主题的独立「系统温度」曲线，同时从 GPU 曲线里抹掉。服务端、主题零改动。

```
乙机 Agent 读 CPU 温度 → 伪装成 CPU_Temp 的 GPU 设备上报
  → 服务端存 gpu.temperature(tag: device_name=CPU_Temp)
    → 甲机插件拦截响应：注入 temperature 指标 + 剔除 GPU 里的 CPU_Temp
      → 主题「系统温度」独立曲线 + 卡片显示真实温度
```

## 最终交付物（只有这三个，其他都是历史版本）

| 文件 | 用途 | 装在哪 | SHA256 |
|---|---|---|---|
| `komari-agent-cputemp-全平台打包.tar.gz` | 温度采集 Agent（12 平台） | **乙机**（被测机） | `e2ff9ce56ebb41f5e270e65e2d71cc5b4763d8decf304d059737d8831a1084bf` |
| `komari-cpu-temp-plugin-v3.0.1.zip` | 独立显示插件 | **甲机**（面板） | `4a58a3a39f7ed3b0538aac1a6ff242c74e4748304e86533822425f0ce1b19757` |
| `komari-theme-Glassmorphism-v3.4.5.zip` | 主题（无需改动） | 甲机，已装则不用动 | — |

Agent 单平台包在 `komari-agent-releases/`（主流 12 平台）+ `MIPS补充包.tar.gz`（6 个 MIPS），均含 `SHA256SUMS.txt`：
- 主流：Linux(amd64/arm64/386/arm/loong64)、Windows(amd64/arm64/386)、macOS(amd64/arm64)、FreeBSD(amd64/arm64)
- **MIPS 补充**：`mipsle`/`mips`/`mips64le`/`mips64`（默认 hardfloat）+ `mipsle-softfloat`/`mips-softfloat`
  - OpenWRT/老路由器多为小端软浮点 → 用 `linux-mipsle-softfloat`；确认硬浮点才用 `mipsle`。放错会报 `Illegal instruction`。

## 部署

1. **乙机**：解压对应平台包，用里面的 `komari-agent-cputemp-<平台>` 替换原 Agent 二进制，重启服务。配置、token、UUID 全部沿用。
2. **甲机**：卸载旧插件 → 上传 `komari-cpu-temp-plugin-v3.0.1.zip` → 权限全允许（`allowHooks` / `allowSystemRPC` / `allowRoutes`）→ 启用。
3. 强制刷新详情页（Ctrl+F5）。等 1~2 分钟预热。

## 验证

- `/cpu-temp-status` 返回 `points > 0`、`latestByNode` 有值 → 数据通了。
- 详情页「系统温度」卡片显示真实值（不再 0.0），独立温度曲线有起伏。
- GPU 曲线里不再有 `CPU_Temp`，只剩真实显卡。

**关于曲线幅度**：温度是真实采集的，你这台 AMD A6-1450 实测 45.7~47.8℃、每分钟一个点、波动约 2℃。曲线会比较**平缓**，这是真实情况——判断标准只看它是不是一条完全的水平直线，有起伏就是通的。

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| `/cpu-temp-status` points=0 | 乙机 Agent 没上报。确认已换二进制、在跑、传感器可读（`cat /sys/class/thermal/thermal_zone*/temp`）。 |
| 卡片仍是 0.0 | 插件没生效。确认是 v3.0.1、hook 权限给了、强制刷新或重启面板服务。 |
| 温度值差很多 | 传感器选错（读到南桥/电池）。把 `for z in /sys/class/thermal/thermal_zone*; do echo $z $(cat $z/type); done` 输出发我加关键字重编。 |
| Windows/macOS Agent 无温度 | 正常，采集函数在非 Linux 返回 0；被测机是 Linux 即可。 |

## 为什么绕这一圈（原理，供留档）

- 主题白名单里有独立指标 `temperature`（`case "temperature": e.temp = a`），但服务端 metricstore **没有定义、也没写入**这个指标 → 曲线天生是空的。
- Agent 的 report 顶层也**没有** temperature 字段，只有 GPU 设备结构能带温度 → 只能借道 `gpu.temperature`。
- 插件在**响应层**做搬运：注入 `temperature` series（独立曲线出现）+ 剔除 `gpu.temperature` 里 `device_name=CPU_Temp` 的点（GPU 曲线干净）。
- 关键实现细节：Komari 的 response hook 里 `req.body` 恒为空，所以插件**只能根据 `res.body` 的内容特征判断响应类型**——这是 v3.0.1 修复的核心 bug。

## 已验证

- 用抓包得到的真实响应结构测试，`getNodeRecentStatus`、`getNodesLatestStatus`、`queryMetrics` 三个分支全部回填成功。
- 线上实测：98 个温度点、逐分钟变化、波动 2.17℃，独立曲线有真实走势。

## 废弃文件（别用错）

| 文件 | 为什么废弃 |
|---|---|
| `komari-cpu-temp-plugin.zip` | v2，温度仍挤在 GPU 曲线里 |
| `komari-cpu-temp-plugin-v3.0.0.zip` | 两个 bug：`module is not defined`、`req.body` 空导致回填不执行 |
| `komari-cputemp-agent.tar.gz`、`komari-cputemp-plugin/` | 早期手动改造的源码包，已被编译好的二进制取代 |
| `说明.md`、`温度显示-安装说明.md`、`CPU温度独立显示-插件v3说明.md` | 过程文档，**以本文件为准** |

# CPU 温度独立显示插件 v3.0.1

> 历史方案：本文保留早期实现与部署记录，可能包含旧安装包或过时结论。当前部署以 [仓库首页](../README.md)、[合并插件说明](../plugin/suite/说明.md) 和 [电量说明](Agent电量采集-说明.md) 为准。

## 这次改了什么

之前 v2 只是把温度回填到详情页卡片，温度曲线仍挤在 **GPU 曲线**里（因为 Agent 借道 `gpu.temperature` 上报）。v3 做两件事：

1. **把 CPU 温度注入主题真正读取的独立指标 `temperature`** —— 主题「系统温度」作为独立曲线/卡片出现，不再混在 GPU 里。
2. **从 GPU 曲线中剔除 `CPU_Temp`** —— `gpu.temperature` 里 `device_name=CPU_Temp` 的点被移除，GPU 曲线只剩真实显卡。

服务端、主题、Agent **全部零改动**，只换这个插件。

## v3.0.1 修复记录（关键）

| 版本 | 问题 | 修复 |
|---|---|---|
| v3.0.0 初版 | 脚本末尾误加 `module.exports`，报 `module is not defined` | 删除，改用全局 `load`/`unload` |
| v3.0.0-1 | response hook 里 `req.body` **恒为空**（Komari 运行时构造 response hook 时传的 body 是 nil），导致所有基于请求内容的判断失效，温度回填没执行 → 页面仍显示 0.0°C | **改为完全根据 `res.body` 的内容特征判断响应类型**，不再依赖 `req.body` |
| **v3.0.1** | 补充回填 `getNodesLatestStatus` 的 `{uuid:node}` map 结构（详情页顶部卡片用它） | 三个分支全部覆盖并用抓到的真实响应验证通过 |

> 我是通过浏览器抓包这个详情页的实际 RPC 响应定位到根因的：页面读温度走 `common:getNodeRecentStatus`（records）和 `common:getNodesLatestStatus`（map），而 `req.body` 在 response hook 里是空的。

## 效果（用真实响应验证）

| 响应 | 回填结果 |
|---|---|
| `getNodeRecentStatus.records[]` temp:0 | → `[46, 47]` ✅ |
| `getNodesLatestStatus[uuid].temp:0` | → `47` ✅ |
| `queryMetrics` 含 GPU 温度 | → 注入独立 `temperature` series + 剔除 CPU_Temp ✅ |
| 节点间隔离 | ✅ 按 entity_id / client 匹配，不串温度 |

## 安装 / 升级

1. 面板管理后台 → 插件 → 卸载旧的 `cpu-temp-report`（或先停用）。
2. 上传 `komari-cpu-temp-plugin-v3.0.1.zip` 安装。
3. 权限全部允许：`allowHooks`、`allowSystemRPC`、`allowRoutes`。
4. 启用插件。等 1~2 分钟（启动会预热拉取温度历史）。

> 乙机 Agent 不需要动 —— 继续用之前的 CPU 温度版。

## 验证

1. `/cpu-temp-status` → `{"ok":true,"latestByNode":{...},"points":N}`，`points>0` 即数据通。
2. 详情页：
   - 「系统温度」卡片显示真实 CPU 温度（不再是 0.0）；
   - 出现独立 CPU 温度曲线；
   - GPU 曲线里不再有 CPU_Temp。

若卡片仍为 0：**强制刷新页面**（Ctrl+F5）或重启面板服务让 hook 重新挂载。

## 校验

```
文件名: komari-cpu-temp-plugin-v3.0.1.zip
SHA256: 4a58a3a39f7ed3b0538aac1a6ff242c74e4748304e86533822425f0ce1b19757
```

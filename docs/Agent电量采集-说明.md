# Agent 能力心跳与面板显示

当前方案由 Agent 独立上报电池和温度能力，面板插件分别保存和显示两种能力。设备没有电池或温度传感器时，Agent 明确发送 `available:false`，不会生成伪造卡片。正式版 Agent 从 `v1.0.6` 开始支持此能力心跳；协议、采集逻辑和排障详见[能力心跳技术设计](能力心跳技术设计.md)。

## 接口

```http
POST /api/cpu-model/capabilities?token=<Agent令牌>
Content-Type: application/json
```

请求主体：

```json
{
  "reported_at": "2026-12-11T00:00:00Z",
  "agent_version": "v1.0.6",
  "battery": {"available": true, "level": 68, "charging": true, "status": "charging"},
  "temperature": {"available": true}
}
```

没有硬件时分别发送 `{"available":false,"reason":"not_present"}` 或 `{"available":false,"reason":"not_detected"}`。Agent 不把 UUID 当作可信身份；服务端从认证令牌对应的 Agent principal 确定 UUID，若请求携带 UUID 只能用于一致性校验。

## 状态规则

- 能力心跳每 60 秒发送一次，服务端使用接收时间判断离线。
- 有电池且心跳超过 180 秒：保留最后电量并标记离线。真实 `0%` 正常显示。
- 心跳明确发送 `battery.available:false`：立即隐藏该 UUID 的旧电量。温度同理，两个能力互不影响。
- VPS 等无电池、无温度设备不会显示伪造的空卡片。
- 同一 UUID 更换硬件后，新心跳覆盖旧状态；插件重启后从 schema 2 的 `battery.json` 恢复。旧版 Battery GPU 指标不会迁移为新状态。

## 温度链路

CPU 温度暂时保留 `CPU_Temp` 指标用于历史图表兼容，插件会将它注入独立的 `temperature` 曲线并从 GPU 曲线移除。电量不再使用 `gpu.temperature(device_name=Battery)`。

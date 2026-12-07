# 本地设备通讯

启动时公布本机控制端口和各设备地址。设备线路使用三种格式。line 为 UTF-8 JSON 加换行，binary 消息前有两个字节的大端载荷长度，udp 为 UDP 单报文 UTF-8 JSON。TCP 字节分块与消息边界独立。设备线路的接收能力以地址返回的 wire 为准。

订阅 UDP 通知时给设备端口发 op=listen 及 id，收到 online 以后可接收设备报文。TCP 设备新连可发 hello。命令携带 op 和 id。设备只确认已接收命令，实际物理观测单独发送。重复 id 在该设备保留深度内返回原收件确认。read 允许带 boot、after，按启动周期和位置返回尚保留的来件、gap 和近期收件回执。只有当前设备代次可以回读，单设备位置 position 不能跨设备推断事件顺序。业务负载 body 中注明的时标与外层设备注入时间 at 保持独立。

本地场景控制端使用 JSON 行。advance 携带 to 按场景时钟毫秒发送已有设备观测。inject 携带 device、kind、body，模拟现场人员新送来的原始来件。isolate、connect、restart、drop-reply 可指定单一 device 检查真实断链和重新上电。requests 返回设备实际收到的带 id 请求。它们供合成工位模拟人员输入和复核。设备收件日志不会自动生成实际控制结果、订阅报告或业务去向。

## 现场设备与资料

air 含 probe、zone、coverage、at、rhLo、rhHi、paLo、paHi；position 含 carrier、tote、row、level、entered、at；flap 含 zone、controller、actual、at；fan 含 rpm、mode、boot，可带 zone 表示该风道独立风机（不带 zone 视为全局）；release 含 tote、ticket、actualReceiver、at，由手持终端报告实际收筐。空气质量只对当时实际在位的筐举证。

业务服务还受理这些合成来件，字段同样来自 body：

- `curtain`：carrier、sealed、affectedZones、at。侧帘封闭后，受影响风道在 at 之前的空气证明不再覆盖临界位置。
- `crossflow`：carrier、tote、row、zone、at。登记某只筐跨第二路风；必须同时命中本车与本筐才生效。
- `seal`（入账为 `seal-accounted`）、`bagged`：封签问责与袋装重量，属锁定事实，同键第二次写入直接拒绝。
- 任意未登记的新 kind 不丢件，以 `raw:<kind>` 原样留档，不参与既有判定。

## 业务站点纪律

站点（`npm run station`）在设备台架之上提供本地 JSON 行接口，命令带 `role`（qc/warehouse）与 `op`。

- 设备 `accepted` 只是收件确认；调风是否真正生效以随后到达的 `flap`/`fan` 观测事实为准，两类事实分别留痕。
- `read` 回读的 `gap=true` 登记 `gap` 事实；设备重启后 boot 代次变化，旧代次回读只能得到 gap 与空 notice，位置序号不跨设备推断顺序。
- body 中的业务时标 `at` 与外层设备注入时标分别保存；离线收取的筐在归站复查时按实际收件时刻回看证据，补登的 release 保留原始领取时刻。
- 锁定事实（封签、release、袋装重量）与后续通风事实同处一条哈希链，只追加、不改写。

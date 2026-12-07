# 地瓜周转筐的可证通风与到站分流

本地设备台架供多层筐道的风速、温湿和实际装载联调，提供合成现场参数、设备各自的传输入口和现场原始读数。设备字段与通信见 [本地设备通讯](docs/equipment.md)。

使用 Node.js 22.14.0 和内置库，无第三方依赖。

- `npm test`：17 项测试，覆盖报文/回读/断线的设备行为、证据引擎与岗位闭环。
- `npm run equipment`：只启动模拟设备，第一行打印端口。
- `npm run station`：同时启动模拟设备与本地设备服务，第一行打印
  `{ equipment: {controller, devices}, station: {port} }`。
- 站点端口接受 JSON 行命令（每条一行，携带 `role` 与 `op`），同样返回 JSON 行。

可以向本地控制端注入新设备来件；`fixtures/session.json` 是首车场景，
`fixtures/round2.json` 是含侧帘封闭、临界低风口与跨风筐的到站车场景。
合成观测只说明终端资料怎么来，业务服务不操作任何真实生产设备。

## 服务分层

| 模块 | 职责 |
| --- | --- |
| `src/journal.mjs` | 追加式事实台账，哈希链校验；封签问责、实际领取、袋装重量为锁定事实，拒绝二次写入 |
| `src/topology.mjs` | 堆位/独立风道/跨风筐，挡板实际开度、风机、侧帘时间线，全部实时查台账 |
| `src/evidence.mjs` | 两种探头节拍下的可证区间、失证区间（含无法定位的保守范围）与岗位准绳判定 |
| `src/cover.mjs` | 唯一可移动导风罩的互斥调度、两套观察方案与暴露归责 |
| `src/planner.mjs` | 发货请求分层答复、侧帘切断后的独立验放、倒排下次可出货时间及依据 |
| `src/dispatch.mjs` | 扫码领取可证数量、手持机隔离离线收取、归站按原始证据复查与额度释放 |
| `src/gateway.mjs` | 三种线路接入、UDP 订阅、断链重连、代次/gap 回读、命令幂等 |
| `src/station.mjs` | 组装以上模块，按岗位（qc/warehouse）授权的本地 JSON 行接口 |

## 关键纪律（对应现场误判风险）

1. **只对实际在位的筐举证。** position 事实切出在位区间，换堆后新区间与旧区间互不借用读数。
2. **四类事实互相追到。** 每个可证区间都带 air/position/flap/fan 的台账序号引用；
   挡板只认 `actual` 实际开度，设备 `accepted` 仅表示收到命令。
3. **盒式探头整段存疑。** 只报上下限的盒子，压差下限不达标或区间内挡板关闭，整段不举证。
4. **失证保守显示。** 边界无观测落点的区间标 `unlocated`，直接取在位边界；
   最长失证超过 `maxBlindMinutes` 即不可出货。
5. **锁定事实不可改写。** 已问责封签、实际领走的筐、袋装后重量，后来的通风变更只能新增事实。
6. **侧帘切断旧证。** 封闭时刻之后低风口临界位只接受新观测，须复检位独立验放。
7. **暴露归当时的筐。** 导风罩换位的几分钟暴露按 position 时间线归责，
   新鲜读数不套给旧位；导风罩同一时刻只能服务一条风道。
8. **离线收取归站复查。** 隔离时先记离线收件，复查按实际收件时刻回看原始证据，
   不足则释放预占额度并列出还须记录。

## 站点命令一览

| 岗位 | op | 说明 |
| --- | --- | --- |
| qc | `carrier-in` | 来车登记：堆位、侧帘封闭、独立风道 |
| qc/warehouse | `record` | 录入观察单等任意事实（未知 kind 以 `raw:` 留档） |
| qc | `restack` | 换堆，落离场+入场两条 position 与暴露事实 |
| qc | `adjust-flap` | 发起调风命令，只拿收件确认，物理结果等 flap 事实 |
| qc | `plan-cover` | 导风罩方案：`wall-trial` 或 `sweep-then-reinspect` |
| qc | `move-cover` | 确认导风罩调整并落账（含暴露归责） |
| qc | `qualify` | 单筐判定或整车汇总 |
| qc | `reinspect` | 临界筐换到 confirmed 复检位 |
| warehouse | `shipment-request` | 发货请求分层答复与倒排时间 |
| warehouse | `scan-release` | 按可证数量扫码领取，不可证拒绝 |
| warehouse | `offline-intake` / `reconcile` | 隔离离线收取与归站复查 |
| warehouse | `quota` | 可领取额度（ready-now 且未领走） |
| 两岗位 | `journal` / `verify` | 台账导出与哈希链校验 |

# Changelog

## 3.5.0-r12

- 补齐系统菜单标题中文翻译。

## 3.5.0-r11

- 压缩移动端页面长度与节点列表排布。

## 3.5.0-r10

- 优化曲线、系统设置与各面板排版及保存栏显示逻辑。

## 3.5.0-r9

- 界面排版调整。

## 3.5.0-r8

- 优化整体界面与排版，适配桌面、平板与手机端。

## 3.5.0-r7

- 优化曲线节点交互与排版，支持滑块、图表拖动加点与节点均布。

## 3.5.0-r6

- 文案调整。

## 3.5.0-r5

- 文案调整。

## 3.5.0-r4

- 界面样式调整。

## 3.5.0-r3

- 统一语言包键命名空间并补齐诊断文案本地化。

## 3.5.0-r2

- 修正 LuCI 视图资源映射与打包守卫，递增 `PKG_RELEASE`。

## 3.5.0

- **模组温度支持 QModem 厂商缓存，与 mt5700d 互斥二选一**：因 `luci-app-mt5700`
  与 QModem 在同一台设备上本身互斥（只安装/运行其中一个），本版本不再把两套来源
  叠加回退，而是严格选择唯一来源：
  - **`auto`（默认自动二选一）**：检测到 mt5700d 已安装（存在 conffile
    `/etc/config/mt5700d` 或共享环文件 `/var/run/mt5700d/chiptemp-ring`）时只选
    **mt5700** 源；否则判定为 **QModem** 源。两个来源绝不交叉读取对方残留文件。
  - **显式指定**：支持在 UCI `h5000m_fancontrol.settings.modem_source` 设为
    `'mt5700'` 或 `'qmodem'`（或 `'auto'`），也可用环境变量
    `H5000M_FAN_MODEM_SOURCE` 覆盖（测试/临时排障）。
- **mt5700 源**：保持 3.4.0 机制，守护进程每 90 秒读 mt5700d 共享环并自缓存到
  `module_cache`；传感器只读该快照，缺失时返回 `status="missing"` / `value_c=null`。
- **QModem 源**：只读 `H5000M_FAN_LEGACY_CACHE_DIR`（默认 `/tmp`）下
  `cache_base_info_*`、`cache_*info*` 文件（不访问 `module_cache` 快照，也不调用
  ubus/AT）。按文件 mtime 从新到旧排序，剔除超过
  `H5000M_FAN_QMODEM_CACHE_MAX_AGE`（默认 **300 秒**，设 0 关闭 mtime 时效限制）或
  明显超前于当前时钟的文件；解析同一 JSON 对象内 `"key":"temperature"` 的 `"value"`
  整数字段（与历史 `grep -Eo` 口径一致），校验 `-40..150 ℃` 后返回 `source=
  "qmodem-cache"` 的正常有效读数，界面直接显示温度并标注 `QModem cache`。
- **显示与文案**：所选来源无数据时温度条与温度监控表统一显示「无数据」，模块缺失
  角注改为来源中性的 `No data · mt5700d / QModem`；`test-status-contract.sh` 新增
  CLI 端到端测试覆盖 QModem 模式读取与两个方向的互斥隔离断言。Rust 测试增至
  114 单元 + 41 回归。

## 3.4.0

- **模组温度改为两插件文件联动（彻底去 ubus/AT 通道）**：
  - 废弃 3.3.0 的 `ubus call mt5700d at` 后台查询线程与鉴权参数解析，也不再读取
    `/tmp/cache_base_info_*` 等旧 QModem 厂商缓存。根因是旧 ubus `at` 返回的是
    `{"id":...,"result":...}` 信封而非顶层 `data` 字符串，且 `mt5700d` 的
    `StateCache` 只在前端活跃窗口内维持后台轮询，页面未打开时温度读数不更新。
  - 配套要求 `luci-app-mt5700 >= 2.3.0`：其 `mt5700d` 后端每 **90 秒（1 分 30 秒）**
    自采 `AT^CHIPTEMP?` 最高有效结温，压入 32 槽位内存环形缓冲并原子写入 tmpfs
    文件 `/var/run/mt5700d/chiptemp-ring`（失败轮不推进 `updated`）。
  - 本插件守护进程 `modem::Refresher` 以同样 **90 秒**频率直接读该本地 tmpfs
    文本文件（无子进程、无 socket、无串口争抢），取最后一条有效样本行（剔除
    `65535`/越界值），校验样本时间戳未明显超前且年龄不超过
    `H5000M_FAN_MT5700M_TEMP_MAX_AGE`（默认 **210 秒**）后，原子写入本插件自己的
    `/var/run/h5000m-fancontrol/modem-temperature`（`temperature=`、`updated=` 保留
    样本原始时间戳、`source=mt5700d-ring`）；无有效/新鲜样本则删除该快照。
- **「无数据」明确展示**：模组（及所有 `missing` 状态）传感器在动态 SVG 温度条和
  温度监控表中显示「无数据 / No data」，SVG 角注显示 `mt5700d` 与 90 s 周期提示，
  完整原因放在悬浮 `<title>` 与诊断页；语言包新增 `'No data': '无数据'`。保留
  `status: "missing"`、`value_c: null` 与非空 `error` 字段契约。
- **LuCI 版本缓存戳与文件名防陈旧**：
  - 视图文件改为版本化路径 `view/h5000m/fancontrol-3.4.0.js`，`menu.d` 的
    `action.path` 同步改为 `h5000m/fancontrol-3.4.0`，每次升级 URL 路径本身变化，
    彻底绕过 uhttpd `Last-Modified: 1970` 与浏览器 `cache: true` 模块缓存；
  - 视图内把 `h5fan-3.4.0` 并入 `L.env.resource_version`（保留原值、幂等去重）；
  - 页头标题旁新增 `v3.4.0` 版本胶囊徽标；`test-packaging.sh` 新增强制守卫：
    `Makefile PKG_VERSION`、`src/Cargo.toml version`、`FAN_UI_VERSION` 与
    `menu.d` 版本化文件名四者必须一致；测试与 CI 均改为从 `menu.d` 动态定位视图。
- **清理后端配置项**：移除 `H5000M_FAN_MT5700_UBUS_OBJECT`、`H5000M_FAN_UBUS_BIN`、
  `H5000M_FAN_MT5700_UCI_CONFIG`、`H5000M_FAN_LEGACY_CACHE_DIR` 相关代码，新增
  `H5000M_FAN_MT5700_RING_CACHE`（默认 `/var/run/mt5700d/chiptemp-ring`），
  `H5000M_FAN_MT5700M_TEMP_MAX_AGE` 默认值由 60 调整为 210 秒。

## 3.3.0

- **模组温度接入最新版 `luci-app-mt5700` 并自缓存**：移除旧的
  `127.0.0.1:8765` TCP JSON-RPC 客户端，改为在独立 `h5fan-modem-temp` 工作线程中
  通过 `ubus call mt5700d at`（`cmd=AT^CHIPTEMP?`，鉴权读取
  `mt5700d.config.ubus_auth_key`，与 `websocket_auth_key` 严格区分）15 秒节流查询，
  不阻塞风扇控制循环；4 秒超时与重叠请求合并。
- 守护进程把最高有效结温原子写入**本插件自己的缓存文件**
  `/var/run/h5000m-fancontrol/modem-temperature`（`temperature=`、`updated=`、
  `source=ubus-mt5700d`），沿用 60 秒新鲜度上限；`mt5700d` 离线时模组温度自然过期，
  不影响其余传感器。新增 `H5000M_FAN_MT5700_UBUS_OBJECT`、`H5000M_FAN_UBUS_BIN`、
  `H5000M_FAN_MT5700_UCI_CONFIG`、`H5000M_FAN_MT5700_UBUS_KEY` 覆盖项。
- **全量动态 SVG 与 UI/排版重构**：页面图标、标签圆点、开关滑轨、头部 Logo、八叶涡轮
  风扇与进度环、实际/目标双仪表、5 路温度阈值条（含过期斜纹态）、控制曲线图（宽/窄双
  视图、碰撞避让节点胶囊、悬停/触摸十字准星读数）、新增 Live output PWM 条与内核
  trip 温度标尺全部使用 `createElementNS` 生成 SVG，无 emoji/伪元素图标。
- **桌面/平板/手机与深浅主题适配**：栅格在 ≤1360px、≤1120px、≤900px、≤680px 分档
  重排，手机端单列卡片、字段标签换行、标签栏横向滚动、表格隐藏次要列；配色基于 LuCI
  主题变量与半透明表面色，支持深浅色主题与 `prefers-reduced-motion`。
- **交互与显示缺陷修复**：
  - 区分并标注「实际输出」与「目标输出」两个仪表，补上漏翻译的 `Applied output`；
  - 修复「添加节点」每次固定插入 `25:0` 导致温度重复报错：改为最大温度间隔中点并插值；
  - 预设单选按钮只创建一次 DOM，轮询只更新勾选状态与样式（不再丢失焦点），并补上切换预设时漏掉的 `markDirty` 与中文标签翻译；
  - 曲线节点编辑器与原始文本框双向同步所选曲线，最少保留 2 个节点、上限 32 个，删除/添加按钮带 SVG 图标与禁用态；
  - 表格统一改为 `<thead>`/`<tbody>` 结构；开关未勾选显示「已禁用」并配 SVG 状态轨道；
  - 修复旧风扇胶囊文字重叠、曲线图图例/胶囊越界与窄屏缩放字号过小问题。
- **SDK 打包构建修复**：最新 OpenWrt SNAPSHOT SDK 自带仅含宿主 std 的
  `staging_dir/host/bin/cargo` 并导出 `CARGO` 环境变量；`src/Makefile` 忽略环境注入的
  `CARGO`/`RUSTC` 并优先解析 `rustup which cargo` 及同工具链 `rustc`（命令行 `make CARGO=...`
  显式覆盖仍生效），保证离线交叉编译拿到 `aarch64-unknown-linux-musl` std。
- **测试与 CI**：前端冒烟测试扩充至 712 项；后端模组测试重写为模拟 `ubus` 二进制与
  UCI `ubus_auth_key` 端到端用例；CI 的 `actions/setup-node` 工具链升级为 Node 24
  （action 保持 `checkout@v7`、`setup-node@v7`、`upload-artifact@v7` 等 Node 24 原生版本）；
  文档预览图更新为 3.3.0 真实渲染截图。

## CI 维护 (2026-11-12)

> 仅记录流水线配置变更，不对应新的插件版本号。

- `.github/workflows/ci.yml`、`release.yml` 共 8 处 `uses:` 升级：
  `actions/checkout@v4` → `v7`、`actions/setup-node@v4` → `v7`、
  `actions/upload-artifact@v4` → `v7`。
- GitHub 已于 2026-09-23 从托管 runner 移除 Node 20 运行时，仍声明 `node20` 的 action 会被强制跑在 Node 24 上并打印 `Node.js 20 is deprecated` 告警，属于未验证状态；本次按各 action 的 `action.yml` 逐一核对 `runs.using` 后统一升级。
- **仅改 CI 配置**：项目源码、`node-version` / `python-version` / `go-version` 等工具链版本、产物命名与 Release 流程均未改动。告警指的是 action 自身声明的运行时，不是项目构建所用的 Node 版本。
  前端冒烟测试与状态契约检查保持不变。
- 升级后全仓复扫 59 个工作流/Action 文件：`node20` / `node16` / `node12` 引用残留为 0，所有 YAML 均可解析。

## 3.2.0

- 5G 模组温度接入：守护进程通过 `luci-app-mt5700` 管理器的本地 RPC
  （`127.0.0.1`，默认端口 8765，`H5000M_FAN_MT5700M_RPC_PORT` 可覆盖、0 关闭）
  节流查询 `AT^CHIPTEMP?`，取 12 路结温中有效读数的最高值，原子写入
  `/var/run/mt5700m/temperature` 供传感器层消费；30 秒一查、60 秒新鲜度，
  串口仍由管理器独占，管理器缺席时模组传感器照常报告缺失。
- 风扇总览图重绘为八叶涡轮拟物 SVG：270° 进度环、末端锚点、随输出变速的转子、
  气流虚线环与底部状态胶囊全部由状态契约驱动；停止/失效/未知状态有独立视觉。
- 曲线图重绘为渐变面积卡片风格：内核安全下限与目标输出改为行内标注、控制温度
  使用垂直光束加顶部悬浮读数胶囊、节点徽标化、图例内嵌；`AT^CHIPTEMP` 数据接入
  后温度页 5G 模组温度条自动点亮。
- 总览页重排版：补齐此前缺失的 `.h5fan-span3` 栅格定义（风扇与状态卡片此前塌缩为
  单列），风扇/输出/状态按 3/6/3 排布；状态卡收纳控制温度与控制归因，卡片末行
  统计撑满剩余高度不留白，徽标不再折行。
- 保存流程改走 LuCI 原生机制：移除页面自带的保存/保存并应用/恢复按钮，修改先暂存
  UCI，由原生"未保存的更改"指示器负责提交、回滚保护与服务通知；控制器监听配置
  文件变化自动生效，即时生效仍可用"立即应用"按钮。
- 总览页移除转速反馈卡片（本机型无转速计），不展示占位信息。
- 前端冒烟测试同步更新（299 项），新增 6 个模组桥接单元测试（含模拟管理器
  端到端）。

## 3.0.0

- 控制逻辑从 shell 迁移到原生 Rust 控制器：`/usr/sbin/h5000m-fancontrol` 现在是
  零第三方依赖的静态 aarch64 musl 二进制，由 `src/Makefile` 在 OpenWrt 包构建中
  交叉编译并校验 ELF 架构；shell 只保留安装、启动与升级。
- 新增结构化状态接口 `status json`、`status live`、`events`、`validate`、`schema`、
  `--version`；字段契约由写入器自身导出，CI 双向比对前后端字段。遗留 `key=value`
  保留全部 2.x 键。
- 温度缺失一律表示为未知（JSON `null`、`key=value` 空串），不再折算成 `0 °C`，
  也不会作为控制输入。
- 控制器不再把完整 CPU thermal zone 切换到 `user_space`；启动时一次性恢复历史遗留
  的 `user_space` 策略，并持续报告内核降频、hot、critical 保护是否完整。
- 安全下限改由设备树 `pwm-fan` 冷却档位与 cooling-maps 计算，读取失败时退回
  2.x 的温度阈值；界面并列展示设定值与接口实测回读。
- LuCI 界面重做为六个 TAB（总览/风扇控制/曲线/温度监控/系统设置/诊断），TAB 选择
  持久化并在重载后恢复；原生 SVG 风扇图、曲线图、温度仪表；深色/浅色主题与
  `prefers-reduced-motion`；简体中文文案与 gettext 目录。
- 无转速反馈时不再显示 RPM 等推算值；动画只表示运行区间，不冒充实测转速。
- procd 前台运行、SIGHUP 重载（保存配置不再重启服务）、目录锁互斥；守护进程存活时
  `apply` 只写唤醒标记并排队，不与之争用 PWM 节点。
- 采样频率与界面刷新解耦，默认状态读取快照而不重采样；厂商 `iwpriv` 回退保持有界超时。
- 测试体系替换：删除三个 shell 测试，改为 109 个单元测试 + 39 个模拟 sysfs 端到端
  回归测试、状态契约测试、UCI 迁移测试、打包守卫、内核热保护红线守卫与 220 项浏览器
  忠实前端冒烟测试。
- CI 用 Rust fmt/clippy/测试/交叉编译、前端渲染、契约与内核安全红线检查替换原有
  shell-only 检查；发布工作流提供 Rust 工具链并校验标签、`PKG_VERSION`、crate 版本一致。
- `uci-defaults` 迁移到 `schema_version 3`，幂等且非法值回收为出厂默认。
- UCI 配置声明为 conffile；安装前旧配置自动迁移，配置未变化时不重写、不重启服务。

## 2.1.1

- 支持 MTK 厂商 Wi-Fi 驱动的温度回退读取（#2）：优先使用原有 thermal/hwmon，只有对应
  读数缺失、接口存在且可用时才通过 `iwpriv ra0/rai0 stat` 读取 `CurrentTemperature`。
- 每个回退查询最多 1 秒，只接受 0–125 °C 的整数；命令失败、超时或格式错误保留
  「无读数」，不当成 0 °C。不安装或调用任何无线配置命令。
- `iwpriv` 与 `timeout` 为可选能力，缺失时跳过回退；`max` 模式仍取所有有效传感器最高温度，
  内核温控保护与安全下限不变。
- 增加厂商温度、异常值/超时、原生传感器优先与温控保护的回归测试。
- APK 发布前显式签名并严格验签，提供 SDK 校验值、源码提交和包 SHA256；仅发布公钥。

## 2.1.0

- 风扇控制器不再把完整 CPU thermal zone 切换到 `user_space`。
- 自动恢复旧版本遗留的 thermal policy，并保留 CPU 降频和高温保护。
- 状态读取与控制写入使用独立 RPC 权限。
- 将 UCI 配置声明为升级保留文件。

## 2.0.2

- 读取 MT5700M 管理器提供的带时间戳温度缓存。
- 忽略超过 60 秒的陈旧模组温度，并兼容旧 QModem 缓存。

## 2.0.1

- 统一 GitHub Release 与 OpenWrt 软件包版本规则。
- 汇总 2.0.0 后的构建兼容性与交付修订。

## 2.0.0

- 重新设计面向最终用户的 LuCI 散热管理界面
- 增加 CPU、以太网 PHY、Wi-Fi 和 5G 模块温度汇总
- 增加静音、均衡、性能及自定义风扇曲线
- 增加温度滞回、降速延迟和启动助推
- 增加传感器故障保护及高温用户空间安全下限
- 增加可选 H5000M 设备树补丁，避免内核与用户空间争用 PWM

# dsh-scrub-kit

[中文](#中文) | [English](#english)

## 中文

给 DeepSeek Harness 客户端加一个**彻底清理会话**的入口：不只是删掉侧边栏那一行，而是把这个会话在本机留下的**所有**痕迹一起收走。

DeepSeek Harness 0.4.0-rc.2 已在 `workspaceRegistry.deleteSession` 中提供官方的会话删除与子代理/侧边对话级联能力；本插件在 0.4 上直接调用该接口，并继续负责定时任务联动、独占附件与第三方残留清理。对仍在使用 0.3.x 的旧版运行时，插件保留原来的本地删除路径。

> **关于本仓库**：`dsh-session-scrub` 的重写实现（上游 MIT，作者 zhang-yuantong），面向 DeepSeek Harness 0.3.0 修复了兼容性并扩展为磁盘清理。原名 `dsh-session-scrub-reforged`，曾使用 `dsh-scrub-reforged`，现定名为 `dsh-scrub-kit`，版本从 **1.0.0** 开始；**1.1.0** 起适配 0.4 的官方删除接口，**1.1.1** 起修复清理工具重复的扫描/重新扫描入口，**1.2.0** 起支持按类别扫描并统一中英文界面提示；**当前版本 1.0.3** 重整设置页，把更新下载缓存也改为先扫描、后勾选、再确认清理，并精简附件条目说明。功能已覆盖未引用附件、第三方插件残留和客户端更新残留，不再只清理会话。旧配置中的旧包（`dsh-scrub-reforged` / `dsh-session-scrub-reforged`）需先移除，再安装新包名。

### 和其他会话删除插件有什么不同

| 能力 | dsh-scrub-kit | dsh-session-purge | dsh-session-cleaner |
|---|---|---|---|
| 删除会话日志 | ✅ | ✅（移入回收站） | ✅ |
| 工作区登记摘除 | ✅ | ✅ | ✅ |
| 子代理与侧边对话级联删除（0.4 走官方接口） | ✅ | — | — |
| 定时任务联动删除 | ✅ | — | — |
| 投影缓存清理 | ✅ | 部分 | — |
| 临时溢出文件（spill）清理 | ✅ | — | — |
| **附件引用感知回收**（只删无人引用的 blob） | ✅ | — | — |
| 图片变体缓存清理 | ✅ | — | — |
| 浏览器本地（草稿/右栏/排序）清理 | ✅ | — | — |
| 孤儿会话自愈 | ✅ | — | — |
| 可撤销（回收站） | ❌ | ✅ | ❌ |

一句话：**它们管“删掉那一条”，本插件管“删干净”。**

### 安装

本版包名为 `dsh-scrub-kit`，安装时请用 `file:` 直接指向本目录。

**桌面版（DeepSeek Harness 应用）**：桌面版只能用自带 CLI 管理 `desktop` profile，普通 `dsh` 命令管不了它。

```sh
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add file:C:\path\to\dsh-scrub-kit
```

装在别处就把前半段换成 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`。

**Web / TUI 版**：把前缀换成普通 `dsh`，profile 换成你的目标 profile：

```sh
dsh plugin --profile <你的 profile> add file:/path/to/dsh-scrub-kit
```

**旧 bundle 必须先移除**：此前使用过 `dsh-scrub-reforged` 或 `dsh-session-scrub-reforged` 时，先移除旧 bundle，再安装新包名：

```sh
"<安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-scrub-reforged
"<安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-session-scrub-reforged
```

安装完成后，可在插件列表中确认包名为 `dsh-scrub-kit`。

装完**重启 DeepSeek Harness 客户端**（Host 半边只在启动时装载），然后刷新页面。

### 使用

**设置页**：设置 → **清理工具**（英文界面显示 **Scrub Kit**）：

- **安全期（最上方卡片）**：安全期独立显示在最上方，对下方两个清理工具统一生效。
  - **安全期**：`关 / 0.5h / 1h / 3h / 5h`（默认 1h）。它对本插件的清理范围统一生效：安全期内的附件、投影缓存、spill 文件、对话留档、第三方缓存/日志和更新残留都不会被自动清理，也**不会作为可勾选的残留显示**；扫描结果里只保留一条「另有 N 项受保护」的摘要，受保护文件不会被渲染成复选框。删除前还会按条目的当前状态复检。安全期按文件最近一次活动时间判断；选「关」只取消这段安全窗口。**无主的投影缓存和 spill 目录还有独立的 24 小时最短保留期**（`orphanMinimumAgeHours`）：即使安全期设为「关」或只有 1～5 小时，未达到这个年龄也不会进入可清理列表，避免误删刚被删会话但仍可能用于恢复/重建的派生文件。
  - **两种清理工具**：安全期下方是一张同样式的功能卡片，顶部可在「扫描并清理」和「更新下载缓存」之间切换，下方只显示当前选择的工具界面。
  - **扫描类别**：扫描前可按类型勾选本次要检查的范围：未引用附件、会话缓存、临时工作文件、图片请求缓存、会话归档、上下文缓存、旧上下文日志、图像识别缓存、文档临时文件、请求日志、无主临时目录。默认全选；Host 只扫描所选类别，未勾选的目录和规则不会运行。全部取消时「扫描」按钮会禁用；扫描结果只列出所选类别中当前可处理的项目。
  - **扫描**：初始列表为空；点「扫描」只读地列出**当前可处理**的候选——无人引用的旧附件、已超过安全期和最短保留期的无主投影缓存与临时工作目录、过期的图片变体缓存、**其它插件留下的残留**（见下），以及 billion-context 的会话留档（通过其官方 CLI 列出）。安全期或最短保留期内的项目只汇总为受保护数量和大小，不混入可清理列表。扫描本身**不删除任何东西**。按钮在扫描期间显示「扫描中…」，清理期间显示「清理中…」并禁用；扫描后没有可处理项（结果为空、全部受保护或已清理完）时只显示一个「重新扫描」主按钮，有可处理项时主按钮才是「清理所选（n）」，旁边保留单独的「重新扫描」。扫描和清理期间显示**真实进度条**（进度来自 Host 对阶段、条目和字节数的实时计数，不是纯 CSS 动画；界面会用缓动把显示值平滑逼近真实值，不会跑到真实进度前面）。进度条使用主题变量着色：默认跟随主题的 `--dsw-alias-brand-primary`，也支持主题插件通过 `--dsr-progress-color` 和 `--dsr-progress-track-bg` 单独指定颜色，轨道为圆角矩形。
  - 扫描后可按类型查看列表并逐项勾选。每个条目都会写明所属对话；无法确认归属时显示「未归属对话」。被未删除对话占用的附件、缓存和临时文件用橙色「对话占用 · 未默认勾选」标出，默认不勾选；已确认无归属的旧缓存和已超过保留期的无主文件会默认勾选。工具栏按钮是「**全选**」和「**取消全选**」：全选会勾上列表里的全部项目，包括标为「对话占用」的文件；若全选或手动勾选了任意一项被占用文件，第一次确认后还会出现单独的风险警告，必须再次确认宿主才会删除。「取消全选」清空所有勾选。未点「清理所选」并确认前不会删除任何项目。billion-context 会话留档通过其官方 CLI `bili sessions rm <id> --no-vacuum --json` 删除（不直接改写 `index.db`），删除后无法恢复，确认框会单独提示；未勾选的项保持不动。全部界面组件（卡片、按钮、分段控件、复选框、列表、菜单项、弹窗和进度条）都不写死颜色，统一引用客户端主题变量（如 `--dsw-alias-bg-layer-*`、`--dsw-alias-border-l*`、`--dsw-alias-brand-primary`、`--dsw-alias-state-error-primary`），并保留 `--dsr-*` 自定义属性（如 `--dsr-backdrop`、`--dsr-card-bg`、`--dsr-checkbox-checked-bg`）供主题插件进一步覆盖。卡片的出现、按钮、复选框、列表行和确认弹窗都带有缩短延迟的弹簧/淡入过渡，并遵循系统的「减少动态效果」偏好；设置页导航图标按 `icon.svg` 原始比例等比缩放（垃圾桶右下角带叉），与其他图标使用同一尺寸规范。
  - 设置页的提醒、错误和清理结果会随中英文界面显示正式文案；底层的英文诊断、未知提醒码和旧版宿主的原始提示会回退为通用的中文/英文说明，不会直接显示在界面上。界面可见文案不出现内部的非官方缩写，统一写作「客户端 / client」。排查问题时请查看运行日志。

**扫描默认勾选与双重确认**：扫描完成后只默认勾选明确可安全清理的垃圾（例如无对话占用的旧附件、已超过安全期且超过 24 小时最短保留期的无主旧投影/spill、过期的派生缓存和第三方残留）。未删除对话（正在进行、之前进行过、已归档但未删除）引用的附件、属于这些对话的投影缓存和 spill 文件，以及 billion-context 的会话压缩留档，都会用橙色「对话占用 · 未默认勾选」标出，默认不勾选但仍列在可处理列表里供你审查：其中会话压缩留档可能是后续继续问答和检索需要的记忆，删掉后可能必须重新压缩并再次产生模型费用。归属无法核实的候选按占用处理，同样不默认勾选。若你手动勾选任意一项被占用的文件，第一次确认只会进入第二步风险警告，逐项说明可能造成的后果（丢失会话记忆、需要重新压缩付费、运行中的任务失败、需要重建索引等）；只有再次确认后才会删除。宿主端也会重新扫描并校验，不携带二次确认的请求不会删除任何被占用的文件。安全期/最短保留期内的候选不会进入可勾选列表。

**更新下载缓存**（位于下方功能卡片的「更新下载缓存」视图）：

- 清理客户端更新后遗留的下载缓存：旧安装包、`.blockmap`、`latest*.yml` 等更新元数据。依据官方桌面端文档与 electron-updater 的缓存约定，清理目录为：
  - Windows：`%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater`
  - macOS：`~/Library/Caches/@deepseek-aidsh-desktop-updater`
  - Linux：`$XDG_CACHE_HOME/@deepseek-aidsh-desktop-updater`（未设置时为 `~/.cache/@deepseek-aidsh-desktop-updater`）
- 打开该视图不会自动扫描或删除，先点「扫描」只读列出待清理的每个缓存文件，标明所属对话、相对路径、大小和是否可清理，并汇总可清理与受保护的文件数、大小。安全期内的文件只计入受保护摘要，不会显示成可勾选项。
- 扫描结果默认只勾选未被对话占用、且不在安全期内的文件；你可以取消选择、选择「清理更新下载缓存」，并在确认后只删除已勾选的文件，同时看到真实文件级进度条和释放空间。安全期内的文件不会被默认勾选，宿主也会拒绝清理。清理不会触碰会话、设置、附件或安装目录；若刚下载的更新尚未安装，清理后需要重新下载。清理成功后会重新扫描并给出最新结果。

**第三方残留**：它们会作为「第三方」类型的候选出现在扫描列表中，按年龄或会话关联筛选——

这些第三方插件都是**可选的**：没有安装相应插件或找不到它的命令时，扫描和清理不会报错或中断，只是不会列出该插件的候选。billion-context CLI 在扫描时失败/超时不会列出归档候选；如果已选中的归档在清理时删除失败，该条目会以失败状态保留在列表中，可以重试，不会被当作已删除。

- `billion-context`：缓存目录（`~/.cache/billion-context`）里超过 7 天没动的文件、`~/.local/state/billion-context` 里的轮转日志 `bili.log.*`（活动中的 `bili.log` 不动）、临时目录里的 `bili-proxy-<port>.log`，以及**被删会话**的 `<id>.*` 伴生文件。扫描列表中的 **billion-context 会话留档** 只通过其官方 CLI（`bili sessions ls/rm --json`）操作；插件不直接改写 `index.db`（在线压缩仍交给 `bili storage gc` 自己的工具）。
- `@liustack/modlens`：磁盘上只有 `~/.modlens/auto-cache.json`（环境探测缓存，过期可重建）；证据缓存本身在内存里，不落盘。
- `dsh-wen`：`%TEMP%` 下的 `dsh-office-pdfgate*` 渲染目录与 `dsh-office-ocr/rapid-*` 识别临时文件，按 24 小时老化。
- **无主临时目录**：`%TEMP%` 下带插件前缀（`dsh-office-`、`dsh-wen-`、`modlens-`、`bili-`、`dsh-scrub-kit-`）且 7 天无人引用的目录。

每条规则只做两件事之一：按**会话关联**（正在被删的那个会话）或按**年龄**（缓存/日志可重建，且足够旧）。删除路径都限制在已知根目录内，不跟随符号链接。

**单个会话**：会话行右键（或行尾 `⋯` 菜单）→ **彻底清理此会话** → 确认。会话日志最近仍有活动（在安全期内）时会拒绝删除。0.4 的官方接口会连同所有子代理和侧边对话一起删除，因此插件在调用前检查整个家族：只要其中任一后代正在运行、仍被当前进程加载、登记在工作区、属于当前打开的会话或处于安全期内，**整次删除会被拒绝，什么也不删**。父会话仍存在的子代理不能单独删除，请改删父会话。0.3.x 的旧路径仍按原逻辑跳过受保护的后代并给出提醒。

删除分两段，弹窗里都能看到：

1. **立即段**：在 0.4 上调官方 `deleteSession`，由运行时删除会话日志、子代理/侧边对话、投影缓存，并清理工作区登记、归档和置顶记录、发送移除通知；插件随后删除引用这些会话的定时任务，并处理侧边的 spill 等残留。0.3.x 上则由插件手工完成对应的本地清理。成功后会话立刻从侧边栏消失。
2. **后台段**：扫描所有存活会话的附件引用，回收“谁都不引用”的附件对象，并清空图片变体缓存（纯派生缓存：客户端下次显示时会重新生成，所以每次清理都会清空它）。弹窗会实时显示进度（“已回收 N 个…”→“回收 X 个，保留 Y 个”）。

### 会被保护、不会被删的东西

- **正在运行的会话**：拒绝删除（提示“该会话正在运行”）；
- **当前正在看的会话**：拒绝删除；
- **仍有其它会话引用的附件**：保留（删除只会破坏别的会话里的图）；
- **仍受保护的子代理 / 侧边对话**（正在运行、仍被当前进程加载、登记在工作区、属于当前打开的会话或处于安全期内）：0.4 上拒绝整次删除；0.3.x 旧路径会跳过并提示。父会话仍存在的子代理不能单独删除；
- **安全期内的任何候选**：新的附件、投影缓存、spill、对话留档、第三方缓存/日志、更新残留都会被保留或跳过（设置页可选 关/0.5h/1h/3h/5h，默认 1 小时），并且不出现在可清理列表；最近仍有活动的会话拒绝整会话清理；
- **未超过最短保留期的无主投影/spill**：默认 `orphanMinimumAgeHours: 24`，在此期间同样被锁定/隐藏且宿主拒绝删除；尚未满 24 小时的旧孤儿即使安全期只有 5 小时或已关闭也不会被自动勾选；
- **第三方插件正在用的数据**：7 天内的缓存/日志、24 小时内的渲染临时目录一律不出现在候选里；`billion-context` 的 `index.db` 不直接修改；
- **会话记录**：客户端自身的会话记录不在设置页候选里，删会话必须在会话行上显式操作；billion-context 的会话留档标为「对话占用」且默认不勾选，只有手动勾选并经过二次风险确认、由官方 CLI 删除才会移除（不可恢复）；
- **未删除对话的文件**：正在进行的、之前进行过的、已归档但仍未删除的对话所引用的附件、投影缓存、spill 文件均标记为有用，不默认勾选、不随普通垃圾清理；无法确认归属时按保守方式处理；
- **fork 出去的新会话**：它们是独立会话，不受影响。

### 配置（可选）

装好后可在 profile 的 `cordis.patch.yml` 里覆盖，全部有默认值：

```yaml
- id: dsh-scrub-kit
  config:
    attachmentSweep: true        # 是否回收无人引用的附件
    orphanSweep: true            # 删完是否顺带清理孤儿会话
    orphanMinimumAgeHours: 24    # 无主会话/投影/spill 的最短保留时长（小时）；与安全期取较长者
    draftGraceMinutes: 60        # 安全期的兜底值（设置页的选项优先）
    sweepBudgetSeconds: 90       # 后台回收的时间上限
    diagnostics: false           # 是否挂载只读诊断路由（开发用）
    thirdPartySweep: true        # 是否顺带清理其它插件的残留
    thirdPartyAgeDays: 7         # 缓存/日志/会话伴生文件的年龄门槛（天）
    thirdPartyTempHours: 24      # 渲染临时目录与代理日志的年龄门槛（小时）
    orphanTempDays: 7            # 无主临时目录的年龄门槛（天）
    orphanTempSweep: true        # 是否真的删除无主临时目录（关掉就只报告候选）
```

设置页的安全期是浏览器本地偏好（`localStorage` 的 `dsh.scrub-kit.safeHours`；旧键 `dsh.scrub-reforged.safeHours` 和 `dsh.session-scrub-reforged.safeHours` 仍会作为回退读取），随每次请求发送：
`关`=0、`0.5h`=30、`1h`=60、`3h`=180、`5h`=300 分钟。请求里没有可用值时才回落到 `draftGraceMinutes`。

### 边界与风险

- **删除不可撤销**。本插件不提供回收站；需要可撤销请用 `dsh-session-purge`。
- **只会删本机数据**：已经上传到服务端的会话日志副本无法删除。
- **不会动别处的引用**：其它会话日志里提到它的文字、飞书/IM 侧的绑定都保留（删完后 IM 侧会提示“找不到会话”）。
- **0.4 使用官方接口**：会话删除委托给 `workspaceRegistry.deleteSession`，不再依赖手工拼接工作区/归档/置顶状态。若官方删除在删除部分后代后失败，插件用 `sessionPersistence.stat` 核对实际消失的会话并如实报告部分成功，不会回退为手工删除。0.3.x 旧路径仍使用 `detachSession` 等兼容方法；缺失时会提示“该行可能残留”而不是静默失败。

### 兼容性

- **本仓库版本**：`1.0.3`，基线是 `dsh-session-scrub` 的 MIT 源码（npm 上上游最新为 1.0.0）。
- **已验证**：DeepSeek Harness `0.4.0-rc.2` 的运行时接口 · Windows 11 · Node 26；0.3.x 旧路径沿用 1.0.2 的实现。没有在 macOS/Linux 上实机验证。
- **`engines.dsh` 为 `>=0.2.2-rc.1 <0.5.0`**：0.4 适配首次落地在 `0.4.0-rc.2`；更早的 0.4 预发布版会自动回退到旧的手工删除路径。`package.json` 里同时记录了兼容版本（`0.2.2-rc.1`、`0.2.2-rc.2`、`0.3.0-rc.1`、`0.4.0-rc.2`）。
- **0.3.0 客户端移除了 `contextMenus`**：缺失的客户端服务在 cordis 下不会报错，只会让整个浏览器半边永远等待、菜单与弹窗静默消失。本仓库只注入 `slots`/`locale`，会话行改用 `sidebar.workspaces.session.menu.item` 插槽。0.2.x 没有该插槽，因此更早版本上会话行入口不出现，设置页栏目仍可用。
- **版本号单一来源**：`status` 与诊断路由报告的版本直接读 `package.json`，不会与发布版本漂移。
- 0.4 路径依赖公开服务（`connection.fetch`、`webServer`、`sessionPersistence`、`sessionQuery`、`workspaceRegistry.deleteSession`、`schedule`、`agents`）；只有 0.3.x 回退路径还会用到 `detachSession` 等旧接口。
- 客户端升级后如果会话层接口变动，插件可能失效——失效时表现为菜单点不动或提示“无法确定客户端主目录”，不会误删。

### 源码结构

包含插件源码与附带文件（不含测试与打包产物）：

- `lib/index.js`：Host 半边（路由、磁盘清理、附件扫尾）；
- `lib/logic.js`：纯函数（配置归一化、安全期换算、附件引用解析）；
- `lib/update-cleanup.js`：桌面客户端更新下载缓存的定位、只读扫描与清理；
- `lib/bili-cli.js`：billion-context 会话留档的官方 CLI 桥接（只读列出与按 id 删除）；
- `lib/thirdparty.js`：第三方残留规则（纯 Node，按根目录可独立测试）；
- `lib/client.js`：浏览器半边（设置栏目、确认弹窗、会话行菜单）；
- `cordis.patch.yml`：bundle 声明与默认配置；
- `icon.svg`、`README.md`、`CHANGELOG.md`、`LICENSE`：附带文件。

修改源码后，可先对每个 `.js` 运行 `node --check` 检查语法，再按「安装」装载到 profile。

### 许可与致谢

本项目以 MIT 发布。代码基线为 zhang-yuantong 的
[`dsh-session-scrub`](https://github.com/zhangyuantong/dsh-session-scrub)（MIT），其原始版权声明
与完整 MIT 许可文本保留在 `LICENSE` 中；本仓库重写的部分同样以 MIT 发布，相关版权声明同样记录在 `LICENSE` 中。

## English

Adds **deep scrubbing** of one conversation in the DeepSeek Harness client: not just removing the sidebar row, but
reclaiming everything the session left on this machine — its log, subagent and
side-conversation children, scheduled tasks that reference it, workspace accounting,
projection cache, spill files, and every attachment no other session still cites.

DeepSeek Harness 0.4.0-rc.2 provides the official deletion and subagent/side-conversation cascade
through `workspaceRegistry.deleteSession`. On 0.4 this plugin calls that API and keeps
ownership of scheduled-task cleanup, attachment reclaim and third-party residue. The
legacy local deletion path remains for 0.3.x runtimes.

> **About this repository**: a rewrite of `dsh-session-scrub` (upstream MIT, by
> zhang-yuantong), fixed for DeepSeek Harness 0.3.0 and extended into a disk-cleanup plugin.
> Originally named `dsh-session-scrub-reforged`, then `dsh-scrub-reforged`, it is now
> `dsh-scrub-kit` with the version starting at **1.0.0** because its scope covers
> unreferenced attachments, third-party plugin residue and client update leftovers,
> not just session cleanup. Version **1.1.0** adapts to 0.4's official deletion APIs; **1.1.1** fixes the duplicate Scan / Scan again entries in the cleanup tool; **1.2.0** adds category-selective scanning and completes the localized UI copy; **the current 1.0.3 release** reorganizes the settings page, gives update-download cleanup the same scan-first flow, and trims the attachment-row description.
> Remove any old bundle from your profile before
> installing the new package name.

### How it differs

- **vs. `dsh-session-purge`** (recycle bin): purge is undoable but moves only the
  session directory; this plugin additionally cascades subagents, removes schedules,
  clears projection cache/spill, and reclaims unreferenced attachments.
- **vs. `dsh-session-cleaner`**: cleaner deletes the row; this plugin also cleans the
  derived state around it.

### Safety

Refuses running sessions, the session currently open in the conversation view, and
subagent roots whose parent still exists. On 0.4 the official API deletes the whole
subagent/side-conversation family, so if any descendant is running, live, registered in
a workspace, open, or inside the safety period the entire deletion is refused before
anything is removed. The 0.3.x fallback skips protected descendants instead. Attachments
still cited by any surviving session are kept, attachment objects younger than the safety
period are kept, and ordinary forks are never touched.

### Install

**Desktop app**: only the CLI bundled with the app can manage the reserved `desktop` profile.

This build is published under the package name `dsh-scrub-kit`. Point `file:` directly at this directory.

```sh
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add file:C:\path\to\dsh-scrub-kit
```

For a custom install location, replace the leading path with `<install dir>\resources\runtime\cli\bin\dsh.cmd`.

Remove any old `dsh-scrub-reforged` or `dsh-session-scrub-reforged` bundle first, then install the new package name:

```sh
"<install dir>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-scrub-reforged
"<install dir>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-session-scrub-reforged
```

**Web / TUI**:

```sh
dsh plugin --profile <profile> add file:/path/to/dsh-scrub-kit
```

After installation, confirm the plugin list shows the package name `dsh-scrub-kit`.

Restart the DeepSeek Harness client afterwards, then refresh the page. Right-click a session →
**Scrub this session**.

### Usage

- **Settings → Scrub Kit layout**: the safety period (`Off`, `0.5h`, `1h`, `3h`, `5h`) stays in the top card and applies to both tools. A second card of the same form below has a mode selector for **Scan and clean** and **Update download cache**; only the selected tool is shown.
- **Choose scan categories first**: tick which kinds of data to inspect — unreferenced attachments, conversation cache, temporary working files, image request cache, conversation archives, context cache, old context logs, image-recognition cache, temporary document files, request logs and orphan temporary directories. All are selected by default. The Host scans only the selected categories, and an empty selection disables scanning. Results and cleanup contain only actionable items from the selected categories.
- **Localized notices and errors**: warnings, errors and cleanup results follow the Chinese or English interface. Unknown notice codes, raw diagnostics from older Hosts and low-level English exceptions fall back to formal generic copy instead of being shown directly; no internal non-official abbreviations appear in visible copy, which uses “client” and complete user-facing wording. Check the run log for technical details.
- **Scan and clean**: press **Scan** in the selected cleanup tool. The list starts empty; the scan is read-only and
  lists unreferenced attachments, orphaned projection-cache documents, spill
  directories, the request-image cache, third-party residue and
  billion-context session archives. When nothing actionable remains (an empty
  scan, an all-protected result, or a finished cleanup), the card shows a single
  **Scan again** button. When actionable rows exist, the primary button becomes
  **Clean selected (n)** and a separate **Scan again** button is also available.
  Select items manually (or use **Select all / Select none**) and confirm in the
  dialog before anything is removed. Each result states which conversation it belongs to, or **Unattributed conversation** when ownership cannot be established. Items occupied by a conversation carry the orange **Occupied by a conversation · Not selected by default** badge and start unticked; only confirmed unowned old residue, outside the safety and minimum-retention windows, starts selected. **Select all** can still tick every row, including occupied items, and any occupied selection requires the second risk confirmation. billion-context archives are removed
  through its official CLI (`bili sessions rm <id> --no-vacuum --json`), not by
  rewriting `index.db`; removing them is irreversible.
  Third-party plugins are optional: when one is not installed or its command is
  missing, scan and cleanup do not error or abort, and that plugin simply has no
  candidates listed. If billion-context's CLI fails or times out during a scan,
  its archives are not listed; if a selected archive fails to delete during
  cleanup, the entry stays in the list with a failed state so it can be retried
  and is never treated as removed.
- **Session row → Scrub this session**: removes that one session. On 0.4 the
  official `workspaceRegistry.deleteSession` removes its log, subagent/side-conversation
  descendants, projection cache, workspace registration, archive/pin entries and emits
  the removal notice; the plugin then deletes tasks referencing removed sessions and
  handles spill and other leftovers. If the official call fails after removing some
  descendants, `sessionPersistence.stat` determines what actually vanished and the
  result reports partial success; it never falls back to manual deletion.
- **Update download cache**: select this view in the lower tools card. It never scans automatically. Press **Scan** to list pending update-cache files without deleting anything; each row shows its conversation ownership, relative path, size and cleanability, while files inside the safety period are counted only in the protected summary and are not selectable. Files not occupied by a conversation and outside the safety period follow the Host's default selection; review the ticks, press **Clean update download cache**, and confirm before anything is removed. It reports file-level progress and rescans when cleanup completes. Installers, verification files (such as blockmaps) and update metadata are only used to install updates; conversations, settings, attachments and installed programs are untouched, though an update not yet installed may need to be downloaded again.
- **Third-party residue** (listed as third-party candidates in the scan):
  files other plugins leave behind — `billion-context` cache files older than 7 days, its rotated
  `bili.log.*` archives (never the live log), `bili-proxy-<port>.log` in temp,
  the `<id>.*` sidecars of the sessions being deleted, `modlens`'s on-disk
  `auto-cache.json`, `dsh-wen`'s `dsh-office-pdfgate*`/`dsh-office-ocr` temp
  directories (24h), and ownerless `%TEMP%` directories with a plugin prefix
  (7 days). Its SQLite `index.db` is only measured, never rewritten.

**Safe defaults and double confirmation.** After a scan, only clearly
disposable garbage is selected by default: unowned old attachments,
ownerless old projections/spill files, expired derived caches, and old
third-party residue outside the safety and minimum-retention windows. Files that may still belong to a conversation carry the orange occupied badge and are not preselected. This includes attachments referenced by any
conversation that has not been deleted (running, previously used, or archived
but still retained in the workspace), projections and spill files owned by
those conversations, and every billion-context compressed session archive:
removing an archive can discard reusable conversation memory, force a new
compression, and incur model charges again. Items with unknown ownership are treated as occupied and also start unticked; files inside the safety or minimum-retention window are not offered as selectable rows. If you manually tick any occupied
item, the first confirmation only opens a second risk warning that lists the
possible consequences. Nothing is deleted until you confirm again; the host
rescans and rejects valuable deletions that lack the second acknowledgement.
Items inside the safety period, or whose ownership cannot be verified, are
handled conservatively and never preselected. The safety period applies to
all plugin cleanup paths; per-session deletion refuses a session whose log was
active within the window and keeps recent orphan/subagent logs and spill
files. Update-residue cleanup also removes only files outside that window.

### Config

`attachmentSweep`, `orphanSweep`, `orphanMinimumAgeHours`, `draftGraceMinutes`,
`sweepBudgetSeconds`, `diagnostics`, `thirdPartySweep`, `thirdPartyAgeDays` (7),
`thirdPartyTempHours` (24), `orphanTempDays` (7), `orphanTempSweep` — see the
Chinese section for a YAML example. `draftGraceMinutes` is only the fallback for
a request that carries no usable safety period; the settings page's choice wins.

### Compatibility

This release is `1.0.3`, built from the `dsh-session-scrub` sources (MIT; upstream latest 1.0.0).
Verified against DeepSeek Harness `0.4.0-rc.2` runtime interfaces on Windows 11,
Node 26; the 0.3.x fallback keeps the 1.0.2 implementation. `engines.dsh` spans
`>=0.2.2-rc.1 <0.5.0`. The feature is detected at runtime: `0.4.0-rc.2` uses the
official `workspaceRegistry.deleteSession`, while earlier 0.4 pre-releases and 0.3.x
use the legacy path. The 0.3.0 client replaced the imperative `contextMenus`
service with the `sidebar.workspaces.session.menu.item` slot, so this release injects
`slots`/`locale` only and hooks that slot. The reported version is read from
`package.json` instead of a literal. Not verified on macOS/Linux.

## License

MIT — see `LICENSE`. The upstream copyright notice for
[`dsh-session-scrub`](https://github.com/zhangyuantong/dsh-session-scrub) (MIT, by
zhang-yuantong) is retained there; the rewritten portions carry the
`dsh-scrub-kit` notice. All historical copyright notices for renamed builds are
retained in `LICENSE` as well.

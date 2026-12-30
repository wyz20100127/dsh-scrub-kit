# Changelog

## 1.0.3 — 2026-12-30

重整设置页布局，更新下载缓存也改为先扫描、后勾选、再确认清理，并让扫描结果标明所属对话。

### 中文

- 最上方保留安全期卡片；下方新增同样形式的功能卡片，内含「扫描并清理」和「更新下载缓存」两个互斥视图，只在选择某个功能后显示对应界面。
- 更新下载缓存采用与会话残留相同的扫描机制和操作形式：先手动扫描，再按文件勾选、确认并清理；扫描期间不自动检查，也不自动删除。安全期内的更新缓存只作保护摘要，不作为可勾选项。
- 扫描结果中的缓存、临时目录、第三方残留和更新下载缓存都会标明所属对话；无法确认归属时明确写为「未归属对话」。橙色提示统一改为「对话占用」。
- 默认只勾选未被对话占用、且不在安全期或最短保留期内的可清理项；被对话占用的文件默认不勾选，未知归属的文件按占用处理。全选仍可手动勾选这些项目，但必须完成第二次风险确认。更新缓存也遵循服务端返回的默认勾选状态，永不默认勾选安全期内的文件。
- 设置页中英文可见文案移除内部的非官方缩写，统一使用「客户端 / client」等完整称呼。
- 移除已经不再调用的旧版自动检查更新残留卡片和文案，并将源码目录精简为运行与说明文件，不附测试文件和安装包。
- 删除附件条目原有的说明文案，仅保留“对话占用”标记。版本号统一为 1.0.3。

### English

Reorganized the settings page, turned update-download cleanup into the same scan → select → confirm flow as conversation-residue cleanup, and attributed every scan result to its conversations.

- The safety period stays in the top card. A second card of the same form now contains two mutually exclusive tools, conversation cleanup and update-download cleanup; only the selected tool is shown.
- Update-download cleanup scans manually before listing files, then lets the user select, confirm and clean them. Opening the page never scans or deletes automatically. Files inside the safety period appear only in the protected summary and are not selectable.
- Cache files, temporary directories, third-party residue and update-download files now show the conversations they belong to; unknown ownership is shown as an unattributed conversation. The orange advisory badge now reads “Occupied by a conversation”.
- Only cleanable items outside the safety/minimum-retention windows and not occupied by a conversation are selected by default. Occupied items are never preselected; unknown ownership is treated as occupied. “Select all” can still select occupied items manually, but cleanup requires the second risk confirmation. Update-download files follow the Host's default-selection flag and never preselect files inside the safety period.
- Removed internal non-official abbreviations from the visible Chinese and English settings copy in favor of “client” and other complete user-facing wording.
- Removed the unused legacy automatic update-check card and its copy, and trimmed the source folder to runtime and documentation files without tests or package artifacts.
- Removed the legacy attachment-row explanation; the occupied-conversation badge and protection behaviour remain. Version aligned to 1.0.3.

## 1.2.0 — 2026-12-30

清理工具改为按需扫描，并统一设置页文案与错误提示。

- 扫描前可逐类勾选扫描范围，默认全选；Host 只读取所选类别对应的目录和规则，不再顺带扫描未选类别。全部取消时禁用扫描，Host 也会拒绝空类别请求。清理所选项目时继续只处理已勾选项。
- 设置页中英文文案补全并改为用户可理解的表述，Host 返回的结构化提醒按界面语言显示；未知提醒码、旧版 Host 的原始提示以及底层异常均显示为通用正式文案，不再把英文技术报错直接暴露给用户。
- 「清理更新下载缓存」卡片说明安装包、校验文件（如 blockmap）和更新元数据的作用与影响，并列出当前每个待清理文件的相对路径、大小、是否在安全期保护内或可清理；修复受保护文件计数与失败提示单位。
- 新增中英文字典完整性、会话清理提醒本地化、扫描类别解析及 Host 仅扫描所选类别的回归测试。

### English

Made maintenance scans category-selective and consolidated the settings copy and error messages.

- Categories can be selected before scanning (all selected by default). The Host only reads directories and rules for the selected categories; an empty selection disables scanning in the browser and is rejected by the Host. Cleaning selected items continues to touch only ticked items.
- Completed the Chinese and English settings dictionaries. Structured Host notices are rendered in the UI language; unknown notice codes, raw warnings from older Hosts and low-level exceptions fall back to formal generic copy instead of exposing English technical errors.
- The “Clear update download cache” card explains installation packages, verification files (such as blockmaps) and update metadata, and lists each pending file with its relative path, size, safety protection state and cleanability before cleanup. Fixed protected-file counts and the failure-message unit.
- Added regression tests for dictionary completeness, localized session-cleanup notices, category parsing and Host-side selected-category scanning.

## 1.1.1 — 2026-12-30

修复清理工具重复的扫描/重新扫描入口，并补齐清理完成后的按钮状态。

- 扫描结果为空、只有受保护项，或清理后列表已经没有可处理项时，主按钮会变成唯一的「重新扫描」，不再同时出现「扫描」和「重新扫描」两个入口。
- 仍有可处理项时，主按钮是「清理所选（n）」，旁边保留单独的「重新扫描」；主按钮的可用状态和危险样式改为按实际选中的可清理项数量判断。
- 没有可清理的 DSH 更新残留时禁用「清理更新残留」，避免点击后没有任何操作；清理成功并自动复查后，无残留时按钮也会禁用。
- 新增浏览器界面状态回归测试，覆盖初始状态、空扫描、全部受保护、部分清理、全部清理和更新残留空结果。

### English

Fixed the duplicate Scan / Scan again entries in the cleanup tool and completed the button states after cleanup.

- After an empty scan, an all-protected result, or a cleanup that leaves no actionable rows, the primary button becomes the single “Scan again” entry instead of showing both “Scan” and “Scan again”.
- When actionable rows remain, the primary button is “Clean selected (n)” and the separate “Scan again” button stays available. The primary button's enabled and danger states now follow the number of actually selected actionable items.
- “Clean update residue” is disabled when the automatic check reports nothing cleanable, avoiding a no-op click; it stays disabled after a successful cleanup and recheck when nothing remains.
- Added browser UI state regression tests for initial, empty-scan, all-protected, partial-cleanup, full-cleanup and no-update-residue states.

## 1.1.0 — 2026-12-30

适配 DSH 0.4.0-rc.2，同时保留 0.3.x 的旧版删除路径。

- Host 通过特性检测使用官方 `workspaceRegistry.deleteSession`（0.4.0-rc.2 的 `dsh-workspace` 提供），不再在 0.4 上手工删除日志、摘除工作区登记、清理归档/置顶记录或伪造浏览器移除通知。定时任务联动、附件回收和后台清理仍由本插件负责。
- 调用官方接口前，按官方规则遍历完整的子代理 / 侧边对话闭包：任何后代正在运行、仍被当前进程加载、登记在工作区、属于当前打开的会话或处于安全期内时，整次删除在动手前拒绝；旧版会跳过受保护后代，0.4 不允许这样部分删除。
- 官方接口拒绝单独删除父会话仍存在的子代理，插件在调用前给出明确提示。
- 官方删除不是事务性的：接口失败后通过 `sessionPersistence.stat` 核对实际消失的 id，并如实报告部分成功，绝不回退为手工删除。
- 界面与中英文文案补充侧边对话数量，以及新的拒绝原因。
- `engines.dsh` 调整为 `>=0.2.2-rc.1 <0.5.0`；新增针对官方闭包与删除边界条件的 `node:test` 测试。

### English

Adapted for DSH 0.4.0-rc.2 while keeping the legacy deletion path for 0.3.x.

- The Host feature-detects and uses the official `workspaceRegistry.deleteSession` on 0.4 instead of manually removing logs, detaching workspace entries, clearing archive/pin records or emitting browser removal notices. Scheduled-task cleanup, attachment reclaim and background hygiene remain in this plugin.
- Before calling the official API, the full subagent / side-conversation closure is checked. If any descendant is running, live, registered in a workspace, currently open or inside the safety period, the whole deletion is refused before anything is removed; unlike the legacy path, 0.4 cannot partially skip protected descendants.
- Subagent roots whose parent still exists are refused with a clear message before calling the API.
- Because official deletion is non-transactional, a failure re-checks which ids actually vanished through `sessionPersistence.stat`, reports partial success, and never falls back to manual deletion.
- The browser summary and both translations now account for side conversations and the new refusal reasons.
- `engines.dsh` now spans `>=0.2.2-rc.1 <0.5.0`; new `node:test` coverage exercises the official closure and its deletion guards.

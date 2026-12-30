/**
 * Browser half of `dsh-scrub-kit`, written against the DSH 0.3.0 client.
 *
 * Three surfaces:
 *   1. a session-row menu entry (the `sidebar.workspaces.session.menu.item`
 *      slot — the 0.3.0 client retired the imperative `contextMenus` service),
 *   2. a confirmation dialog on `shell.overlay` that reports background reclaim
 *      progress,
 *   3. a standalone settings section holding the safety period and one manual
 *      "scan and clean" run.
 *   4. a separate card in that section that clears DSH desktop update-cache
 *      leftovers (old installers, blockmaps and update metadata).
 *
 * No client service other than `slots` and `locale` is injected, so a missing
 * optional service can never leave the whole module waiting forever.
 */

const ROUTE = '/api/dsh-scrub-kit'
const STATUS_ROUTE = '/api/dsh-scrub-kit-status'
const SCAN_ROUTE = '/api/dsh-scrub-kit-scan'
const CLEAN_ROUTE = '/api/dsh-scrub-kit-clean'
const UPDATE_SCAN_ROUTE = '/api/dsh-scrub-kit-update-scan'
const UPDATE_CLEAN_ROUTE = '/api/dsh-scrub-kit-update-clean'
const PROGRESS_ROUTE = '/api/dsh-scrub-kit-progress'
const NS = 'scrubKit'
const SECTION_ID = 'dsh-scrub-kit'
const MENU_ID = 'dsh-scrub-kit.scrub'
const DIALOG_ID = 'dsh-scrub-kit-dialog'
const SAFE_KEY = 'dsh.scrub-kit.safeHours'
const PREVIOUS_SAFE_KEY = 'dsh.scrub-reforged.safeHours'
const LEGACY_SAFE_KEY = 'dsh.session-scrub-reforged.safeHours'
const DEFAULT_SAFE_HOURS = 1
const SCAN_CATEGORIES = [
  'attachments',
  'projcache',
  'spill',
  'image-cache',
  'bili-sessions',
  'bili-cache',
  'bili-logs',
  'modlens-cache',
  'wen-temp',
  'temp-logs',
  'orphan-temp',
]

window.__ModuleLoader__.load({
  id: 'dsh-scrub-kit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    // The host's design kit is optional: every control below degrades to a
    // local implementation when the primitive is not part of this build.
    let kit = null
    try {
      kit = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      kit = null
    }
    const kitPart = (name) => (kit !== null && typeof kit === 'object' && kit[name] != null ? kit[name] : null)

    const zh = {
      'menu.delete': '彻底清理此会话',
      'section.title': '清理工具',
      'section.desc': '清理会话残留、未引用附件、其他插件的缓存和客户端更新下载缓存。要删除整个会话，请用会话行菜单里的「彻底清理此会话」。',
      'section.modeTitle': '清理功能',
      'section.safeTitle': '安全期',
      'section.safeOff': '关',
      'section.safeHintOn': '最近 {window} 内改动过的文件会被保护，不出现在清理列表里；最近用过的会话也不能彻底删除。找不到归属的投影缓存和临时文件，还要超过最短保留期（默认 24 小时）才会默认选中。',
      'section.safeHintOff': '安全期已关闭。可以安全清理的垃圾会默认勾选，对话有用文件仍不默认勾选；找不到归属的投影缓存和临时文件，要超过最短保留期（默认 24 小时）才会默认选中。',
      'section.scanTitle': '扫描并清理',
      'section.scanDesc': '默认只勾选可以安全删除的垃圾。仍被对话使用的文件会列出来，但不会默认勾选；保护期内和未满保留期的项目不会显示。',
      'section.categoryTitle': '选择要扫描的内容',
      'section.categoryDesc': '只检查已勾选的项目；未勾选的内容不会被扫描，也不会被删除。',
      'category.attachments': '未引用附件',
      'category.projcache': '会话缓存',
      'category.spill': '临时工作文件',
      'category.image-cache': '图片请求缓存',
      'category.bili-sessions': '会话归档',
      'category.bili-cache': '上下文缓存',
      'category.bili-logs': '旧上下文日志',
      'category.modlens-cache': '图像识别缓存',
      'category.wen-temp': '文档临时文件',
      'category.temp-logs': '请求日志',
      'category.orphan-temp': '无主临时目录',
      'section.scanAction': '扫描',
      'section.scanRunning': '扫描中…',
      'section.cleanAction': '清理所选',
      'section.cleanActionCount': '清理所选（{n}）',
      'section.cleaning': '清理中…',
      'section.rescan': '重新扫描',
      'section.selectAll': '全选',
      'section.selectNone': '取消全选',
      'section.scanIdle': '尚未扫描。点击「扫描」看看有哪些可以清理的残留。',
      'section.scanEmpty': '没有发现可清理的残留。',
      'section.nothingDefaultSelected': '列表里有用的文件都没有默认勾选，需要的话请自行选择。',
      'section.protectedSummary': '{n} 项受保护（{size}），未显示在列表中。',
      'section.allProtected': '找到的内容都在保护期内，暂时没有可以清理的内容。',
      'section.scanSummary': '{n} 项可清理（{size}），已选 {m} 项（{sizeSelected}）',
      'section.scanNotes': '扫描备注：{notes}',
      'section.scanBusy': '已有扫描或清理任务在运行，请稍后再试。',
      'section.scanNoHome': '无法确定客户端主目录：当前还没有任何会话记录。',
      'section.scanFailedGeneric': '扫描没有完成，请稍后重试；如果问题持续出现，请查看运行日志。',
      'section.cleanDone': '已清理 {n} 项，释放 {size}；{failed} 项失败，{skipped} 项跳过。',
      'section.cleanNothing': '没有选中任何项目。',
      'section.cleanBusy': '已有扫描或清理任务在运行，请稍后再试。',
      'section.cleanFailedGeneric': '清理没有完成，请稍后重试；如果问题持续出现，请查看运行日志。',
      'section.confirmTitle': '确认清理',
      'section.confirmBody': '将清理选中的 {n} 项，共 {size}：\n{list}\n\n删除后无法恢复。',
      'section.confirmMore': '… 还有 {n} 项',
      'section.confirmValuable': '其中 {n} 项对对话有用。下一步会说明具体风险，再次确认后才删除。',
      'section.riskTitle': '再确认一次：这些文件与对话有关',
      'section.riskIntro': '你选了 {n} 项，共 {size}：\n{list}\n\n这些不是普通垃圾，删除后可能：',
      'section.riskMore': '… 还有 {n} 项',
      'section.riskArchive': '需要重新压缩并再次产生模型费用；依赖这份留档的历史检索也可能失效。',
      'section.riskAttachment': '历史消息里的图片或文件将无法打开，通常也无法恢复。',
      'section.riskProjection': '对话需要重建缓存，期间可能变慢或显示异常；正在运行的对话应避免删除。',
      'section.riskSpill': '尚未另存的结果可能丢失，正在运行的工具任务可能失败。',
      'section.riskGeneric': '影响仍存在的对话，或者需要重新生成，而且可能无法恢复。',
      'section.riskClosing': '删除后无法恢复。请确认不再需要这些文件，或已经另行备份。',
      'section.riskConfirmAction': '我已了解风险，仍要删除',
      'section.riskBack': '返回重新选择',
      'section.riskContinue': '下一步：风险确认',
      'section.valuableBadge': '对话占用',
      'section.safetyBadge': '安全期内 · 已锁定',
      'valuable.conversation-archive': '对话的压缩留档，删除后可能需要重新压缩并再次付费',
      'valuable.conversation-projection': '未删除的对话仍在使用的投影缓存',
      'valuable.conversation-spill': '未删除的对话的临时工作文件',
      'valuable.conversation-archive-unverified': '对话压缩留档（归属尚未确认，按有用文件保护）',
      'valuable.conversation-projection-unverified': '会话投影缓存（归属尚未确认，按有用文件保护）',
      'valuable.conversation-spill-unverified': '会话临时工作文件（归属尚未确认，按有用文件保护）',
      'section.selectItem': '选择 {name}',
      'section.ownerLabel': '所属对话：{owners}',
      'section.ownerUnassigned': '未归属对话',
      'kind.attachment': '附件对象',
      'kind.projcache': '会话投影缓存',
      'kind.spill': '会话临时目录',
      'kind.update-cache': '更新下载缓存文件',
      'kind.image-cache': '图片请求缓存',
      'kind.bili-session': '会话归档',
      'section.scanProgress': '正在回收：已释放 {n} 个附件…',
      'section.scanDone':
        '完成：回收附件 {released} 个{bytes}，保留 {kept} 个{failed}；清理投影缓存 {cache} 个、临时目录 {spill} 个；图片缓存{cacheState}。',
      'section.scanNothing': '完成：没有发现需要清理的残留。',
      'section.thirdPartyTitle': '第三方残留',
      'section.thirdPartyNone': '本次没有发现可回收的第三方残留。',
      'section.scanThirdParty': '；第三方残留 {n} 项（{size}）',
      'thirdPartyLabel.bili-cache': '上下文缓存',
      'thirdPartyLabel.bili-logs': '过期上下文日志',
      'thirdPartyLabel.bili-sessions': '会话归档',
      'thirdPartyLabel.modlens-cache': '图像识别探测缓存',
      'thirdPartyLabel.wen-temp': '文档临时渲染',
      'thirdPartyLabel.temp-logs': '请求日志',
      'thirdPartyLabel.orphan-temp': '无主临时目录',
      'thirdParty.removed': '已清理 {n} 个，{size}',
      'thirdParty.report': '只读统计 {size}',
      'thirdParty.absent': '无需清理',
      'thirdParty.skipped': '未到期，保留',
      'thirdParty.failed': '清理失败',
      'section.updateTitle': '更新下载缓存清理',
      'section.updateDesc': '这里清理客户端下载更新时留下的安装包、校验文件（如 blockmap）和更新元数据。它们只用于安装更新，不影响聊天记录、设置、附件或已经安装的程序。清理后，尚未安装的更新可能需要重新下载。',
      'section.updateChecking': '正在检查更新下载缓存…',
      'section.updateFound': '找到 {n} 个文件，共 {size}。',
      'section.updateNothing': '没有需要清理的更新下载缓存。',
      'section.updateAction': '清理更新下载缓存',
      'section.updateRunning': '正在清理更新下载缓存…',
      'section.updateScanning': '正在扫描更新下载缓存…',
      'section.updateDone': '已清理 {n} 个文件，释放 {size}。',
      'section.updateNone': '没有需要清理的更新下载缓存。',
      'section.updateFoundProtected': '发现 {n} 个文件，共 {size}，都在安全期内，已锁定保留。',
      'section.updateFoundSomeProtected': '有 {n} 个文件可清理，共 {size}；另有 {p} 个在安全期内，已保留。',
      'section.updateReserved': '；另有 {n} 个目录在安全期内，已保留。',
      'section.updateReservedOnly': '更新下载缓存仍在安全期内，已保留 {n} 个缓存目录，没有删除文件。',
      'section.updateFailed': '有 {failed} 个缓存目录未能完全清理，请稍后重试；如果问题持续出现，请查看运行日志。',
      'section.updateBusy': '已有更新下载缓存清理任务在运行，请稍后再试。',
      'section.updateError': '清理更新下载缓存没有完成，请稍后重试；如果问题持续出现，请查看运行日志。',
      'section.updateCheckFailed': '检查更新下载缓存没有完成，请稍后重试。',
      'section.updateScanIdle': '尚未扫描。点击「扫描」检查更新下载缓存。',
      'section.updateFilesTitle': '查看待清理的文件（{n} 个）',
      'section.updateFileProtected': '安全期内，保留',
      'section.updateFileCleanable': '可清理',
      'section.updateFileNoDetails': '当前版本没有提供文件明细，只能确认共有 {n} 个文件。',
      'section.updateLocation': '位置：{path}',
      'progress.scanning': '扫描进度',
      'progress.cleaning': '清理进度',
      'progress.update': '更新下载缓存清理',
      'progress.working': '处理中',
      'progress.waiting': '正在准备…',
      'progress.detail': '{processed} / {total}',
      'progress.bytes': '已释放 {size}',
      'progress.bytesTotal': '{size} / {total}',
      'progress.stage.prepare': '读取会话',
      'progress.stage.attachments': '检查附件',
      'progress.stage.projcache': '检查投影缓存',
      'progress.stage.spill': '检查临时目录',
      'progress.stage.image-cache': '检查图片缓存',
      'progress.stage.thirdparty': '检查第三方残留',
      'progress.stage.bili-list': '读取会话留档',
      'progress.stage.remove': '删除所选项目',
      'progress.stage.update-remove': '清理更新下载缓存',
      'result.bytes': '，共 {size}',
      'dialog.title': '彻底清理会话',
      'dialog.titleDone': '清理完成',
      'dialog.confirm':
        '「{title}」将被彻底删除：会话记录、它的子代理与侧边对话、引用它的定时任务、它独占的附件与相关缓存。\n此操作不可撤销。',
      'dialog.confirmAnon': '此会话将被彻底删除，包括它的子代理与侧边对话、引用它的定时任务、独占附件与相关缓存。\n此操作不可撤销。',
      'action.cancel': '取消',
      'action.delete': '删除',
      'action.deleting': '删除中…',
      'action.close': '关闭',
      'result.deleted': '已删除会话 {n} 个。',
      'result.subagents': '连带子代理 {n} 个。',
      'result.side': '连带侧边对话 {n} 个。',
      'result.tasks': '删除定时任务 {n} 个。',
      'result.orphans': '顺带清理孤儿会话 {n} 个。',
      'result.partial': '有 {n} 个会话未能完全删除，详见提醒。',
      'result.sweepPending': '附件与图片缓存正在后台回收…',
      'result.sweepRunning': '后台回收中：已回收附件 {n} 个…',
      'result.sweepDone': '后台回收完成：回收附件 {released} 个{bytes}，保留 {kept} 个{failed}；图片缓存{cache}。',
      'result.sweepFailedSuffix': '，失败 {n} 个',
      'result.cacheCleared': '已清理',
      'result.cacheAbsent': '为空，无需清理',
      'result.cacheFailed': '清理失败',
      'result.cacheKept': '未清理',
      'result.sweepOff': '附件回收已在插件配置中关闭。',
      'result.sweepError': '部分附件或图片缓存没有清理完成，请稍后重试。',
      'result.thirdParty': '第三方残留清理 {n} 项（{size}）。',
      'result.warnings': '另有 {n} 条提醒：',
      'notice.generic': '操作过程中有部分内容已保留，请稍后重试。',
      'notice.notices-omitted': '另有 {count} 条提醒未逐条列出。',
      'notice.session-delete-unsupported': '当前版本不支持删除会话，所选会话已保留。',
      'notice.session-parent-present': '子代理所属的主会话仍然存在，不能单独删除该子代理。',
      'notice.session-family-protected': '相关会话仍在使用或被锁定，所选会话已保留。',
      'notice.session-delete-partial': '只删除了部分相关会话，其余内容已保留。请刷新会话列表后重试。',
      'notice.session-delete-failed': '所选会话未能删除，请刷新会话列表后重试。',
      'notice.workspace-unreadable': '无法读取工作区信息，本次已跳过无主会话清理。',
      'notice.safety-skipped': '有 {count} 项仍在安全期内，已保留。',
      'notice.subagent-running': '有子任务正在运行，本次已跳过相关子任务会话。',
      'notice.session-leftovers': '部分会话已删除，但还有残留文件没有清理完成。',
      'notice.session-cleanup-failed': '部分会话的后续清理没有完成。',
      'notice.schedule-unreadable': '无法读取定时任务，本次已跳过。',
      'notice.schedule-item-failed': '部分定时任务未能删除。',
      'notice.detach-unsupported': '当前版本不支持移除工作区记录，刷新后相关记录可能仍会显示。',
      'notice.detach-failed': '部分工作区记录未能移除，刷新后可能仍会显示。',
      'notice.archive-cleanup-failed': '部分归档索引没有清理完成。',
      'notice.pin-cleanup-failed': '部分置顶记录没有清理完成。',
      'notice.browser-notice-failed': '部分浏览器记录没有清理完成。',
      'notice.scan-incomplete': '有 {count} 类内容未能完整检查，本次结果可能不完整。',
      'err.session-running': '该会话正在运行，无法删除。',
      'err.session-open': '当前会话被打开，无法删除。',
      'err.session-missing': '该会话已经不存在（可能已被删除）。',
      'err.session-family-protected': '该会话的附属会话仍受保护（正在运行、仍被当前进程加载、属于当前打开的会话、登记在工作区或处于安全期内），未删除任何内容。请先结束相关任务或等待安全期结束后重试。',
      'err.session-origin': '这个子代理仍属于一个现存的父会话，客户端不允许单独删除它。请改为删除其父会话。',
      'err.session-delete-failed': '客户端未能删除该会话，未确认有会话被删除。请刷新会话列表后重试。',
      'err.session-delete-unsupported': '当前客户端的会话存储不支持删除会话，未删除任何内容。',
      'err.bad-request': '请求格式无效。',
      'err.empty-categories': '没有选择任何要扫描的内容，请至少勾选一项。',
      'err.home-unknown': '无法确定客户端主目录，删除中止。',
      'err.scan-running': '已有清理任务正在运行，请稍后再试。',
      'err.safety-period': '该会话在安全期内仍有活动（或活动时间无法确认），已锁定，未删除任何内容。请等安全期结束后再试。',
      'err.valuable-confirmation-required': '所选项目包含对未删除对话有用的文件，需要先阅读风险警告并完成第二次确认。未删除任何文件。',
      'err.network': '删除请求未能完成，请检查网络连接后重试。',
      'err.timeout': '请求超时（后台可能仍在继续）。',
      'err.unknown': '删除没有完成，请刷新会话列表后重试；如果问题持续出现，请查看运行日志。',
    }
    const en = {
      'menu.delete': 'Scrub this session',
      'section.title': 'Scrub Kit',
      'section.desc': 'Clean up session leftovers, unused attachments, caches from other plugins, and client update downloads. To delete a whole session, use “Scrub this session” from its row menu.',
      'section.modeTitle': 'Cleanup tools',
      'section.safeTitle': 'Safety period',
      'section.safeOff': 'Off',
      'section.safeHintOn': 'Files changed in the last {window} are protected and won’t appear in the cleanup list. Recently used sessions can’t be scrubbed either. Projection caches and spill files with no owning session are only selected by default after the minimum retention period (24 hours by default).',
      'section.safeHintOff': 'The safety period is off. Garbage that is safe to clean is selected by default; useful conversation files still aren’t. Projection caches and spill files with no owning session become selectable only after the minimum retention period (24 hours by default).',
      'section.scanTitle': 'Scan and clean',
      'section.scanDesc': 'Only garbage that is safe to delete is selected by default. Files still used by a conversation are listed but left unchecked; anything within a protection period is hidden.',
      'section.categoryTitle': 'Choose what to scan',
      'section.categoryDesc': 'Only checked categories are inspected. Unchecked content is neither scanned nor deleted.',
      'category.attachments': 'Unreferenced attachments',
      'category.projcache': 'Conversation cache',
      'category.spill': 'Temporary working files',
      'category.image-cache': 'Image request cache',
      'category.bili-sessions': 'Conversation archives',
      'category.bili-cache': 'Context cache',
      'category.bili-logs': 'Old context logs',
      'category.modlens-cache': 'Image-recognition cache',
      'category.wen-temp': 'Temporary document files',
      'category.temp-logs': 'Request logs',
      'category.orphan-temp': 'Orphan temporary directories',
      'section.scanAction': 'Scan',
      'section.scanRunning': 'Scanning…',
      'section.cleanAction': 'Clean selected',
      'section.cleanActionCount': 'Clean selected ({n})',
      'section.cleaning': 'Cleaning…',
      'section.rescan': 'Scan again',
      'section.selectAll': 'Select all',
      'section.selectNone': 'Deselect all',
      'section.scanIdle': 'Not scanned yet. Click “Scan” to look for leftovers.',
      'section.scanEmpty': 'No cleanup candidates found.',
      'section.nothingDefaultSelected': 'Useful files in the list are unchecked. Select them yourself if you really need to.',
      'section.protectedSummary': '{n} item(s) protected ({size}), not shown in the list.',
      'section.allProtected': 'Everything found is still within a protection period. Nothing to clean right now.',
      'section.scanSummary': '{n} cleanable ({size}) · {m} selected ({sizeSelected})',
      'section.scanNotes': 'Scan notes: {notes}',
      'section.scanBusy': 'Another scan or cleanup run is already in progress; try again shortly.',
      'section.scanNoHome': 'Cannot locate the client home directory: no session exists yet.',
      'section.scanFailedGeneric': 'The scan did not finish. Try again shortly; if the problem persists, check the run log.',
      'section.cleanDone': 'Removed {n} item(s), reclaimed {size}; {failed} failed, {skipped} skipped.',
      'section.cleanNothing': 'No items were selected.',
      'section.cleanBusy': 'Another scan or cleanup run is already in progress; try again shortly.',
      'section.cleanFailedGeneric': 'Cleanup did not finish. Try again shortly; if the problem persists, check the run log.',
      'section.confirmTitle': 'Confirm cleanup',
      'section.confirmBody': 'This will remove {n} selected item(s), {size} total:\n{list}\n\nThis can’t be undone.',
      'section.confirmMore': '… and {n} more item(s)',
      'section.confirmValuable': 'Of these, {n} are useful to a conversation. The next step explains the risks, and nothing is deleted until you confirm again.',
      'section.riskTitle': 'One more check: these files matter to conversations',
      'section.riskIntro': 'You selected {n} item(s), {size} total:\n{list}\n\nThese aren’t ordinary garbage. Deleting them can:',
      'section.riskMore': '… and {n} more item(s)',
      'section.riskArchive': 'mean paying for compression again; history search that relies on this archive may also stop working.',
      'section.riskAttachment': 'break images or files in earlier messages, usually with no way to recover them.',
      'section.riskProjection': 'make the conversation rebuild its cache, which may be slow or look wrong until it finishes. Avoid this while the conversation is active.',
      'section.riskSpill': 'lose work that wasn’t saved elsewhere, or make a running tool task fail.',
      'section.riskGeneric': 'damage an existing conversation or force it to regenerate, and it may not be recoverable.',
      'section.riskClosing': 'Deleted files can’t be recovered. Continue only if you no longer need them or have another copy.',
      'section.riskConfirmAction': 'I understand — delete anyway',
      'section.riskBack': 'Back to selection',
      'section.riskContinue': 'Next: review the risk warning',
      'section.valuableBadge': 'In use by a conversation',
      'section.safetyBadge': 'Inside safety period · locked',
      'valuable.conversation-archive': 'conversation archive (compressed; still in use)',
      'valuable.conversation-projection': 'projection cache still used by an undeleted conversation',
      'valuable.conversation-spill': 'temporary working files of an undeleted conversation',
      'valuable.conversation-archive-unverified': 'conversation archive (ownership unconfirmed; protected as useful)',
      'valuable.conversation-projection-unverified': 'session projection cache (ownership unconfirmed; protected as useful)',
      'valuable.conversation-spill-unverified': 'session working files (ownership unconfirmed; protected as useful)',
      'section.selectItem': 'Select {name}',
      'section.ownerLabel': 'Conversation: {owners}',
      'section.ownerUnassigned': 'Not owned by a conversation',
      'kind.attachment': 'Attachment object',
      'kind.projcache': 'Session projection cache',
      'kind.spill': 'Session spill directory',
      'kind.update-cache': 'Update download cache file',
      'kind.image-cache': 'Request image cache',
      'kind.bili-session': 'Conversation archive',
      'section.scanProgress': 'Reclaiming: {n} attachment(s) released…',
      'section.scanDone':
        'Finished: {released} attachment(s) released{bytes}, {kept} kept{failed}; {cache} cache document(s) and {spill} spill directory(ies) removed; image cache {cacheState}.',
      'section.scanNothing': 'Finished: nothing to reclaim.',
      'section.thirdPartyTitle': 'Third-party residue',
      'section.thirdPartyNone': 'No third-party residue to reclaim this time.',
      'section.scanThirdParty': '; {n} third-party item(s) ({size})',
      'thirdPartyLabel.bili-cache': 'context cache',
      'thirdPartyLabel.bili-logs': 'expired context logs',
      'thirdPartyLabel.bili-sessions': 'conversation archives',
      'thirdPartyLabel.modlens-cache': 'image-recognition probe cache',
      'thirdPartyLabel.wen-temp': 'temporary document render files',
      'thirdPartyLabel.temp-logs': 'request logs',
      'thirdPartyLabel.orphan-temp': 'orphan temp directories',
      'thirdParty.removed': 'removed {n} item(s), {size}',
      'thirdParty.report': 'read-only total {size}',
      'thirdParty.absent': 'nothing to clear',
      'thirdParty.skipped': 'not old enough, kept',
      'thirdParty.failed': 'cleanup failed',
      'section.updateTitle': 'Update download cache cleanup',
      'section.updateDesc': 'Clears installers, verification files (such as blockmaps) and update metadata left behind when the client downloads updates. They are only used to install updates, so conversations, settings, attachments and installed programs are not affected. Updates that have not been installed yet may need to be downloaded again.',
      'section.updateChecking': 'Checking the update download cache…',
      'section.updateFound': 'Found {n} file(s), {size} total.',
      'section.updateNothing': 'There is no update download cache to clean.',
      'section.updateAction': 'Clean update downloads',
      'section.updateRunning': 'Cleaning update downloads…',
      'section.updateScanning': 'Scanning update downloads…',
      'section.updateDone': 'Removed {n} file(s), reclaimed {size}.',
      'section.updateNone': 'There is no update download cache to clean.',
      'section.updateFoundProtected': 'Found {n} file(s) ({size}). All are inside the safety period and locked.',
      'section.updateFoundSomeProtected': '{n} file(s) ({size}) can be cleaned. {p} more are inside the safety period and kept.',
      'section.updateReserved': ' {n} director(ies) kept (inside the safety period).',
      'section.updateReservedOnly': 'The update download cache is still inside the safety period. Kept {n} cache director(ies); nothing was deleted.',
      'section.updateFailed': 'Cleanup did not finish for {failed} update-cache director(y/ies). Try again shortly; if the problem persists, check the run log.',
      'section.updateBusy': 'Another update download cleanup is already running; try again shortly.',
      'section.updateError': 'The update download cleanup did not finish. Try again shortly; if the problem persists, check the run log.',
      'section.updateCheckFailed': 'The update download check did not finish. Try again shortly.',
      'section.updateScanIdle': 'Not scanned yet. Click “Scan” to inspect the update download cache.',
      'section.updateFilesTitle': 'View files to be cleaned ({n})',
      'section.updateFileProtected': 'Kept inside safety period',
      'section.updateFileCleanable': 'Can be cleaned',
      'section.updateFileNoDetails': 'This version does not provide a file list; it only reports {n} file(s).',
      'section.updateLocation': 'Location: {path}',
      'progress.scanning': 'Scan progress',
      'progress.cleaning': 'Cleanup progress',
      'progress.update': 'Update download cleanup',
      'progress.working': 'working',
      'progress.waiting': 'Preparing…',
      'progress.detail': '{processed} / {total}',
      'progress.bytes': '{size} reclaimed',
      'progress.bytesTotal': '{size} / {total}',
      'progress.stage.prepare': 'Reading sessions',
      'progress.stage.attachments': 'Checking attachments',
      'progress.stage.projcache': 'Checking projection cache',
      'progress.stage.spill': 'Checking spill directories',
      'progress.stage.image-cache': 'Checking image cache',
      'progress.stage.thirdparty': 'Checking third-party residue',
      'progress.stage.bili-list': 'Listing session archives',
      'progress.stage.remove': 'Removing selected items',
      'progress.stage.update-remove': 'Cleaning update downloads',
      'result.bytes': ', {size} total',
      'dialog.title': 'Scrub session',
      'dialog.titleDone': 'Scrub finished',
      'dialog.confirm':
        '“{title}” will be permanently removed: its log, subagent and side-conversation children, scheduled tasks that reference it, and every attachment only it uses.\nThis cannot be undone.',
      'dialog.confirmAnon':
        'This session will be permanently removed, including its subagent and side-conversation children, scheduled tasks and attachments only it uses.\nThis cannot be undone.',
      'action.cancel': 'Cancel',
      'action.delete': 'Delete',
      'action.deleting': 'Deleting…',
      'action.close': 'Close',
      'result.deleted': 'Deleted {n} session(s).',
      'result.subagents': 'Including {n} subagent(s).',
      'result.side': 'Including {n} side conversation(s).',
      'result.tasks': 'Removed {n} scheduled task(s).',
      'result.orphans': 'Cleaned {n} orphan session(s).',
      'result.partial': '{n} session(s) were not fully removed — see warnings.',
      'result.sweepPending': 'Reclaiming attachments and image cache in the background…',
      'result.sweepRunning': 'Reclaiming: {n} attachment(s) released…',
      'result.sweepDone': 'Reclaim finished: {released} released{bytes}, {kept} kept{failed}; image cache {cache}.',
      'result.sweepFailedSuffix': ', {n} failed',
      'result.cacheCleared': 'cleared',
      'result.cacheAbsent': 'empty, nothing to clear',
      'result.cacheFailed': 'could not be cleared',
      'result.cacheKept': 'kept',
      'result.sweepOff': 'Attachment reclaim is disabled in the plugin configuration.',
      'result.sweepError': 'Some attachments or the image cache could not be cleaned. Try again shortly.',
      'result.thirdParty': 'Third-party residue: {n} item(s) reclaimed ({size}).',
      'result.warnings': '{n} more notice(s):',
      'notice.generic': 'Some content was kept during the operation. Try again shortly.',
      'notice.notices-omitted': '{count} more notice(s) are not listed individually.',
      'notice.session-delete-unsupported': 'This version cannot delete sessions; the selected session was kept.',
      'notice.session-parent-present': 'The parent session of this subagent still exists, so the subagent cannot be deleted on its own.',
      'notice.session-family-protected': 'A related session is still in use or locked; the selected session was kept.',
      'notice.session-delete-partial': 'Only some related sessions were deleted; the rest were kept. Refresh the session list and try again.',
      'notice.session-delete-failed': 'The selected session could not be deleted. Refresh the session list and try again.',
      'notice.workspace-unreadable': 'Workspace information could not be read, so the orphan-session sweep was skipped.',
      'notice.safety-skipped': '{count} item(s) are still inside the safety period and were kept.',
      'notice.subagent-running': 'A subagent task is running, so its session was skipped.',
      'notice.session-leftovers': 'Some sessions were deleted, but leftover files could not all be removed.',
      'notice.session-cleanup-failed': 'Follow-up cleanup for some sessions did not finish.',
      'notice.schedule-unreadable': 'Scheduled tasks could not be read and were skipped.',
      'notice.schedule-item-failed': 'Some scheduled tasks could not be removed.',
      'notice.detach-unsupported': 'This version cannot remove workspace records; they may reappear after a refresh.',
      'notice.detach-failed': 'Some workspace records could not be removed and may reappear after a refresh.',
      'notice.archive-cleanup-failed': 'Some archive index entries could not be cleaned.',
      'notice.pin-cleanup-failed': 'Some pinned entries could not be cleaned.',
      'notice.browser-notice-failed': 'Some browser records could not be cleaned.',
      'notice.scan-incomplete': '{count} category or categories could not be fully checked, so the result may be incomplete.',
      'err.session-running': 'This session is running and cannot be deleted.',
      'err.session-open': 'This session is open in the conversation view.',
      'err.session-missing': 'This session no longer exists.',
      'err.session-family-protected': 'A related session is still protected (running, open, registered in a workspace, or inside the safety period), so nothing was deleted. Finish the related work or retry after the safety period.',
      'err.session-origin': 'This subagent still belongs to an existing parent session, so the client does not allow deleting it on its own. Delete its parent session instead.',
      'err.session-delete-failed': 'The client could not delete this session and did not confirm any deletion. Refresh the session list and try again.',
      'err.session-delete-unsupported': 'This client session store cannot delete sessions. Nothing was deleted.',
      'err.bad-request': 'The request was malformed.',
      'err.empty-categories': 'No content category is selected. Choose at least one to scan.',
      'err.home-unknown': 'Cannot resolve the harness home directory; nothing was deleted.',
      'err.scan-running': 'Another cleanup task is running; try again shortly.',
      'err.safety-period': 'This session was used inside the safety period (or its activity time is unknown), so it is locked and nothing was deleted. Try again after the safety period ends.',
      'err.valuable-confirmation-required': 'The selection includes files useful to undeleted conversations. The risk warning and second confirmation are required first. Nothing was deleted.',
      'err.network': 'The delete request could not be completed. Check the connection and try again.',
      'err.timeout': 'Request timed out (the background work may still continue).',
      'err.unknown': 'The delete did not complete. Refresh the session list and try again; if the problem persists, check the run log.',
    }

    /** Replace `{name}` placeholders in one localized template. */
    function fmt(template, values = {}) {
      return template.replace(/\{(\w+)\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
    }

    /**
     * Three-state image-cache wording: cleared, nothing to clear, or failed.
     * Older Hosts only send the boolean `cacheCleared`, so fall back to it.
     */
    function cacheStateText(t, report) {
      const state = report === null || report === undefined ? undefined : report.cacheState
      if (state === 'cleared') return t('result.cacheCleared')
      if (state === 'failed') return t('result.cacheFailed')
      if (state === 'absent') return t('result.cacheAbsent')
      return report !== null && report !== undefined && report.cacheCleared === true
        ? t('result.cacheCleared')
        : t('result.cacheKept')
    }

    /** Translator fallback: a component rendered without the locale seat. */
    const fallbackT = (key) => key

    /**
     * Turn a structured host error code into wording the user can act on.
     * Raw diagnostics stay in logs; an unknown code always gets a generic,
     * already-localized sentence instead of an English exception message.
     */
    function friendlyErrorText(t, code, fallbackKey) {
      const key = typeof code === 'string' && code !== '' ? `err.${code}` : ''
      if (key !== '') {
        const label = t(key)
        if (label !== key) return label
      }
      return t(fallbackKey)
    }

    /** Render structured host notices in the current language, never raw logs. */
    function noticeTexts(t, notices) {
      const source = Array.isArray(notices) ? notices : []
      const seen = new Set()
      const lines = []
      for (const notice of source) {
        const code = typeof notice?.code === 'string' ? notice.code : ''
        if (code === '' || seen.has(code)) continue
        seen.add(code)
        const key = `notice.${code}`
        const label = t(key)
        if (label !== key) {
          const params = notice?.params !== null && typeof notice?.params === 'object' ? notice.params : {}
          lines.push(fmt(label, params))
        } else if (!seen.has('__generic')) {
          seen.add('__generic')
          lines.push(t('notice.generic'))
        }
      }
      return lines
    }

    /** Human label for one third-party target id; the raw id is the fallback. */
    function thirdPartyLabel(t, id) {
      const key = `thirdPartyLabel.${String(id)}`
      const label = t(key)
      return label === key ? String(id) : label
    }

    /** One result line for one third-party target. */
    function thirdPartyLine(t, result) {
      const label = thirdPartyLabel(t, result?.id)
      const state = result?.state
      const size = sizeText(result?.bytes ?? 0)
      const bytes = size === '' ? '0 B' : size
      let text
      if (state === 'cleared') text = fmt(t('thirdParty.removed'), { n: result.removed ?? 0, size: bytes })
      else if (state === 'report') text = fmt(t('thirdParty.report'), { size: sizeText(result?.storeBytes ?? 0) || '0 B' })
      else if (state === 'failed') text = t('thirdParty.failed')
      else if (state === 'skipped') text = t('thirdParty.skipped')
      else text = t('thirdParty.absent')
      return `${label} · ${text}`
    }

    /** Human kind label for one scanned cleanup candidate. */
    function cleanupKindLabel(t, item) {
      if (item?.kind === 'thirdparty') return thirdPartyLabel(t, item.target)
      const key = `kind.${String(item?.kind)}`
      const label = t(key)
      return label === key ? String(item?.kind ?? '') : label
    }

    /** One line describing a scanned candidate for the confirmation body. */
    function cleanupItemLine(t, item) {
      const size = sizeText(item?.sizeBytes ?? 0) || '0 B'
      return `${cleanupKindLabel(t, item)} · ${String(item?.name ?? '')} (${size})`
    }

    /** Name the conversation(s) that own one scanned candidate. */
    function cleanupItemOwner(t, item) {
      const ids = Array.isArray(item?.conversationIds)
        ? item.conversationIds.filter((value) => typeof value === 'string' && value !== '')
        : []
      const titleMap =
        item?.conversationTitles !== null && typeof item?.conversationTitles === 'object'
          ? item.conversationTitles
          : null
      const owners = ids.map((id, index) => {
        const candidate = Array.isArray(titleMap)
          ? titleMap[index]
          : titleMap !== null
            ? titleMap[id]
            : ''
        const title = typeof candidate === 'string' ? candidate.trim() : ''
        return title === '' ? id : `${title} (${id})`
      })
      return fmt(t('section.ownerLabel'), {
        owners: owners.length === 0 ? t('section.ownerUnassigned') : owners.join(', '),
      })
    }

    /** Whether one candidate is useful to a conversation that was not deleted. */
    function isValuableItem(item) {
      return item?.valuable === true || (item?.valuable === undefined && item?.kind === 'bili-session')
    }

    /** First confirmation body: count/size/preview plus notice of the second step. */
    function confirmText(t, confirm) {
      const lines = confirm.items.slice(0, 12).map((item) => `• ${cleanupItemLine(t, item)}`)
      if (confirm.items.length > 12) {
        lines.push(fmt(t('section.confirmMore'), { n: confirm.items.length - 12 }))
      }
      const body = fmt(t('section.confirmBody'), {
        n: confirm.items.length,
        size: sizeText(confirm.bytes) || '0 B',
        list: lines.join('\n'),
      })
      const valuableCount = confirm.items.filter(isValuableItem).length
      return valuableCount > 0
        ? `${body}\n\n${fmt(t('section.confirmValuable'), { n: valuableCount })}`
        : body
    }

    /**
     * Second confirmation body: a concrete, reason-specific risk warning for
     * every valuable item the user deliberately ticked. This is rendered only
     * after the ordinary confirmation has been accepted.
     */
    function riskConfirmText(t, confirm) {
      const valuableItems = confirm.items.filter(isValuableItem)
      const preview = valuableItems.slice(0, 8).map((item) => `• ${cleanupItemLine(t, item)}`)
      if (valuableItems.length > 8) {
        preview.push(fmt(t('section.riskMore'), { n: valuableItems.length - 8 }))
      }
      const valuableBytes = valuableItems.reduce(
        (sum, item) => sum + (Number.isFinite(item?.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      const reasonKeys = []
      for (const item of valuableItems) {
        const reason =
          typeof item?.valuableReason === 'string' && item.valuableReason !== ''
            ? item.valuableReason
            : item?.kind === 'bili-session'
              ? 'conversation-archive'
              : 'generic'
        if (!reasonKeys.includes(reason)) reasonKeys.push(reason)
      }
      const riskKey = {
        'conversation-archive': 'section.riskArchive',
        'conversation-archive-unverified': 'section.riskArchive',
        'conversation-attachment': 'section.riskAttachment',
        'conversation-projection': 'section.riskProjection',
        'conversation-projection-unverified': 'section.riskProjection',
        'conversation-spill': 'section.riskSpill',
        'conversation-spill-unverified': 'section.riskSpill',
      }
      const warnings = reasonKeys.map((reason) => `• ${t(riskKey[reason] ?? 'section.riskGeneric')}`)
      return [
        fmt(t('section.riskIntro'), {
          n: valuableItems.length,
          size: sizeText(valuableBytes) || '0 B',
          list: preview.join('\n'),
        }),
        warnings.join('\n'),
        '',
        t('section.riskClosing'),
      ].join('\n')
    }

    /**
     * Translation bound to the live locale. `apply()` replaces it with a
     * function that re-binds on every call, so a locale switch is picked up
     * even when the slot never forwards the `inject()` seat.
     */
    let liveTranslate = fallbackT

    /** The translator a slot component received, or the live-locale fallback. */
    function useTranslator(props) {
      return typeof props?.t === 'function' ? props.t : liveTranslate
    }

    /** Human byte size, empty when there is nothing to report. */
    function sizeText(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
      const units = ['B', 'KB', 'MB', 'GB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      const digits = unit === 0 || value >= 10 ? 0 : 1
      return `${value.toFixed(digits)} ${units[unit]}`
    }

    // ── safety period (browser preference) ─────────────────────────────────
    /** `value` is hours; `0` is the "off" stop. */
    const SAFE_STOPS = [
      { value: 0, label: (t) => t('section.safeOff') },
      { value: 0.5, label: () => '0.5h' },
      { value: 1, label: () => '1h' },
      { value: 3, label: () => '3h' },
      { value: 5, label: () => '5h' },
    ]

    function readSafeHours() {
      try {
        const raw = [SAFE_KEY, PREVIOUS_SAFE_KEY, LEGACY_SAFE_KEY]
          .map((key) => localStorage.getItem(key))
          .find((value) => value !== null && value.trim() !== '')
        if (raw === undefined) return DEFAULT_SAFE_HOURS
        const value = Number(raw)
        if (SAFE_STOPS.some((stop) => stop.value === value)) return value
      } catch {
        // A browser that refuses storage still gets the default.
      }
      return DEFAULT_SAFE_HOURS
    }

    function writeSafeHours(hours) {
      try {
        localStorage.setItem(SAFE_KEY, String(hours))
      } catch {
        // Best effort: the value is sent with every request anyway.
      }
    }

    /** `0h`, `0.5h`, … used inside hint sentences. */
    function windowText(hours) {
      return `${hours}h`
    }

    // ── pending scrub dialog state ─────────────────────────────────────────
    let pending = null
    let pendingSeq = 0
    const listeners = new Set()
    const publish = () => {
      for (const listener of [...listeners]) listener()
    }
    const openDialog = (next) => {
      pendingSeq += 1
      pending = { status: 'idle', report: null, error: '', sweep: null, token: pendingSeq, ...next }
      publish()
    }
    const patch = (fields) => {
      if (pending === null) return
      pending = { ...pending, ...fields }
      publish()
    }
    const settle = () => {
      pending = null
      publish()
    }
    function usePending() {
      const [value, setValue] = useState(pending)
      useEffect(() => {
        const listener = () => setValue(pending)
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }, [])
      return value
    }

    /** The Host context captured at mount (only used for read-only lookups). */
    let hostCtx = null

    // ── browser-local traces of one Session ────────────────────────────────
    /** Drop every string equal to the id from a persisted JSON value. */
    function scrub(value, id) {
      if (typeof value === 'string') return value === id ? undefined : value
      if (Array.isArray(value)) {
        return value
          .map((item) => scrub(item, id))
          .filter((item) => item !== undefined)
      }
      if (value !== null && typeof value === 'object') {
        const next = {}
        for (const [key, item] of Object.entries(value)) {
          if (item === id) continue
          const scrubbed = scrub(item, id)
          if (scrubbed !== undefined) next[key] = scrubbed
        }
        return next
      }
      return value
    }

    /** Remove the Session's draft, layout, order slot and selection. */
    function forgetLocal(id) {
      try {
        localStorage.removeItem(`dsh.conversation.${id}`)
        localStorage.removeItem(`dsh.sidebar-right.v1.${id}`)
        for (const key of ['dsh.workspace.view.v5', 'dsh.sessions.current']) {
          const raw = localStorage.getItem(key)
          if (raw === null) continue
          const next = scrub(JSON.parse(raw), id)
          if (next !== undefined) localStorage.setItem(key, JSON.stringify(next))
        }
      } catch {
        // Local storage is best effort: a browser that refuses it must not
        // block a Host-side deletion that already happened.
      }
    }

    /** The Session the main conversation view currently holds, if any. */
    function currentMainSessionId(ctx) {
      try {
        const sessions = ctx?.get?.('sessions')
        const snapshot = sessions?.list?.getSnapshot?.()
        const byId = snapshot?.byId
        if (byId === undefined || byId === null) return null
        for (const session of Object.values(byId)) {
          if (((session?.retainedBy?.mainView ?? 0)) > 0) return session.id ?? null
        }
      } catch {
        // The guard is best effort; the Host still refuses running sessions.
      }
      return null
    }

    // ── presentation ───────────────────────────────────────────────────────
    const backdrop = {
      position: 'fixed',
      inset: 0,
      zIndex: 2147483000,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'var(--dsr-backdrop, color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent))',
    }
    const card = {
      width: '400px',
      maxWidth: 'calc(100vw - 32px)',
      boxSizing: 'border-box',
      padding: '18px 18px 14px',
      borderRadius: '12px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-overlay)',
      color: 'var(--dsw-alias-label-primary)',
      boxShadow: 'var(--dsr-shadow, var(--dsw-alias-shadow-lv2, var(--dsw-shadow-lv2, none)))',
      font: 'inherit',
      fontSize: '13px',
      lineHeight: 1.6,
    }
    const titleStyle = { fontSize: '14px', fontWeight: 600, marginBottom: '8px' }
    const bodyStyle = {
      color: 'var(--dsw-alias-label-secondary)',
      whiteSpace: 'pre-wrap',
      maxHeight: '45vh',
      overflowY: 'auto',
      overflowWrap: 'anywhere',
    }
    const footerStyle = { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }
    const baseButton = {
      padding: '6px 14px',
      borderRadius: '8px',
      borderWidth: '1px',
      borderStyle: 'solid',
      font: 'inherit',
      cursor: 'pointer',
    }
    const dangerButton = { ...baseButton }
    const primaryButton = { ...baseButton }
    const segmentGroup = {
      display: 'inline-flex',
      gap: '2px',
      padding: '3px',
      borderRadius: '10px',
      background: 'var(--dsr-segment-bg, var(--dsw-alias-bg-layer-1, transparent))',
      border: '1px solid var(--dsr-border, var(--dsw-alias-border-l1, transparent))',
    }
    const segmentItem = {
      padding: '5px 16px',
      minWidth: '48px',
      borderRadius: '8px',
      border: 'none',
      font: 'inherit',
      fontSize: '13px',
      lineHeight: 1.3,
      cursor: 'pointer',
    }
    const sectionRoot = {
      display: 'grid',
      gap: '16px',
      maxWidth: '760px',
      padding: '4px 2px 24px',
      color: 'var(--dsw-alias-label-primary)',
      fontSize: '13px',
      lineHeight: 1.7,
    }
    const sectionTitleStyle = { fontSize: '16px', fontWeight: 600, margin: 0 }
    const muted = { color: 'var(--dsw-alias-label-secondary)', margin: 0 }
    const cardStyle = {
      display: 'grid',
      gap: '10px',
      padding: '14px 16px',
      borderRadius: '12px',
      border: '1px solid var(--dsr-card-border, var(--dsw-alias-border-l1, transparent))',
      background: 'var(--dsr-card-bg, var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, transparent)))',
    }
    const cardHeadStyle = { fontSize: '13px', fontWeight: 600 }
    const errorText = { color: 'var(--dsw-alias-state-error-primary)', margin: 0 }

    const STYLE_ID = 'dsh-scrub-kit-ui'

    /** Inject the small stylesheet that carries the theme hooks and motion language. */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      const css = `
@keyframes dsr-fade-in { from { opacity: 0 } to { opacity: 1 } }
@keyframes dsr-dialog-in { from { opacity: 0; transform: translateY(10px) scale(.97) } to { opacity: 1; transform: translateY(0) scale(1) } }
@keyframes dsr-surface-in { from { opacity: 0; transform: translateY(5px) } to { opacity: 1; transform: translateY(0) } }
@keyframes dsr-row-in { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: translateY(0) } }
.dsr-root, .dsr-dialog-card, .dsr-menu-item {
  --dsr-ease: cubic-bezier(.22, 1, .36, 1);
  --dsr-spring: cubic-bezier(.34, 1.32, .64, 1);
  --dsr-fast: .16s;
  --dsr-mid: .26s;
}
.dsr-card { transition: border-color var(--dsr-mid) var(--dsr-ease), box-shadow var(--dsr-mid) var(--dsr-ease), background-color var(--dsr-mid) var(--dsr-ease), transform var(--dsr-mid) var(--dsr-spring); animation: dsr-surface-in .34s var(--dsr-ease) both; }
.dsr-card:not(.dsr-dialog-card):hover { box-shadow: var(--dsr-card-hover-shadow, var(--dsw-alias-shadow-lv2, var(--dsw-shadow-lv2, none))); transform: translateY(-1px); }
.dsr-root button, .dsr-dialog-card button, .dsr-menu-item { transition: background-color .2s ease, border-color .2s ease, color .2s ease, opacity .16s ease, transform .24s var(--dsr-spring), box-shadow .24s var(--dsr-ease); }
.dsr-root button:disabled, .dsr-dialog-card button:disabled { cursor: default; opacity: .55; }
.dsr-btn { border-color: var(--dsr-button-border, var(--dsw-alias-border-l1, transparent)); background: var(--dsr-button-bg, transparent); color: var(--dsr-button-text, var(--dsw-alias-label-primary)); }
.dsr-btn:hover:not(:disabled) { border-color: var(--dsr-button-hover-border, var(--dsw-alias-border-l2, transparent)); transform: translateY(-1px); box-shadow: var(--dsr-button-hover-shadow, var(--dsw-alias-shadow-lv2, var(--dsw-shadow-lv2, none))); }
.dsr-btn:not(.dsr-primary):not(.dsr-danger):hover:not(:disabled) { background: var(--dsr-button-hover-bg, var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, transparent))); }
.dsr-btn:active:not(:disabled) { transform: translateY(0) scale(.975); box-shadow: none; }
.dsr-primary { border-color: transparent; background: var(--dsr-button-primary-bg, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary))); color: var(--dsr-button-primary-text, var(--dsw-alias-brand-text, var(--dsw-alias-label-primary-foreground))); }
.dsr-primary:hover:not(:disabled) { border-color: transparent; background: var(--dsr-button-primary-hover-bg, var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary))); }
.dsr-danger { border-color: transparent; background: var(--dsr-button-danger-bg, var(--dsw-alias-state-error-primary)); color: var(--dsr-button-danger-text, var(--dsw-alias-brand-text, var(--dsw-alias-label-primary-foreground))); }
.dsr-danger:hover:not(:disabled) { border-color: transparent; background: var(--dsr-button-danger-hover-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, var(--dsw-alias-label-primary))); }
.dsr-seg { background: transparent; color: var(--dsw-alias-label-secondary); }
.dsr-seg:hover:not(:disabled):not(.dsr-seg-active) { background: var(--dsr-segment-hover-bg, var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, transparent))); color: var(--dsw-alias-label-primary); }
.dsr-seg-active { background: var(--dsr-segment-active-bg, var(--dsw-alias-bg-layer-3, var(--dsw-alias-interactive-bg-active, transparent))); color: var(--dsw-alias-label-primary); font-weight: 500; }
.dsr-root button:focus-visible, .dsr-dialog-card button:focus-visible, .dsr-menu-item:focus-visible, .dsr-check:focus-visible { outline: 2px solid var(--dsr-focus, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))); outline-offset: 2px; }
.dsr-root input[type=checkbox] { flex: 0 0 auto; }
.dsr-check { appearance: none; -webkit-appearance: none; box-sizing: border-box; width: 15px; height: 15px; margin: 3px 0 0; position: relative; border: 1.5px solid var(--dsr-checkbox-border, var(--dsw-alias-border-l2, var(--dsw-alias-border-l1))); border-radius: 4px; background: var(--dsr-checkbox-bg, transparent); cursor: pointer; transition: background-color .2s ease, border-color .2s ease, box-shadow .24s var(--dsr-ease), transform .2s var(--dsr-spring), opacity .16s ease; }
.dsr-check:hover:not(:disabled) { border-color: var(--dsr-checkbox-hover-border, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary)) 18%, transparent); }
.dsr-check:active:not(:disabled) { transform: scale(.92); }
.dsr-check:checked { border-color: var(--dsr-checkbox-checked-border, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary))); background: var(--dsr-checkbox-checked-bg, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary))); }
.dsr-check:disabled { cursor: default; opacity: .55; }
.dsr-check::after { content: ''; position: absolute; left: 4px; top: 1.2px; width: 3.5px; height: 7px; border-style: solid; border-color: var(--dsr-checkbox-mark, var(--dsw-alias-brand-text, var(--dsw-alias-label-primary-foreground))); border-width: 0 1.5px 1.5px 0; opacity: 0; transform: rotate(45deg) scale(.4); transition: transform .2s var(--dsr-spring), opacity .14s ease; }
.dsr-check:checked::after { opacity: 1; transform: rotate(45deg) scale(1); }
.dsr-row { animation: dsr-row-in .28s var(--dsr-ease) both; transition: background-color .2s ease, border-color .2s ease; border-radius: 6px; }
.dsr-row:hover { background-color: var(--dsr-row-hover, var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, transparent))); }
.dsr-row-selected { background-color: var(--dsr-row-selected, var(--dsw-alias-appearance-selected-fill, var(--dsw-alias-bg-layer-3, transparent))); }
.dsr-backdrop { animation: dsr-fade-in .18s ease both; }
.dsr-dialog-card { animation: dsr-dialog-in .3s var(--dsr-ease) both; }
.dsr-progress { display: grid; gap: 6px; padding: 2px 0; }
.dsr-progress-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dsr-progress-percent { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); font-weight: 600; }
.dsr-progress-track { position: relative; height: 10px; border-radius: 4px; overflow: hidden; background: var(--dsr-progress-track-bg, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-overlay, transparent))); }
.dsr-progress-fill { position: relative; height: 100%; min-width: 0; border-radius: inherit; background: var(--dsr-progress-color, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary)))); will-change: width; }
.dsr-progress-meta { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 11px; color: var(--dsw-alias-label-secondary); min-width: 0; }
.dsr-progress-current { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; text-align: right; opacity: .8; }
@media (prefers-reduced-motion: reduce) {
  .dsr-root *, .dsr-dialog-card, .dsr-backdrop, .dsr-menu-item { animation: none !important; transition: none !important; }
}
`
      const existing = document.getElementById(STYLE_ID)
      if (existing !== null) {
        if (existing.textContent !== css) existing.textContent = css
        return
      }
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = css
      document.head.appendChild(style)
    }

    /**
     * Poll the Host's read-only progress route while an operation is active.
     * The bar only reports snapshots whose operation matches the running flow,
     * so an older scan/clean snapshot can never flash in the new operation.
     */
    function useProgressPolling(active, operation, slot) {
      const [progress, setProgress] = useState(null)
      useEffect(() => {
        if (!active) {
          setProgress(null)
          return undefined
        }
        setProgress(null)
        let alive = true
        let timer = null
        let controller = null
        const tick = async () => {
          controller = typeof AbortController === 'function' ? new AbortController() : null
          try {
            const response = await fetch(PROGRESS_ROUTE, {
              cache: 'no-store',
              signal: controller === null ? undefined : controller.signal,
            })
            const payload = await response.json().catch(() => null)
            if (!alive) return
            if (response.ok && payload?.ok === true) {
              const value = payload.value ?? {}
              const candidate = value[slot]
              if (
                candidate !== null &&
                typeof candidate === 'object' &&
                candidate.running === true &&
                candidate.operation === operation
              ) {
                setProgress(candidate)
              }
            }
          } catch {
            // A missing route before the Host reload simply retries on the next tick.
          } finally {
            if (alive) timer = setTimeout(tick, 250)
          }
        }
        void tick()
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
          if (controller !== null) controller.abort()
        }
      }, [active, operation, slot])
      if (!active || progress === null || progress.running !== true || progress.operation !== operation) return null
      return progress
    }

    /**
     * Ease the displayed percentage toward the Host's real percentage. The
     * value only ever approaches the real target (never runs ahead of it), so
     * stage boundaries are smoothed visually without inventing progress.
     */
    function useSmoothPercent(target) {
      const [value, setValue] = useState(0)
      const valueRef = useRef(0)
      useEffect(() => {
        const clamped = Math.max(0, Math.min(100, Number.isFinite(target) ? target : 0))
        const reduced =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches
        if (
          reduced ||
          typeof window === 'undefined' ||
          typeof window.requestAnimationFrame !== 'function' ||
          clamped <= valueRef.current
        ) {
          valueRef.current = clamped
          setValue(clamped)
          return undefined
        }
        let frame = null
        let last = 0
        const step = (now) => {
          if (last === 0) last = now
          const dt = Math.min(100, Math.max(1, now - last))
          last = now
          const gap = clamped - valueRef.current
          if (gap <= 0.05) {
            valueRef.current = clamped
            setValue(clamped)
            frame = null
            return
          }
          const next = valueRef.current + gap * (1 - Math.exp(-dt / 140))
          valueRef.current = next >= clamped ? clamped : next
          setValue(valueRef.current)
          frame = window.requestAnimationFrame(step)
        }
        frame = window.requestAnimationFrame(step)
        return () => {
          if (frame !== null && typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(frame)
          }
        }
      }, [target])
      return value
    }

    /** Real progress bar driven by Host stage/item/byte counters. */
    function ProgressBar(props) {
      const { t, operation } = props
      const state = props.progress !== null && typeof props.progress === 'object' ? props.progress : null
      const rawPercent = state === null ? 0 : Number(state.percent)
      const percent = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : 0
      const shownPercent = useSmoothPercent(percent)
      const displayPercent = Math.round(shownPercent)
      const realPercent = Math.round(percent)
      const stage = state === null || typeof state.stage !== 'string' ? '' : state.stage
      const stageKey = `progress.stage.${stage}`
      const stageLabel = stage === '' || t(stageKey) === stageKey ? t('progress.working') : t(stageKey)
      const title =
        operation === 'update' ? t('progress.update') : operation === 'clean' ? t('progress.cleaning') : t('progress.scanning')
      const processed = state === null || !Number.isFinite(state.processed) ? 0 : state.processed
      const total = state === null || !Number.isFinite(state.total) ? 0 : state.total
      const bytes = state === null || !Number.isFinite(state.bytes) ? 0 : state.bytes
      const bytesTotal = state === null || !Number.isFinite(state.bytesTotal) ? 0 : state.bytesTotal
      const detail = []
      if (total > 0) detail.push(fmt(t('progress.detail'), { processed, total }))
      if (bytesTotal > 0) {
        detail.push(
          fmt(t('progress.bytesTotal'), {
            size: sizeText(bytes) || '0 B',
            total: sizeText(bytesTotal) || '0 B',
          }),
        )
      } else if (bytes > 0) {
        detail.push(fmt(t('progress.bytes'), { size: sizeText(bytes) || '0 B' }))
      }
      return h(
        'div',
        { className: 'dsr-progress', role: 'group', 'aria-label': title },
        h(
          'div',
          { className: 'dsr-progress-head' },
          h('span', null, `${title} · ${stageLabel}`),
          h('span', { className: 'dsr-progress-percent' }, `${displayPercent}%`),
        ),
        h(
          'div',
          {
            className: 'dsr-progress-track',
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': realPercent,
            'aria-valuetext': `${realPercent}% ${stageLabel}`,
          },
          h('div', { className: 'dsr-progress-fill', style: { width: `${shownPercent}%` } }),
        ),
        h(
          'div',
          { className: 'dsr-progress-meta' },
          h('span', null, detail.length > 0 ? detail.join(' · ') : t('progress.waiting')),
        ),
      )
    }

    /** A pill segmented control: the host primitive when available, else local. */
    function Segmented(props) {
      const control = kitPart('SegmentedControl')
      if (control !== null) {
        return h(control, {
          id: props.id,
          label: props.label,
          value: String(props.value),
          options: props.options,
          onChange: props.onChange,
        })
      }
      return h(
        'div',
        { style: segmentGroup, role: 'tablist', 'aria-label': props.label },
        props.options.map((option) => {
          const selected = String(option.value) === String(props.value)
          return h(
            'button',
            {
              key: String(option.value),
              type: 'button',
              role: 'tab',
              'aria-selected': selected,
              className: selected ? 'dsr-seg dsr-seg-active' : 'dsr-seg',
              style: segmentItem,
              onClick: () => props.onChange(option.value),
            },
            option.label,
          )
        }),
      )
    }

    /** Build the result text from the Host payload plus sweep progress. */
    function summary(t, report, sweep) {
      const lines = []
      const sessions = Array.isArray(report.deleted) ? report.deleted : []
      const subagents = sessions.filter((entry) => entry.kind === 'subagent').length
      const sides = sessions.filter((entry) => entry.kind === 'side').length
      const orphanList = Array.isArray(report.orphansDeleted) ? report.orphansDeleted : []
      const orphanIds = new Set(
        orphanList.map((entry) => entry?.id).filter((id) => typeof id === 'string'),
      )
      const top = sessions.filter(
        (entry) => entry.kind !== 'subagent' && entry.kind !== 'side' && !orphanIds.has(entry.id),
      ).length
      lines.push(fmt(t('result.deleted'), { n: top }))
      if (subagents > 0) lines.push(fmt(t('result.subagents'), { n: subagents }))
      if (sides > 0) lines.push(fmt(t('result.side'), { n: sides }))
      if (Array.isArray(report.deletedTasks) && report.deletedTasks.length > 0) {
        lines.push(fmt(t('result.tasks'), { n: report.deletedTasks.length }))
      }
      if (Array.isArray(report.orphansDeleted) && report.orphansDeleted.length > 0) {
        lines.push(fmt(t('result.orphans'), { n: report.orphansDeleted.length }))
      }
      if (report.attachmentsDeferred !== true) {
        lines.push(t('result.sweepOff'))
      } else if (sweep === null || sweep === undefined) {
        lines.push(t('result.sweepPending'))
      } else if (sweep.running === true) {
        lines.push(fmt(t('result.sweepRunning'), { n: sweep.released ?? 0 }))
      } else {
        const failed = sweep.failed ?? 0
        const bytes = sizeText(sweep.bytes)
        lines.push(
          fmt(t('result.sweepDone'), {
            released: sweep.released ?? 0,
            bytes: bytes === '' ? '' : fmt(t('result.bytes'), { size: bytes }),
            kept: sweep.kept ?? 0,
            failed: failed > 0 ? fmt(t('result.sweepFailedSuffix'), { n: failed }) : '',
            cache: cacheStateText(t, sweep),
          }),
        )
        if (typeof sweep.error === 'string' && sweep.error !== '') {
          lines.push(t('result.sweepError'))
        }
        if ((sweep.thirdPartyRemoved ?? 0) > 0) {
          lines.push(
            fmt(t('result.thirdParty'), {
              n: sweep.thirdPartyRemoved,
              size: sizeText(sweep.thirdPartyBytes) || '0 B',
            }),
          )
        }
      }
      const notices = noticeTexts(t, report.notices)
      if (notices.length === 0 && Array.isArray(report.warnings) && report.warnings.length > 0) {
        notices.push(t('notice.generic'))
      }
      if (notices.length > 0) {
        lines.push('', fmt(t('result.warnings'), { n: notices.length }), ...notices)
      }
      return lines.join('\n')
    }

    /** Ask the Host to scrub the Session, then drop browser-local traces. */
    async function confirmScrub(t, target) {
      const token = target?.token
      if (pending === null || pending.status === 'running' || pending.token !== token) return
      patch({ status: 'running', error: '', requestedAt: Date.now() })
      const controller = new AbortController()
      const timer = setTimeout(() => {
        controller.abort()
      }, 60000)
      try {
        const response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: target.sessionId,
            currentSessionId: target.currentSessionId ?? null,
            safeHours: readSafeHours(),
          }),
          signal: controller.signal,
        })
        const payload = await response.json().catch(() => null)
        if (pending === null || pending.token !== token || pending.status !== 'running') return
        if (!response.ok || payload?.ok !== true) {
          const code = payload?.error?.code ?? 'unknown'
          patch({
            status: 'idle',
            error: friendlyErrorText(t, code, 'err.unknown'),
          })
          return
        }
        const value = payload.value ?? {}
        for (const id of Array.isArray(value.removedIds) ? value.removedIds : [target.sessionId]) forgetLocal(id)
        patch({ status: 'idle', report: value })
      } catch (error) {
        if (pending === null || pending.token !== token || pending.status !== 'running') return
        const aborted = error instanceof Error && error.name === 'AbortError'
        patch({
          status: 'idle',
          error: aborted
            ? t('err.timeout')
            : t('err.network'),
        })
      } finally {
        clearTimeout(timer)
      }
    }

    /** The `shell.overlay` entry: nothing unless a scrub is pending. */
    function ScrubDialog(props) {
      const t = useTranslator(props)
      const state = usePending()
      const busy = state !== null && state.status === 'running'
      useEffect(() => {
        if (state === null) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape' && state.status !== 'running') settle()
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
        }
      }, [state === null, state?.status])
      const report = state === null ? null : state.report
      // Poll the Host's sweep progress while the dialog stays open.
      useEffect(() => {
        if (report === null || report === undefined || report.attachmentsDeferred !== true) return undefined
        let alive = true
        let attempts = 0
        let timer = null
        const tick = async () => {
          attempts += 1
          try {
            const response = await fetch(STATUS_ROUTE, { cache: 'no-store' })
            const data = await response.json().catch(() => null)
            if (!alive) return
            if (data !== null && typeof data === 'object') {
              // Ignore a sweep that belongs to an earlier scrub.
              const requestedAt = typeof state.requestedAt === 'number' ? state.requestedAt : 0
              const startedAt = typeof data.startedAt === 'number' ? data.startedAt : 0
              if (startedAt >= requestedAt - 2000) {
                patch({ sweep: data })
                if (data.running !== true) return
              }
            }
          } catch {
            // A network hiccup must not stop the dialog from updating.
          }
          if (alive && attempts < 80) timer = setTimeout(tick, 1200)
        }
        timer = setTimeout(tick, 600)
        return () => {
          alive = false
          if (timer !== null) clearTimeout(timer)
        }
      }, [report, state === null ? 0 : state.requestedAt])
      if (state === null) return null
      const finished = state.report !== null || state.error !== ''
      const title = state.displayTitle !== undefined && state.displayTitle !== '' ? state.displayTitle : null
      const message =
        state.error !== ''
          ? state.error
          : state.report !== null
            ? summary(t, state.report, state.sweep)
            : title === null
              ? t('dialog.confirmAnon')
              : fmt(t('dialog.confirm'), { title })
      return h(
        'div',
        {
          style: backdrop,
          className: 'dsr-backdrop',
          onClick: () => {
            if (!busy) settle()
          },
        },
        h(
          'div',
          {
            style: card,
            className: 'dsr-card dsr-dialog-card',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('dialog.title'),
            onClick: (event) => {
              event.stopPropagation()
            },
          },
          h('div', { style: titleStyle }, state.report !== null ? t('dialog.titleDone') : t('dialog.title')),
          h('div', { style: bodyStyle }, message),
          h(
            'div',
            { style: footerStyle },
            h(
            'button',
            { type: 'button', className: 'dsr-btn', style: baseButton, disabled: busy, onClick: settle },
              finished ? t('action.close') : t('action.cancel'),
            ),
            !finished
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsr-btn dsr-danger',
                    style: dangerButton,
                    disabled: busy,
                    onClick: () => {
                      confirmScrub(t, state)
                    },
                  },
                  busy ? t('action.deleting') : t('action.delete'),
                )
              : null,
          ),
        ),
      )
    }

    /** Result line for one manual scan. */
    function scanReport(t, report) {
      const released = report.released ?? 0
      const kept = report.kept ?? 0
      const failed = report.failed ?? 0
      const cache = report.removedCache ?? 0
      const spill = report.removedSpill ?? 0
      const imageCache = report.cacheState
      const thirdParty = report.thirdPartyRemoved ?? 0
      if (
        released === 0 &&
        failed === 0 &&
        cache === 0 &&
        spill === 0 &&
        thirdParty === 0 &&
        imageCache !== 'cleared' &&
        imageCache !== 'failed'
      ) {
        return t('section.scanNothing')
      }
      const size = sizeText(report.bytes)
      const text = fmt(t('section.scanDone'), {
        released,
        bytes: size === '' ? '' : fmt(t('result.bytes'), { size }),
        kept,
        failed: failed > 0 ? fmt(t('result.sweepFailedSuffix'), { n: failed }) : '',
        cache,
        spill,
        cacheState: cacheStateText(t, report),
      })
      if (thirdParty === 0) return text
      return text + fmt(t('section.scanThirdParty'), { n: thirdParty, size: sizeText(report.thirdPartyBytes) || size })
    }

    /**
     * Manual scan-first cleanup for per-file update download residue. It lives
     * inside the same tools card as SettingsSection's scan panel, follows the
     * same scan → select → confirm → clean flow, and shares the safety period.
     */
    function UpdateCleanupPanel(props) {
      const t = useTranslator(props)
      const hours = typeof props.safetyHours === 'number' ? props.safetyHours : readSafeHours()
      const [phase, setPhase] = useState('idle')
      const [scanState, setScanState] = useState(null)
      const [items, setItems] = useState([])
      const [selected, setSelected] = useState([])
      const [message, setMessage] = useState('')
      const [errorMessage, setErrorMessage] = useState('')
      const [confirm, setConfirm] = useState(null)
      const busy = phase === 'scanning' || phase === 'cleaning'
      const progress = useProgressPolling(busy, 'update', 'update')
      const aliveRef = useRef(true)
      const abortRef = useRef(null)
      const selectedKeySet = new Set(selected)
      const locked = (item) => item?.safetyProtected === true
      const actionableItems = items.filter((item) => !locked(item))
      const protectedItems = items.filter((item) => locked(item))
      const hasItems = actionableItems.length > 0
      const selectedItems = actionableItems.filter((item) => selectedKeySet.has(item.key))
      const selectedBytes = selectedItems.reduce(
        (sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      const totalBytes = actionableItems.reduce(
        (sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      const selectedCount = selectedItems.length
      const allSelected = actionableItems.length > 0 && actionableItems.every((item) => selectedKeySet.has(item.key))

      useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
          abortRef.current?.abort()
        }
      }, [])

      useEffect(() => {
        if (confirm === null) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) setConfirm(null)
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
        }
      }, [confirm === null, busy])

      const scan = async () => {
        if (busy) return
        setPhase('scanning')
        setScanState(null)
        setItems([])
        setSelected([])
        setMessage('')
        setErrorMessage('')
        setConfirm(null)
        const controller = new AbortController()
        abortRef.current = controller
        const timer = setTimeout(() => controller.abort(), 120000)
        try {
          const response = await fetch(UPDATE_SCAN_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ safeHours: hours }),
            signal: controller.signal,
          })
          const payload = await response.json().catch(() => null)
          if (!aliveRef.current) return
          if (!response.ok || payload?.ok !== true) {
            const code = payload?.error?.code ?? 'unknown'
            setPhase('idle')
            setErrorMessage(
              code === 'scan-running'
                ? t('section.scanBusy')
                : friendlyErrorText(t, code, 'section.updateCheckFailed'),
            )
            return
          }
          const value = payload.value ?? {}
          const nextItems = Array.isArray(value.items)
            ? value.items.filter(
                (item) => item !== null && typeof item === 'object' && typeof item.key === 'string',
              )
            : []
          setScanState(value)
          setItems(nextItems)
          setSelected(
            nextItems.filter((item) => item.defaultSelected === true && item.safetyProtected !== true).map((item) => item.key),
          )
          setPhase('scanned')
          const nextActionable = nextItems.filter((item) => item.safetyProtected !== true)
          if (nextItems.length === 0) {
            setMessage(t('section.updateNothing'))
          } else if (nextActionable.length === 0) {
            setMessage(
              fmt(t('section.updateFoundProtected'), {
                n: nextItems.length,
                size: sizeText(value.bytes ?? 0) || '0 B',
              }),
            )
          } else if (!nextActionable.some((item) => item.defaultSelected === true)) {
            setMessage(t('section.nothingDefaultSelected'))
          }
        } catch (error) {
          if (!aliveRef.current) return
          setPhase('idle')
          setErrorMessage(
            error instanceof Error && error.name === 'AbortError'
              ? t('err.timeout')
              : t('section.updateCheckFailed'),
          )
        } finally {
          clearTimeout(timer)
          if (abortRef.current === controller) abortRef.current = null
        }
      }

      const toggle = (key) => {
        if (busy) return
        const item = items.find((candidate) => candidate.key === key)
        if (item === undefined || locked(item)) return
        setSelected((current) =>
          current.includes(key) ? current.filter((value) => value !== key) : [...current, key],
        )
      }
      const selectAllItems = () => {
        if (busy) return
        setSelected(actionableItems.map((item) => item.key))
      }
      const clearSelection = () => {
        if (busy) return
        setSelected([])
      }
      const requestClean = () => {
        if (busy || selectedItems.length === 0) return
        setErrorMessage('')
        setMessage('')
        setConfirm({ items: selectedItems, bytes: selectedBytes })
      }

      const clean = async () => {
        if (busy || confirm === null || confirm.items.length === 0) return
        const keys = confirm.items.map((item) => item.key)
        setConfirm(null)
        setPhase('cleaning')
        setSelected([])
        setMessage('')
        setErrorMessage('')
        const controller = new AbortController()
        abortRef.current = controller
        const timer = setTimeout(() => controller.abort(), 600000)
        try {
          const response = await fetch(UPDATE_CLEAN_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ keys, safeHours: hours }),
            signal: controller.signal,
          })
          const payload = await response.json().catch(() => null)
          if (!aliveRef.current) return
          if (!response.ok || payload?.ok !== true) {
            const code = payload?.error?.code ?? 'unknown'
            setPhase('scanned')
            setErrorMessage(
              code === 'update-clean-running' || code === 'clean-running'
                ? t('section.updateBusy')
                : friendlyErrorText(t, code, 'section.updateError'),
            )
            return
          }
          const value = payload.value ?? {}
          const results = Array.isArray(value.results) ? value.results : []
          const gone = new Set()
          const protectedKeys = new Set()
          for (const entry of results) {
            if (entry?.state === 'removed' || entry?.state === 'missing') gone.add(entry.key)
            if (entry?.state === 'protected') protectedKeys.add(entry.key)
          }
          const remainingItems = items
            .filter((item) => !gone.has(item.key))
            .map((item) =>
              protectedKeys.has(item.key)
                ? { ...item, safetyProtected: true, defaultSelected: false }
                : item,
            )
          setItems(remainingItems)
          setSelected(
            remainingItems
              .filter((item) => item.defaultSelected === true && item.safetyProtected !== true)
              .map((item) => item.key),
          )
          setPhase('scanned')
          const cleared = value.cleared ?? 0
          const failed = value.failed ?? 0
          const skipped = value.skipped ?? 0
          setMessage(
            cleared === 0 && failed === 0 && skipped === 0
              ? t('section.updateNone')
              : fmt(t('section.cleanDone'), {
                  n: cleared,
                  size: sizeText(value.bytes ?? 0) || '0 B',
                  failed,
                  skipped,
                }),
          )
        } catch (error) {
          if (!aliveRef.current) return
          setPhase('scanned')
          setErrorMessage(
            error instanceof Error && error.name === 'AbortError'
              ? t('err.timeout')
              : t('section.updateError'),
          )
        } finally {
          clearTimeout(timer)
          if (abortRef.current === controller) abortRef.current = null
        }
      }

      const listStyle = {
        display: 'grid',
        maxHeight: '260px',
        overflowY: 'auto',
        borderTop: '1px solid var(--dsr-border, var(--dsw-alias-border-l1, transparent))',
        borderBottom: '1px solid var(--dsr-border, var(--dsw-alias-border-l1, transparent))',
      }
      const itemRow = {
        display: 'flex',
        alignItems: 'flex-start',
        gap: '8px',
        padding: '6px 2px',
        borderBottom: '1px solid var(--dsr-row-border, var(--dsw-alias-border-l1, transparent))',
        cursor: 'pointer',
      }
      const itemMain = { display: 'grid', gap: '2px', minWidth: 0, flex: 1 }
      const itemKind = {
        display: 'flex',
        gap: '6px',
        flexWrap: 'wrap',
        alignItems: 'center',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary)',
      }
      const itemOwner = { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' }
      const itemReason = { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }
      const itemName = { fontSize: '12px', overflowWrap: 'anywhere' }
      const itemSize = { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }
      const selectRow = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }
      const smallButton = { ...baseButton, padding: '3px 10px', fontSize: '12px' }
      const primaryLabel =
        phase === 'scanning'
          ? t('section.updateScanning')
          : phase === 'cleaning'
            ? t('section.cleaning')
            : hasItems
              ? fmt(t('section.cleanActionCount'), { n: selectedCount })
              : scanState !== null
                ? t('section.rescan')
                : t('section.scanAction')

      let status = null
      if (errorMessage !== '') {
        status = h('span', { style: errorText, role: 'alert' }, errorMessage)
      } else if (message !== '') {
        status = h('span', { style: muted, role: 'status', 'aria-live': 'polite' }, message)
      } else if (phase === 'idle') {
        status = h('span', { style: muted, role: 'status', 'aria-live': 'polite' }, t('section.updateScanIdle'))
      } else if (phase === 'scanning') {
        status = h('span', { style: muted, role: 'status', 'aria-live': 'polite' }, t('section.updateScanning'))
      } else if (phase === 'cleaning') {
        status = h('span', { style: muted, role: 'status', 'aria-live': 'polite' }, t('section.cleaning'))
      }

      const roots = Array.isArray(scanState?.roots) ? scanState.roots : []
      const location = roots
        .map((entry) => entry?.path)
        .filter((value) => typeof value === 'string' && value !== '')
        .join(', ')

      return h(
        'div',
        { style: { display: 'grid', gap: '10px' } },
        h('p', { style: muted }, t('section.updateDesc')),
        location === ''
          ? null
          : h('p', { style: { ...muted, fontSize: '12px', overflowWrap: 'anywhere' } }, fmt(t('section.updateLocation'), { path: location })),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h(
            'button',
            {
              type: 'button',
              className: hasItems && selectedCount > 0 ? 'dsr-btn dsr-danger' : 'dsr-btn dsr-primary',
              style: hasItems && selectedCount > 0 ? dangerButton : primaryButton,
              disabled: busy || (hasItems && selectedCount === 0),
              onClick: hasItems ? requestClean : scan,
            },
            primaryLabel,
          ),
          hasItems && scanState !== null && !busy
            ? h('button', { type: 'button', className: 'dsr-btn', style: baseButton, onClick: scan }, t('section.rescan'))
            : null,
          status,
        ),
        busy ? h(ProgressBar, { t, operation: 'update', progress }) : null,
        hasItems
          ? h(
              'div',
              { style: { display: 'grid', gap: '6px' } },
              h(
                'div',
                { style: selectRow },
                h(
                  'button',
                  { type: 'button', className: 'dsr-btn', style: smallButton, disabled: busy || allSelected, onClick: selectAllItems },
                  t('section.selectAll'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dsr-btn', style: smallButton, disabled: busy || selectedCount === 0, onClick: clearSelection },
                  t('section.selectNone'),
                ),
                h(
                  'span',
                  { style: { ...muted, fontSize: '12px', marginLeft: 'auto' } },
                  fmt(t('section.scanSummary'), {
                    n: actionableItems.length,
                    size: sizeText(totalBytes) || '0 B',
                    m: selectedCount,
                    sizeSelected: sizeText(selectedBytes) || '0 B',
                  }),
                ),
              ),
              h(
                'div',
                { style: listStyle, role: 'group', 'aria-label': t('section.updateTitle') },
                ...actionableItems.map((item, index) =>
                  h(
                    'label',
                    {
                      key: item.key,
                      className: selectedKeySet.has(item.key) ? 'dsr-row dsr-row-selected' : 'dsr-row',
                      style: { ...itemRow, animationDelay: `${Math.min(index, 14) * 16}ms` },
                    },
                    h('input', {
                      type: 'checkbox',
                      className: 'dsr-check',
                      checked: selectedKeySet.has(item.key),
                      disabled: busy,
                      'aria-label': fmt(t('section.selectItem'), { name: String(item.name ?? '') }),
                      onChange: () => toggle(item.key),
                    }),
                    h(
                      'span',
                      { style: itemMain },
                      h(
                        'span',
                        { style: itemKind },
                        h('span', null, cleanupKindLabel(t, item)),
                      ),
                      h('span', { style: itemName }, String(item.name ?? item.relativePath ?? '')),
                      h('span', { style: itemOwner }, cleanupItemOwner(t, item)),
                    ),
                    h('span', { style: itemSize }, sizeText(item.sizeBytes) || '0 B'),
                  ),
                ),
              ),
            )
          : null,
        protectedItems.length > 0
          ? h(
              'p',
              { style: { ...muted, fontSize: '12px' }, role: 'status' },
              fmt(t('section.updateFoundProtected'), {
                n: protectedItems.length,
                size: sizeText(protectedItems.reduce((sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0), 0)) || '0 B',
              }),
            )
          : null,
        confirm === null
          ? null
          : h(
              'div',
              {
                style: backdrop,
                className: 'dsr-backdrop',
                onClick: () => {
                  if (!busy) setConfirm(null)
                },
              },
              h(
                'div',
                {
                  style: card,
                  className: 'dsr-card dsr-dialog-card',
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': t('section.confirmTitle'),
                  onClick: (event) => {
                    event.stopPropagation()
                  },
                },
                h('div', { style: titleStyle }, t('section.confirmTitle')),
                h('div', { style: bodyStyle }, confirmText(t, confirm)),
                h(
                  'div',
                  { style: footerStyle },
                  h(
                    'button',
                    { type: 'button', className: 'dsr-btn', style: baseButton, disabled: busy, onClick: () => setConfirm(null) },
                    t('action.cancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsr-btn dsr-danger',
                      style: dangerButton,
                      disabled: busy,
                      onClick: () => void clean(),
                    },
                    busy ? t('section.cleaning') : t('section.cleanAction'),
                  ),
                ),
              ),
            ),
      )
    }

    /**
     * The `settings.section` entry: the safety period plus a manual scan-first
     * cleanup flow. The list starts empty; scanning is read-only and only the
     * selected candidates are removed after a confirmation dialog.
     */
    function SettingsSection(props) {
      const t = useTranslator(props)
      const [hours, setHours] = useState(readSafeHours)
      const [categories, setCategories] = useState(() => [...SCAN_CATEGORIES])
      const [phase, setPhase] = useState('idle')
      const [items, setItems] = useState([])
      const [selected, setSelected] = useState([])
      const [report, setReport] = useState(null)
      const [message, setMessage] = useState('')
      const [errorMessage, setErrorMessage] = useState('')
      const [confirm, setConfirm] = useState(null)
      const [mode, setMode] = useState('scan')

      const busy = phase === 'scanning' || phase === 'cleaning'
      const maintenanceProgress = useProgressPolling(
        busy,
        phase === 'cleaning' ? 'clean' : 'scan',
        'maintenance',
      )
      const selectedKeySet = new Set(selected)
      const locked = (item) => item?.safetyProtected === true
      // Safety-protected items are kept by the Host but are not "cleanable
      // leftovers". Hide them from the actionable list entirely instead of
      // showing a wall of disabled checkboxes; only a compact count remains.
      const actionableItems = items.filter((item) => !locked(item))
      const protectedItems = items.filter((item) => locked(item))
      const hasItems = actionableItems.length > 0
      const selectedItems = actionableItems.filter((item) => selectedKeySet.has(item.key))
      const selectedBytes = selectedItems.reduce(
        (sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      const totalBytes = actionableItems.reduce(
        (sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      const protectedBytes = protectedItems.reduce(
        (sum, item) => sum + (Number.isFinite(item.sizeBytes) ? item.sizeBytes : 0),
        0,
      )
      // The Host's policy decides what starts ticked: ordinary garbage outside
      // the safety window and retention floor. “Select all” then covers the rest.
      const allSelected = actionableItems.length > 0 && actionableItems.every((item) => selectedKeySet.has(item.key))

      const resetList = () => {
        setPhase('idle')
        setItems([])
        setSelected([])
        setReport(null)
        setMessage('')
        setErrorMessage('')
        setConfirm(null)
      }

      const toggleCategory = (id) => {
        if (busy) return
        setCategories((current) =>
          current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
        )
        // The previous report covered a different set of categories.
        resetList()
      }

      const choose = (value) => {
        if (busy) return
        const next = Number(value)
        setHours(next)
        writeSafeHours(next)
        // The safety window changed for every artifact class; drop the stale list.
        resetList()
      }

      const scan = async () => {
        if (busy) return
        if (categories.length === 0) {
          setErrorMessage(t('err.empty-categories'))
          return
        }
        setPhase('scanning')
        setItems([])
        setSelected([])
        setReport(null)
        setMessage('')
        setErrorMessage('')
        setConfirm(null)
        const controller = new AbortController()
        const timer = setTimeout(() => {
          controller.abort()
        }, 120000)
        try {
          const response = await fetch(SCAN_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ safeHours: hours, categories }),
            signal: controller.signal,
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok !== true) {
            const code = payload?.error?.code ?? 'unknown'
            setPhase('idle')
            setErrorMessage(
              code === 'scan-running'
                ? t('section.scanBusy')
                : code === 'home-unknown'
                  ? t('section.scanNoHome')
                  : friendlyErrorText(t, code, 'section.scanFailedGeneric'),
            )
            return
          }
          const value = payload.value ?? {}
          const nextItems = Array.isArray(value.items)
            ? value.items.filter(
                (item) => item !== null && typeof item === 'object' && typeof item.key === 'string',
              )
            : []
          setReport(value)
          setItems(nextItems)
          setSelected(
            nextItems.filter((item) => item.defaultSelected === true && item.safetyProtected !== true).map((item) => item.key),
          )
          setPhase('scanned')
          const nextActionable = nextItems.filter((item) => item.safetyProtected !== true)
          if (nextItems.length === 0) {
            setMessage(t('section.scanEmpty'))
          } else if (nextActionable.length === 0) {
            setMessage(t('section.allProtected'))
          } else if (!nextActionable.some((item) => item.defaultSelected === true)) {
            setMessage(t('section.nothingDefaultSelected'))
          }
        } catch (error) {
          setPhase('idle')
          setErrorMessage(
            error instanceof Error && error.name === 'AbortError'
              ? t('err.timeout')
              : t('section.scanFailedGeneric'),
          )
        } finally {
          clearTimeout(timer)
        }
      }

      const toggle = (key) => {
        if (busy) return
        const item = items.find((candidate) => candidate.key === key)
        if (item === undefined || locked(item)) return
        setSelected((current) =>
          current.includes(key) ? current.filter((value) => value !== key) : [...current, key],
        )
      }
      const selectAllItems = () => {
        if (busy) return
        // "Select all" covers every visible candidate, including useful files.
        // Selecting those is allowed, but the first confirmation still leads to
        // the specific risk warning; nothing is deleted without the second one.
        setSelected(actionableItems.map((item) => item.key))
      }
      const clearSelection = () => {
        if (busy) return
        setSelected([])
      }
      const requestClean = () => {
        if (busy || selectedItems.length === 0) return
        setErrorMessage('')
        setMessage('')
        setConfirm({ items: selectedItems, bytes: selectedBytes, stage: 'confirm' })
      }

      /** First confirmation: ordinary cleanup proceeds, valuable files need a second warning. */
      const proceedFromConfirm = () => {
        if (busy || confirm === null || confirm.stage !== 'confirm') return
        if (confirm.items.some(isValuableItem)) {
          setConfirm({ ...confirm, stage: 'risk' })
          return
        }
        void clean(confirm)
      }

      const clean = async (request) => {
        if (busy || request === null || request.items.length === 0) return
        const keys = request.items.map((item) => item.key)
        // The extra acknowledgement is sent only from the risk dialog. The Host
        // independently rescans and refuses valuable selections without it.
        const acknowledgeValuable = request.items.some(isValuableItem)
        setConfirm(null)
        setPhase('cleaning')
        setSelected([])
        setMessage('')
        setErrorMessage('')
        const controller = new AbortController()
        const timer = setTimeout(() => {
          controller.abort()
        }, 600000)
        try {
          const response = await fetch(CLEAN_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ keys, safeHours: hours, acknowledgeValuable, categories }),
            signal: controller.signal,
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok !== true) {
            const code = payload?.error?.code ?? 'unknown'
            setPhase('scanned')
            setErrorMessage(
              code === 'scan-running'
                ? t('section.cleanBusy')
                : code === 'empty-selection'
                  ? t('section.cleanNothing')
                  : code === 'valuable-confirmation-required'
                    ? t('err.valuable-confirmation-required')
                  : friendlyErrorText(t, code, 'section.cleanFailedGeneric'),
            )
            return
          }
          const value = payload.value ?? {}
          const results = Array.isArray(value.results) ? value.results : []
          const gone = new Set()
          for (const entry of results) {
            if (entry?.state === 'removed' || entry?.state === 'missing') {
              gone.add(entry.key)
            }
          }
          const remainingItems = items.filter((item) => !gone.has(item.key))
          setItems(remainingItems)
          setSelected(
            remainingItems
              .filter((item) => item.defaultSelected === true && item.safetyProtected !== true)
              .map((item) => item.key),
          )
          setPhase('scanned')
          const remaining = remainingItems.length
          if ((value.removed ?? 0) === 0 && remaining === 0) {
            setMessage(t('section.scanEmpty'))
          } else {
            setMessage(
              fmt(t('section.cleanDone'), {
                n: value.removed ?? 0,
                size: sizeText(value.bytes ?? 0) || '0 B',
                failed: value.failed ?? 0,
                skipped: value.skipped ?? 0,
              }),
            )
          }
        } catch (error) {
          setPhase('scanned')
          setErrorMessage(
            error instanceof Error && error.name === 'AbortError'
              ? t('err.timeout')
              : t('section.cleanFailedGeneric'),
          )
        } finally {
          clearTimeout(timer)
        }
      }

      useEffect(() => {
        if (confirm === null) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) setConfirm(null)
        }
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
        }
      }, [confirm === null, busy])

      const options = SAFE_STOPS.map((stop) => ({ value: String(stop.value), label: stop.label(t) }))
      const hint = hours === 0 ? t('section.safeHintOff') : fmt(t('section.safeHintOn'), { window: windowText(hours) })

      let status = null
      if (phase === 'scanning') {
        status = h('div', { style: muted, role: 'status', 'aria-live': 'polite' }, t('section.scanRunning'))
      } else if (phase === 'cleaning') {
        status = h('div', { style: muted, role: 'status', 'aria-live': 'polite' }, t('section.cleaning'))
      } else if (errorMessage !== '') {
        status = h('div', { style: errorText, role: 'alert' }, errorMessage)
      } else if (message !== '') {
        status = h('div', { style: muted, role: 'status', 'aria-live': 'polite' }, message)
      } else if (phase === 'idle') {
        status = h('div', { style: muted }, t('section.scanIdle'))
      }

      const listStyle = {
        display: 'grid',
        maxHeight: '260px',
        overflowY: 'auto',
        borderTop: '1px solid var(--dsr-border, var(--dsw-alias-border-l1, transparent))',
        borderBottom: '1px solid var(--dsr-border, var(--dsw-alias-border-l1, transparent))',
      }
      const itemRow = {
        display: 'flex',
        alignItems: 'flex-start',
        gap: '8px',
        padding: '6px 2px',
        borderBottom: '1px solid var(--dsr-row-border, var(--dsw-alias-border-l1, transparent))',
        cursor: 'pointer',
      }
      const itemMain = { display: 'grid', gap: '1px', minWidth: 0, flex: 1 }
      const itemKind = {
        display: 'flex',
        gap: '6px',
        flexWrap: 'wrap',
        alignItems: 'center',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary)',
      }
      const valuableBadge = {
        fontSize: '11px',
        fontWeight: 600,
        color: 'var(--dsr-valuable, var(--dsw-alias-state-warning-primary, #b45309))',
      }
      const lockedBadge = {
        fontSize: '11px',
        fontWeight: 600,
        color: 'var(--dsr-locked, var(--dsw-alias-label-secondary))',
      }
      const itemReason = { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }
      const itemName = { fontSize: '12px', overflowWrap: 'anywhere' }
      const itemOwner = { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', overflowWrap: 'anywhere' }
      const itemSize = { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }
      const selectRow = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }
      const smallButton = { ...baseButton, padding: '3px 10px', fontSize: '12px' }
      const selectedCount = selectedItems.length
      const reportNotices = report === null ? [] : noticeTexts(t, report.notices)
      if (
        report !== null &&
        reportNotices.length === 0 &&
        Array.isArray(report.notes) &&
        report.notes.length > 0
      ) {
        reportNotices.push(t('notice.generic'))
      }
      const primaryLabel =
        phase === 'scanning'
          ? t('section.scanRunning')
          : phase === 'cleaning'
            ? t('section.cleaning')
            : hasItems
              ? fmt(t('section.cleanActionCount'), { n: selectedCount })
              : report !== null
                ? t('section.rescan')
                : t('section.scanAction')

      return h(
        'div',
        { style: sectionRoot, className: 'dsr-root' },
        h(
          'header',
          { style: { display: 'grid', gap: '4px' } },
          h('h2', { style: sectionTitleStyle }, t('section.title')),
          h('p', { style: muted }, t('section.desc')),
        ),
        h(
          'section',
          { style: cardStyle, className: 'dsr-card' },
          h('div', { style: { display: 'grid', gap: '2px' } }, h('span', { style: cardHeadStyle }, t('section.safeTitle'))),
          h(Segmented, {
            id: 'dsh-scrub-kit-safe',
            label: t('section.safeTitle'),
            value: String(hours),
            options,
            onChange: choose,
          }),
          h('p', { style: { ...muted, fontSize: '12px' } }, hint),
        ),
        h(
          'section',
          { style: { ...cardStyle, gap: '10px' }, className: 'dsr-card' },
          h(
            'div',
            { style: { display: 'grid', gap: '6px' } },
            h('span', { style: cardHeadStyle }, t('section.modeTitle')),
            h(Segmented, {
              id: 'dsh-scrub-kit-mode',
              label: t('section.modeTitle'),
              value: mode,
              options: [
                { value: 'scan', label: t('section.scanTitle') },
                { value: 'update', label: t('section.updateTitle') },
              ],
              onChange: (value) => {
                if (!busy) setMode(value)
              },
            }),
          ),
          h(
            'div',
            { style: { display: mode === 'scan' ? 'grid' : 'none', gap: '10px' } },
            h('p', { style: muted }, t('section.scanDesc')),
          h(
            'div',
            { style: { display: 'grid', gap: '4px' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600 } }, t('section.categoryTitle')),
            h('span', { style: { ...muted, fontSize: '12px' } }, t('section.categoryDesc')),
            h(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '4px 12px',
                  marginTop: '2px',
                },
                role: 'group',
                'aria-label': t('section.categoryTitle'),
              },
              ...SCAN_CATEGORIES.map((id) =>
                h(
                  'label',
                  {
                    key: id,
                    style: { display: 'flex', alignItems: 'flex-start', gap: '7px', fontSize: '12px', cursor: busy ? 'default' : 'pointer' },
                  },
                  h('input', {
                    type: 'checkbox',
                    className: 'dsr-check',
                    checked: categories.includes(id),
                    disabled: busy,
                    onChange: () => toggleCategory(id),
                  }),
                  h('span', null, t(`category.${id}`)),
                ),
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                className: hasItems && selectedCount > 0 ? 'dsr-btn dsr-danger' : 'dsr-btn dsr-primary',
                style: hasItems && selectedCount > 0 ? dangerButton : primaryButton,
                disabled: busy || (hasItems && selectedCount === 0) || (!hasItems && categories.length === 0),
                onClick: hasItems ? requestClean : scan,
              },
              primaryLabel,
            ),
            // With a scan report and no actionable rows, the primary button
            // above is already "Scan again". Only offer a second rescan entry
            // while cleanup and rescanning are genuinely different actions.
            hasItems && report !== null && !busy
              ? h('button', { type: 'button', className: 'dsr-btn', style: baseButton, onClick: scan }, t('section.rescan'))
              : null,
          ),
          status,
          busy
            ? h(ProgressBar, {
                t,
                operation: phase === 'cleaning' ? 'clean' : 'scan',
                progress: maintenanceProgress,
              })
            : null,
          hasItems
            ? h(
                'div',
                { style: { display: 'grid', gap: '6px' } },
                h(
                  'div',
                  { style: selectRow },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsr-btn',
                      style: smallButton,
                      disabled: busy || allSelected,
                      onClick: selectAllItems,
                    },
                    t('section.selectAll'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsr-btn',
                      style: smallButton,
                      disabled: busy || selectedCount === 0,
                      onClick: clearSelection,
                    },
                    t('section.selectNone'),
                  ),
                  h(
                    'span',
                    { style: { ...muted, fontSize: '12px', marginLeft: 'auto' } },
                    fmt(t('section.scanSummary'), {
                      n: actionableItems.length,
                      size: sizeText(totalBytes) || '0 B',
                      m: selectedCount,
                      sizeSelected: sizeText(selectedBytes) || '0 B',
                    }),
                  ),
                ),
                h(
                  'div',
                  { style: listStyle, role: 'group', 'aria-label': t('section.scanTitle') },
                  ...actionableItems.map((item, index) => {
                    const itemLocked = locked(item)
                    const reasonKey =
                      isValuableItem(item) && typeof item?.valuableReason === 'string' && item.valuableReason !== ''
                        ? `valuable.${item.valuableReason}`
                        : ''
                    const reasonLabel = reasonKey === '' ? '' : t(reasonKey)
                    return h(
                      'label',
                      {
                        key: item.key,
                        className: selectedKeySet.has(item.key) ? 'dsr-row dsr-row-selected' : 'dsr-row',
                        style: {
                          ...itemRow,
                          animationDelay: `${Math.min(index, 14) * 16}ms`,
                          cursor: itemLocked ? 'not-allowed' : 'pointer',
                          opacity: itemLocked ? 0.78 : 1,
                        },
                      },
                      h('input', {
                        type: 'checkbox',
                        className: 'dsr-check',
                        checked: selectedKeySet.has(item.key),
                        disabled: busy || itemLocked,
                        'aria-label': fmt(t('section.selectItem'), { name: String(item.name ?? '') }),
                        onChange: () => toggle(item.key),
                      }),
                      h(
                        'span',
                        { style: itemMain },
                        h(
                          'span',
                          { style: itemKind },
                          h('span', null, cleanupKindLabel(t, item)),
                          itemLocked
                            ? h('span', { style: lockedBadge }, t('section.safetyBadge'))
                            : null,
                          isValuableItem(item)
                            ? h('span', { style: valuableBadge }, t('section.valuableBadge'))
                            : null,
                        ),
                        reasonLabel !== '' && reasonLabel !== reasonKey
                          ? h('span', { style: itemReason }, reasonLabel)
                          : null,
                        h('span', { style: itemName }, String(item.name ?? '')),
                        h('span', { style: itemOwner }, cleanupItemOwner(t, item)),
                      ),
                      h('span', { style: itemSize }, sizeText(item.sizeBytes) || '0 B'),
                    )
                  }),
                ),
              )
            : null,
          report !== null && protectedItems.length > 0
            ? h(
                'p',
                { style: { ...muted, fontSize: '12px' }, role: 'status' },
                fmt(t('section.protectedSummary'), {
                  n: protectedItems.length,
                  size: sizeText(protectedBytes) || '0 B',
                }),
              )
            : null,
          reportNotices.length > 0
            ? h(
                'p',
                { style: { ...muted, fontSize: '12px' }, role: 'status' },
                reportNotices.join('；'),
              )
            : null,
            ),
          h(
            'div',
            { style: { display: mode === 'update' ? 'grid' : 'none', gap: '10px' } },
            h(UpdateCleanupPanel, { key: String(hours), t, safetyHours: hours }),
          ),
        ),
        confirm === null
          ? null
          : ((dialog) => h(
              'div',
              {
                style: backdrop,
                className: 'dsr-backdrop',
                onClick: () => {
                  if (!busy) setConfirm(null)
                },
              },
              h(
                'div',
                {
                  style: card,
                  className: 'dsr-card dsr-dialog-card',
                  role: dialog.risk ? 'alertdialog' : 'dialog',
                  'aria-modal': 'true',
                  'aria-label': t(dialog.risk ? 'section.riskTitle' : 'section.confirmTitle'),
                  onClick: (event) => {
                    event.stopPropagation()
                  },
                },
                h(
                  'div',
                  {
                    style: dialog.risk
                      ? { ...titleStyle, color: 'var(--dsr-risk, var(--dsw-alias-state-error-primary, #c62828))' }
                      : titleStyle,
                  },
                  t(dialog.risk ? 'section.riskTitle' : 'section.confirmTitle'),
                ),
                h(
                  'div',
                  { style: bodyStyle },
                  dialog.risk ? riskConfirmText(t, dialog) : confirmText(t, dialog),
                ),
                h(
                  'div',
                  { style: footerStyle },
                  h(
                    'button',
                    { type: 'button', className: 'dsr-btn', style: baseButton, disabled: busy, onClick: () => setConfirm(null) },
                    t('action.cancel'),
                  ),
                  dialog.risk
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dsr-btn',
                          style: baseButton,
                          disabled: busy,
                          onClick: () => setConfirm({ ...dialog, stage: 'confirm' }),
                        },
                        t('section.riskBack'),
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsr-btn dsr-danger',
                      style: dangerButton,
                      disabled: busy,
                      onClick: dialog.risk ? () => void clean(dialog) : proceedFromConfirm,
                    },
                    busy
                      ? t('section.cleaning')
                      : dialog.risk
                        ? t('section.riskConfirmAction')
                        : dialog.items.some(isValuableItem)
                          ? t('section.riskContinue')
                          : t('section.cleanAction'),
                  ),
                ),
              ),
            ))({ ...confirm, risk: confirm.stage === 'risk' }),
      )
    }

    /** Trash glyph shared by the menu row. */
    function TrashIcon(props) {
      const edge = typeof props?.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V5h6v2' }),
        h('path', { d: 'M6 7l1 13h10l1-13' }),
        h('path', { d: 'M10 11v6M14 11v6' }),
      )
    }

    /**
     * Navigation glyph for the settings section: the same trash-can-plus-X
     * mark as icon.svg. It uses the same 24-unit box, stroke weight and the
     * shell's size prop as the other section icons, so it sits at the same
     * optical and rendered size.
     */
    function ScrubIcon(props) {
      const edge = typeof props?.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M2 5.75h17.5' }),
        h('path', { d: 'M7.6 5.75V3.25h6.25v2.5' }),
        h('path', { d: 'M5.1 5.75l1.25 15h8.75l1.25-15' }),
        h('path', { d: 'M8.9 10.1v6.9M12.6 10.1v6.9' }),
        h('path', { d: 'M19.5 17l2.5 2.5M22 17l-2.5 2.5' }),
      )
    }

    const menuItemStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      width: '100%',
      boxSizing: 'border-box',
      padding: '6px 10px',
      border: 'none',
      borderRadius: '6px',
      background: 'transparent',
      color: 'var(--dsr-menu-danger, var(--dsw-alias-state-error-primary, currentColor))',
      font: 'inherit',
      fontSize: '13px',
      textAlign: 'left',
      cursor: 'pointer',
    }
    const menuItemHover = {
      background: 'var(--dsr-menu-hover, var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-3, transparent)))',
    }

    /**
     * One Session row action. The 0.3.0 client owns the menu surface and hands
     * each entry `{ sessionId, displayTitle }` plus `useMenuOpenState` through
     * the slot's hook face, so dismissal stays the owner's business.
     */
    function ScrubKitMenuItem(props) {
      const t = useTranslator(props)
      const [hover, setHover] = useState(false)
      let dismiss = null
      try {
        dismiss = typeof props?.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
      } catch {
        dismiss = null
      }
      const closeMenu = () => {
        try {
          if (typeof dismiss === 'function') dismiss()
          else if (dismiss !== null && typeof dismiss.close === 'function') dismiss.close()
        } catch {
          // Dismissal is cosmetic: the dialog still opens underneath.
        }
      }
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: 'dsr-menu-item',
          style: hover ? { ...menuItemStyle, ...menuItemHover } : menuItemStyle,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          onClick: () => {
            closeMenu()
            openDialog({
              sessionId: props?.sessionId,
              displayTitle: props?.displayTitle,
              currentSessionId: currentMainSessionId(hostCtx),
            })
          },
        },
        h('span', { style: { display: 'inline-flex', flex: '0 0 auto' }, 'aria-hidden': true }, h(TrashIcon, { size: 14 })),
        h(
          'span',
          { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } },
          t('menu.delete'),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        hostCtx = ctx
        ensureStyles()
        try {
          ctx.locale.register(NS, 'zh', zh)
          ctx.locale.register(NS, 'en', en)
        } catch {
          // A locale registry that refuses duplicates still leaves the bound
          // dictionary from the first registration usable.
        }
        const translate = () => {
          try {
            const bound = ctx.locale.bind(NS)
            return typeof bound === 'function' ? bound : fallbackT
          } catch {
            return fallbackT
          }
        }
        const localeProps = () => ({ t: translate() })
        liveTranslate = (key) => translate()(key)

        /**
         * Claim one slot. A registration can throw (duplicate id, a slot whose
         * option shape moved); that must never take the other three down with
         * it, so every claim is isolated and degrades to a no-op disposer.
         */
        const claim = (slot, options, component) => {
          try {
            ctx.slots.inject(slot, () => {
              try {
                return ctx.slots.register(options, component)
              } catch (error) {
                console.warn(`[dsh-scrub-kit] ${slot} registration failed`, error)
                return () => {}
              }
            })
          } catch (error) {
            console.warn(`[dsh-scrub-kit] ${slot} inject failed`, error)
          }
        }

        // Settings page: the safety period and one manual scan.
        claim(
          'settings.section',
          {
            name: 'settings.section',
            id: SECTION_ID,
            order: 500,
            label: () => translate()('section.title'),
            locale: NS,
            inject: localeProps,
          },
          SettingsSection,
        )
        claim('settings.section.icon', { name: 'settings.section.icon', id: SECTION_ID, locale: NS }, (props) =>
          h(ScrubIcon, { size: props?.size }),
        )

        // Session row menu: `contextMenus` no longer exists in the 0.3.0 client,
        // this slot is the supported replacement for external menu rows.
        claim(
          'sidebar.workspaces.session.menu.item',
          {
            name: 'sidebar.workspaces.session.menu.item',
            id: MENU_ID,
            order: 950,
            label: () => translate()('menu.delete'),
            locale: NS,
            inject: localeProps,
          },
          ScrubKitMenuItem,
        )

        // Confirmation dialog with background reclaim progress.
        claim(
          'shell.overlay',
          { name: 'shell.overlay', id: DIALOG_ID, locale: NS, inject: localeProps },
          ScrubDialog,
        )
      },
    }
  },
})

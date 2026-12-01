# 开发交接

给接手开发的人（或新的 AI 窗口）看。用户说明在 [README](../README.md)，版本变化在 [CHANGELOG](../CHANGELOG.md)，模块边界在 [ARCHITECTURE](ARCHITECTURE.md)，剧情状态实际提示词在 [RP_EVENTS_PROMPT](RP_EVENTS_PROMPT.md)。本文只写现状与约定，历史过程查 Git。

## 1. 接手约定

- 当前版本 **1.46.0**，分支 `main`，远端 `hey8v0/SillyTavern-BakemonoMemory`。先看 `git status` / `git log`，不要从旧对话推断现状。
- 源码就在本仓库。任务工作区、酒馆安装目录都不是源码；不要默认同步本机酒馆、调用模型。
- 不覆盖用户未提交的修改，不强推。提交与推送以当次授权为准。
- **用户的测试方式**：用户在手机上的酒馆里更新插件来实测，所以每完成一批改动，经用户同意后发布一个小版本并推送（见第 8 节）。一次一批，便于定位问题。
- 与用户沟通用中文；说明改了什么时写用户能看懂的话，技术细节放在提交信息和本文里。
- Node 24，无打包、无运行时依赖。离线 DOM 测试依赖 linkedom / css-tree，原生浏览器测试依赖 Playwright，均不装进仓库（见第 6 节）。

## 2. 仓库结构

| 路径 | 内容 |
|---|---|
| `manifest.json` | 扩展清单与版本号 |
| `index.js` | 启动、SillyTavern 生命周期适配、模块装配；前向依赖用惰性回调 |
| `settings.html` | 工作台全部页面的静态结构 |
| `style.css` | 全部样式（约 1.2 万行，见第 7 节） |
| `src/` | 按 config / core / facts / features / memory / summary / vector / ui / shared / theme 分的模块；`rp-core/` 只剩给老聊天导入用的只读重放 |
| `tests/*.test.mjs` | `node --test` 全量回归（约 450 项） |
| `tests/offline/` | 需 linkedom 的离线 DOM 检查 |
| `tests/browser/` | 需 Playwright 的原生浏览器检查 |
| `scripts/ui-harness/` | 模拟酒馆页面 + 样式分析工具（第 6、7 节） |
| `docs/` | 本文、架构、剧情事实设计（`FACT_CARDS_DESIGN.md`） |

## 3. 产品与数据边界

- 记忆分四层：情景（剧情摘要 → 阶段总结 → 多次总结）、语义（剧情事实卡片，按阶段整理）、检索（向量）、反思（整理时写的主线/伏笔/弧线）。旧 chronicle 仍服务摘要来源核对，不能删除。
- 剧情事实不在每一轮抽取：每攒够 `settings.everySummaries` 条新剧情摘要整理一次，聊天空闲 `idleMinutes` 后把不够一批的也整理掉。进度按摘要记：`facts.integrated` 是 {摘要 hash: 读过的文本版本（保存摘要的 `contentHash`，回复里的块按内容哈希）}，`facts-controller` 的 `pendingSummaries` 取不在其中或版本变了的摘要（补写旧楼层、改过的摘要会重新排进去并在材料里标“补写/改过”，来源失效的摘要按 `getSummaryStatus` 跳过，最新一楼跳过，队列里/待确认里的 `sourceHashes` 不重复）；`lastIntegratedFloor` 只是“整理到哪”的展示和补写材料的参照。v1.34.1 之前的聊天没有 `integrated`：聊天加载完后由游标一次性补记。一批最多 20 条，落地后按同样的触发方式接着排下一批（手动的也接着排，`factsRemaining` 写在任务标签里；先审再用不接）；同一批材料（`metadata.factsBatch`）失败两次不再自动发。任务队列把 `facts_auto`/`facts_idle` 视为自动任务（来源变了静默作废，不暂停队列），指纹用 `factsController.sourceSignature`。空闲：`noteActivity` 只在收到/发出消息时记 `lastActivityAt` 并重设计时器；回到前台、刷新、切聊天走 `resume()`，按 `lastActivityAt` 判断够不够久（编排器 `activity: false`，`runChatSwitchFlow` 的 `resumeFacts` 钩子）。阶段总结不再是触发点。模型按名字整张重写卡片，没有 id 协议。变化语义（v1.35.0）：字段值字符串=替代、`null` 或 `【清除】`=清空、省略或空串=保持；现状字段（`currentStateFields`）里带 `hearsayMarker`（【声称】【猜测】【某某认为】【已推翻】）的值移到该类型的备注字段（`noteFieldOf`）并告警；`conflicts: [{name, field, says}]` 存进 `facts.conflicts`（open/accepted/dismissed，上限 40），页面“待裁决”里 `resolveConflict`，撤回那批整理连冲突一起删。实体匹配按 `kindGroup` 分组（person / relationship / place / item / thread+rule / note），同名跨组是不同卡；一个名字（含别名）对上同组两张卡时不改动、记一条 field 为“身份”的冲突。关键历史（v1.36.0）：`card.timeline`（`recordTransition`，上限 `timelineCap`=12）只记 `currentStateFields` 从一个值到另一个值的变化和“已结束”，由 `applyFactsUpdate` 的 diff 和 `resolveConflict` 采用时写入，撤回按 `entryId` 删；老卡由 `seedTimelines` 从 history 补一次（`facts.timelineVersion`）。注入行末尾带最近两次 `describeTimeline`，`cardForPrompt` 带“经过”三条；`selectRelevantCards` 对 retired 卡只按点名计分。“伏笔与约定”由 `isOpenThread` 的线索卡派生（`renderOpenThreads`），`reflection.threads` 只给没有线索卡的老聊天兜底，提示词不再要模型写 threads。协同召回（v1.38.0，`src/facts/recall.js`）：`vector-memory-service` 的 `getFactsKeywords(state, 最近对话)` 把被点名卡片的名字和别名并进召回关键词（`lastFactsKeywords` 供诊断，不经过“必须在最近对话里原样出现”的过滤，因为它们来自卡片）；`injection-service` 用 `recallText(lastHits)` 把召回文本并进剧情事实的“最近文本”，命中摘要点到的卡片随之注入。没有 Embedding 时没有召回，这部分不生效。时间顺序（v1.38.1）：卡片的 `asOf` 记每个现状字段和 `__status` 从哪一楼起成立（设置它的那批材料的起始楼层，`applyFactsUpdate` 的 `floorFrom`）；材料最后一楼早于它就不覆盖，旧值以 `past: true` 记进 `timeline`（显示“当时”，`storyOrder` 按楼层排序）。老卡没有 `asOf` 时由 `stateFloor` 从 history 推（`floorFrom`，或 `floorBefore + 1`）。卡片状态只由结果里的 `retired` / `revived` 改，被提到不再自动复活；`statusBy: 'user'` 的状态模型改不了，改成 field 为“恢复”/“结束”的冲突。控制器的 `selectBatch` 不让补写/改过（低于游标）的摘要和新摘要同批。分层注入（v1.40.0）：`renderFactsSection(facts, { scene, recent, recalled }, { budgetChars })`，`scene` 是最近两楼，`recent` 是最近 `recentFloors` 楼，`recalled` 是向量召回文本（传字符串时整段都算 scene，兼容旧调用）。分层：便签（`note`，永远完整）→ 当前局面（scene 点名的卡、固定的卡、两位在场人物之间的关系：完整字段加最近一次变化 `renderFactCardLine(card, { timeline: 1 })`）→ 其他相关（前几楼或召回点名的卡、一方在场的关系、在场人物参与的未了线索：`renderFactCardShort`）；其余未了线索只在“伏笔与约定”里列名字（最近的在前）。超预算时按固定顺序逐级降：相关的一行→名字、线索名单收到 5 条、在场的完整→一行、线索名单清空、相关的名字→不放、在场的一行→名字、固定的完整→一行、在场的名字→不放；便签不降，所以只剩便签和主线也超预算时 `plan.over` 为真。返回 `plan`（budget/used/full/short/named/dropped/over），控制器 `noteInjection` 记下最近一轮给剧情事实页的“这一轮注入”。预算：`injectionBudget(settings, contextTokens)`，自动时取上下文 × `budgetRatio`%（夹在 800–30000 字），读不到上下文按 4000；`index.js` 用命名空间导入 `script.js` 读 `getMaxContextTokens`（1.19）或 `getMaxContextSize`（更早），因为旧版酒馆没有这个导出时具名导入会让整个插件加载失败。设置版本 3：v1.40 之前存的固定 6000 迁成自动一次，其他数字保留为固定；`enabled` 的迁移判断改成 `version >= 2`，升版本号不会把用户关掉的剧情事实重新打开。整理提示词要求卡片只写现状、事件交给摘要；`cardTextLength` 超过 `compactLimit`（200 字）的卡在提示词里标“请精简”，另外最多带两张材料没点名的长卡一起精简。history 的变化条目（v1.39.1 起）只存变了的字段（`before`/`after`）和这次变了的撤回信息（`metaBefore` 里没变的别名、状态楼层、`statusBy`、`sourceStage` 会删掉），楼层改存 `floorsAdded`/`floorsDropped`；撤回对新旧两种写法都适用。来源与传闻（v1.39.0）：控制器把 `mentionFloors(card)`（这批来源摘要里提到这张卡的楼层，读摘要正文判断，含本次新加的别名）交给 `applyFactsUpdate`，写进 `card.floors`（上限 40）和这次变化的经过条目 `floors`（上限 8），撤回时按 `metaBefore.floors` 退回。`reportedSpeech(value, people)` 在现状字段没有【】标记时兜底：开头是“据说/听说/传闻…”→【传闻】，“可能/似乎/也许…”→【猜测】，已知人物（人物卡名字与别名，含本次结果里的）+“说/声称/自称…”→【声称】，+“以为/认为/怀疑…”→【某某认为】；“说服/说明/说话”等不算。`hearsayMarker` 多认【秘密】【推测】和【某某知道】。注入时只要有一行带【】就加一句说明。`factsRecallHints(facts, 最近对话)` 返回 `{ keywords, floors }`：对话里有回指词（答应、约定、还记得、那天…）时，给出线索卡（含已了结的）的 `floors`，点了人名就只取和他有关的；向量服务的 `getFactsHints` 把这些楼层的记录标 `factsHint`，`hybrid-retrieval` 在候选和打分里各算一个关键词命中（运行期字段 `lastFactsFloors`，已登记到 defaults 与 config-sync 的运行期字段表——新增运行期字段一定要登记，否则召回配置键变化，召回直接失效）。审阅草稿在 `applyDraft` 前用 `staleSources` 核对每条来源摘要的版本，不符就拒绝并写 `metadata.inputError`；草稿记 `factsRevision`，卡片在等待期间变过就照现状重算并在警告里说明。用户改过的字段受保护；每次整理一条 history，可撤回。v1.45.0–v1.45.1（做梦升级与三层联动）：① 动态前置深度与盲区补漏（`resolveFactsInjectDepth`，`settings.injectAutoDepth` 默认开，上限 `maxAutoInjectDepth`=30）：按 `lastIntegratedFloor` 之后实际发出的可见消息数（扣除 `is_system` 和 `sendTrim.skippedIds`）动态计算注入深度，把剧情事实精准插在已整理楼层与未整理摘要/对话分界处（外壳 `wrapFactsInjection` 标明“卡片截至第 N 楼”），顺着时间线接棒且不破坏前段缓存；`factsController.unconsolidatedSummaries` 只对所有来源楼层已被隐藏（`!isSentChatMessage`）且未被阶段总结覆盖、未由 generic 模式单独注入的盲区摘要提取 `### 近期隐藏楼层动态`，可见楼层（含 X 楼外只留摘要正则）一律不重复发送；② 整理选卡与全局名录（`buildFactsPrompt`）：材料同时点到两位人物时自动连带选入他们的 `relationship` 卡，控制器传 `directory: true` 附带未点名在场卡片的一行只读名录（`directoryRow`），输出支持 `merge: [{into, from}]` 可逆合并马甲/重复卡（`change.mergedFrom` 供撤回拆回，用户改过的卡转 `身份` 冲突）及 `reflection.tensions`（关键信息差，`null` 清空）；提示词禁止残留相对时间与当场瞬时动作；③ 场景触发词与一跳图谱召回（`card.triggers`、`triggersBy`，`src/facts/recall.js`）：卡片可带 2–8 个触发词（不参与同名合并），对话命中触发词时唤醒一行注入、扩展召回关键词与楼层提示，回指角色过往行为（`deedCue`）时经人物备注与物品/线索/设定的共享词项和共享楼层一跳桥接定位原楼层（`bridgeDeedFloors`）；④ 阶段深度整理（`settings.deepAuto` 默认开，`facts.deepDoneStages`，`buildDeepFactsPrompt`，任务触发 `facts_deep` / `facts_deep_manual`）：新存下阶段总结后（或点“深度整理”按钮）吃阶段总结 + 全量在场卡片（带 `最后提及` 楼层）做一次全局合卡、龙套退场、过期相对时间清理与反思更新；升级前的老聊天首次加载把已有 `stageSummaries` 一次性补进 `deepDoneStages`，不会对旧章节补发请求。设计与分批见 `docs/FACT_CARDS_DESIGN.md`。
- 剧情状态（rp-core）和表格（tables）在 v1.33.0 删除。老聊天的 `state.rpCore` 和 `state.tableDatabase` 数据保留、恢复包照常进出，只由剧情事实页的“导入”读取（`src/facts/migration.js` + `rp-core` 只读重放）。回复里旧的 `<rpEvents>` 块仍由 `rp-protocol-display.js` 在阅读区隐藏。

## 4. 代码入口

| 职责 | 入口 |
|---|---|
| 老剧情状态只读重放（导入用） | `src/rp-core/ledger.js`（`replayLedger`）、`domain.js`、`state-update.js`、`local-events.js`、`validation.js`、`clock.js`、`references.js`、`current-information.js`；`backup.js` 校验恢复包里的旧账本 |
| 全局设置/保存 | `src/core/*settings*`、`global-config-save.js`、`persistence.js` |
| 聊天恢复/备份 | `core/summary-recovery-journal.js`；`memory/backup-package.js`（含 `facts`、旧 `rpCore`/`tableDatabase`） |
| 摘要/召回 | `features/summary-*.js`、`vector-*.js`；`src/vector` |
| 本轮注入预览 | `features/overview-token-manifest.js`、`injection-preview.js`；只读当前配置；用 `ui/dialogs.js` 的面板 |
| 设置页保存 | `ui/page-settings.js`（保存栏、草稿、离开提醒）；离开提醒用 `dialogs.choose` |
| 弹窗 | `ui/dialogs.js`：`confirm(title, lines)` → Promise<boolean>、`choose({ title, choices })`、`open({ html, onReady })`；`index.js` 的 `confirmDanger` 和注入给各模块的 `confirm: confirmMessage` 都走它 |
| 摘要方式向导 | `features/summary-source-wizard.js`；映射在 `features/turn-trigger-policy.js` 的 `workflowForSummarySource` |
| 总结生成 | `features/summary-generation-ui.js`（卡片）、`summary-target-controller.js`（范围对话框）、`summary-generation-controller.js`（生成） |
| 页面切换 | `ui/workbench-navigation.js`（切页滚回顶部、离开确认） |
| 模型候选/选择 | `vector/provider-config.js`；`ui/model-picker.js` |
| 剧情事实（卡片 + 整理） | `src/facts/`（model 纯逻辑、parser、prompt、injection、scene-frame 零请求当前场景帧、evidence 深度整理原文证据切片）；`features/facts-controller.js`（阶段保存后入队、手动整理、结果写入、撤回）；`features/facts-ui.js`；设计见 `docs/FACT_CARDS_DESIGN.md` |

## 5. 不能破坏的约定

### 界面与操作（v1.8.8 起）

- **设置页只有一个保存入口**：顶部粘性保存栏。`page-settings.js` 的 `pages` 列出受管页面及字段正则；页面内不要再加“应用”按钮。少数开关即时生效（`immediateFields`）。
- **草稿与离开提醒**：受管页面的修改先存为草稿；切页或关闭时有未保存修改会弹“保存并继续 / 放弃修改 / 留在本页”（Esc = 留在本页）。`switchTab`/`close` 在需要询问时返回 Promise，调用方要 `await` 后再操作目标页（例：`focusSummaryRecord`）。
- 单选组算一项修改；向导自动填入的字段用 `data-bakemono-edit-group` 归入同一项。
- **摘要方式**：向导只填表单，由保存栏应用。来源与工作流、记忆策略、阶段材料、输出风格按 `workflowForSummarySource` 一起保存。插件内保存的摘要（独立/手动）必须配 generic 策略才会注入，“恢复默认搭配”用来修正旧的错误组合。注入开关、深度、角色只在注入页。
- **总结卡片**只有一个生成按钮；“生成一条 / 分批生成”在范围对话框里选，并按类型记住（`generationTargets[kind].batch`）。单条与分批生成函数会根据该选择互相转交。
- 页面名称只在顶部栏显示，页内不再放重复标题（只有帮助页保留简介）。不加装饰性编号和斜纹；例外是新样式里的场记板（见下一小节）。
- 主按钮统一用 `--bk-accent`；`#bakemono-workbench-root [hidden]` 强制隐藏，不要用 display 规则顶掉 `hidden`。
- 所有页面共用一个滚动容器，切页时回到顶部。

### 新样式：电影打板（v1.10.0 起，剧情状态先行）

用户确认的方向与效果图：https://claude.ai/artifact/6vbvJyvPG9x231jWekBs3u 。一次改一个页面，每页发一个小版本。

- **少框**：用户不喜欢卡片套卡片、一排排胶囊按钮。用细线分隔、文字和一条左侧细线表达层级（“变化”时间线是用户点名喜欢的写法）；筛选用一行文字目录（`人物 4 / 关系 2 / …`），不用胶囊。
- **排版**：标题用衬线（`--bk-display`），场次/楼层/时间码/小标签用等宽字体，小标签带英文（`SCENE`、`CAST`…）。空字段不显示。会花钱的操作标价签（`不花钱` / `+1 次请求`），不放在页面底部。
- **颜色只取主题变量**：剧情状态的 `--rp-*` 全部由 `--SmartThemeBodyColor`、`--bk-accent`/`--bakemono-theme-accent-strong`、`--bk-paper` 推出，所以跟随酒馆、夜、日、自定义都能用。剧情状态面板已从三条全局 `!important` 字号规则里排除（`:not([data-bakemono-panel="rp-state"])`），它有自己的字号。
- **主题**：外观页四个选项“跟随酒馆 / 场记板 · 夜 / 白板 · 日 / 自定义”，数据结构不变（夜/日是 `themeMode: 'custom'` + 内置预设 `bakemono-slate-night` / `bakemono-whiteboard-day`）。旧的暖纸预设未改动过的副本会被清掉，改过或正在用的保留为普通配置。**跟随酒馆时背景必须不透明**：`theme-controller.js` 把宿主的 `--SmartThemeBlurTintColor` 按文字明暗叠在实心底色上，写回插件根节点；宿主主题变化由 `watchHostTheme` 跟进：`<html>/<body>` 属性、`<head>` 里样式表的增删改、系统日夜切换（`prefers-color-scheme`，这种切换不改任何 DOM）、回到页面，另加插件打开期间每 2 秒一次的兜底检查；只有三个宿主颜色变量真的变了才重算。注意插件根节点自己也有 `data-bakemono-theme-mode` 属性，查询主题按钮要限定在 `.bakemono-memory-theme-mode` 里。
- **共享变量**（v1.11.0 起）：新样式页面用 `#bakemono-workbench-root` 上的 `--ns-*`（文字、细线、强调、提醒、衬线/等宽字体）。注入来源的六种颜色 `--ns-source-*` 是用 dataviz 校验脚本算过的低饱和配色（深色与浅色两套），根节点的 `data-bakemono-theme-appearance`（跟随酒馆时按文字明暗推断）决定用哪套。新页面优先用这些变量，剧情状态仍用自己的 `--rp-*`（也从 `--ns-ink` 推出）。字色：`--ns-ink` 是正文色，跟随酒馆时把宿主正文色按明暗向白/黑推 18%（很多酒馆主题正文偏灰），次要 88%、更淡 72%；本插件自己的日/夜/自定义主题不推。
- **首页**：一个细线分格的便当网格（状态 / 楼层覆盖 / 本轮注入 / 当前配置），电脑上注入与配置左右并排，两边用同一骨架（固定高度的大字区和 60px 的行）保证逐行对齐。楼层覆盖 = 全程分段条（`buildFloorReel`，按“阶段总结 / 只有摘要 / 未整理”合并成几段，缺口用短竖线，楼层再多也不变密）+ 最近 24 楼胶片。主按钮来自已有的 `getOverviewRecommendation`。
- **总结页**（v1.13.0）：一排三等分层级标签（剧情摘要 / 阶段总结 / 多次总结，`data-bakemono-preview-type`）同时决定上面的“下一步”和下面的列表；`summary-generation-ui.js` 的 `modeByLevel` 把“剧情摘要”对应到原来的补写旧聊天（批量表单仍是 `data-bakemono-owned-section="batch"`，只在这一层显示，并且默认收起：这一层的主按钮带 `data-bakemono-batch-toggle`、不带 `data-bakemono-action`，只负责展开/收起，开始任务用表单自己的按钮；设置中心的“去补写旧聊天”会直接展开）。列表是时间线：阶段/多次总结一章一个吸顶标题，剧情摘要按“收进哪一章 / 待整理”分组（`getSummaryGroup`，来自摘要来源图 `getSummaryStatus().coveredBy`）。每条摘要按提示词的 `➤ …【段名】` 分段显示，段名缩写取自“预览分段”设置；行首符号决定画法（`classifySummaryLine`：`-` 列表、`>` 台词、`[名]：` 标签行、`*…*` 旁白、`- [事件] (…)` + 缩进 `- 经过：` 事件）。操作只有展开后标题旁的 “⋯”（`summary-action-sheet.js`）：编辑（只对插件保存的摘要）、定位原文、删除（在单子里再确认，删除后 toast 可撤回，`restoreDeletedSummary`）。写在聊天正文里的摘要只能定位，不能在这里改。还没有单条“重新生成”。
- **待确认**（v1.14.0）：面板同时带 `bk-sum bk-rev`，直接复用总结页的层级标签、时间线、分段文档和编辑框样式。草稿按来源分组（`draftOrigin`：补写缺失摘要 / 旧正文补课 / 自动总结 / 手动生成），正文用总结页的 `describeSummary` / `createSummaryDocument` 画。草稿外面只有“保存”；编辑、重新总结、定位原文、丢弃在 “⋯” 里（`review-queue-events.js` 的 `openDraftActions`），重新总结和丢弃在单子里再确认，所以调用 `discardDraft(id, { confirmed: true })`。保存和丢弃后的 toast 可撤回（保存的撤回用 `undoLastCommit({ confirmed, expectedCommitId })`，之后又保存过就不撤）。任务和记录页的低频操作（移除任务、清理、撤回上次保存、清理记录）保留原来的确认框；“停止当前任务”新增确认。剧情状态的待确认只显示一行链接到剧情状态页。
- **摘要树**（v1.15.0）：面板带 `bk-sum bk-tree`。卷 > 章 > 剧情摘要三层，卷默认展开、可以收起（`closedVolumes`），章默认收起（`openChapters`），超过 12 条的列表先显示 12 条。一条已经列在某卷/某章里的内容，即使那一层需重建也只在那里出现（`listedInVolume` / `listedInChapter`），不会同时出现在“还没整理”里。顶部色条来自楼层索引：`coverageRuns` 把楼层按“收进卷 / 只收进章 / 只有剧情摘要 / 没有摘要”合并成段，“收进卷”用多次总结的 `summarySourceFloors`。每项的“打开 ›”走已有的 `data-bakemono-summary-focus`，跳转时同时切换总结页的层级；“去补写 ›”带 `data-bakemono-open-batch`，到总结页后直接展开补写表单。模拟页面可在 `?sum` 后于控制台执行 `(await import('/tree-fixture.js')).addTree()` 加三章一卷（其中一章来源已变化），再切到摘要树或总结页。
- **表格**（v1.16.0）：表格页和“自动记忆”共用 `turn-summary` 面板，表格部分是 `.bakemono-table-panel-card.bk-sum.bk-tbl-page`（旧的全局字号规则用 `:not(.bk-tbl-page *)` 排除）。每行默认按条目显示（第一栏当标题，其余每栏“栏名在上、内容在下”，超过 60 字的栏占满一行并折叠到 4 行），可切到横向表格视图；点“编辑”原地改一行（`tableUiState.editRow`），“⋯”里是栏目与规则（`editFields`）、只读、删除表格（单子里确认）。`saveEditedTableFromElement` 只写回屏幕上有输入框的部分（栏目编辑器、正在编辑的行、旧的整表网格），所以只读显示的表不会被清空行或栏目说明。本轮修改用 `describeOperation` 写成 +/~/−，更新会写出旧值 → 新值；应用不再弹确认，提示里可撤销（`undoLastTableOperation`）。设置（表格组、新建导入、填表提示词、撤销导出清空）是页面底部的一列可展开行，ID 与处理函数不变。
- **向量记忆**（v1.17.0）：面板是 `bk-sum bk-vec`，开关和设置行复用表格页的 `bk-tbl-switch` / `bk-tbl-set`（设置组 `<details name="bk-vec-set">` 一次只开一个，`vector-actions-controller.bind` 里补了不支持 `name` 的浏览器）。召回规则在 `src/vector/recall-plan.js`：一楼一组，`maxSummaryRecall` 和 `fullRecallCount` 分开计数，达到 `rerankThreshold` 且正文名额没满才带整段正文，否则带摘要；不再截断，只有 `recallSafetyChars`（默认 12000）一条放不下就整条不带（正文先退回摘要）。索引固定一楼一条（`indexMode`/`injectMode`/切片参数不再生效，保存时写成 message/tiered），楼层摘要和已存总结整条保存，只有嵌入输入按 `summaryMaxChars` 截取。“上次召回”由 `renderVectorRecall` 用 `lastRerankCandidates`（每组的去留和 `decisionReason`）、`lastHits`、`lastQueries`、`lastEmbeddingCandidates` 画出，`lastRecallAt` / `lastRecallQuery` 是运行期字段。
- **自动记忆**（v1.18.0）：`turn-summary` 面板里自动记忆的部分是 `.bakemono-turn-panel-card.bk-sum.bk-auto`（表格页时隐藏；旧的全局字号规则用 `:not(.bk-tbl-page *, .bk-auto *)` 排除）。“摘要 / 表格”两行由 `turn-summary-ui.js` 画出，选项写进两个隐藏的 select：`#bakemono-memory-turn-summary-source`（existing/inline/independent/manual，legacy 只显示）和 `#bakemono-memory-turn-table-mode`（inline/after/manual），所以改动和其他设置一样走底部保存栏。`readTurnSummaryFieldsFromUi` 在来源变化时调用 `applySummarySourceChoice` 并套用 `workflowForSummarySource` 的默认搭配，再用 `applyTableModeChoice`（`turn-trigger-policy.js`）换算成 `inlineGeneration.tableEnabled`、`tableDatabase.enabled`、`turnSummary.auto` / `processingMode`，不会产生旧版“只填表”组合；摘要“只手动”时表格不能选“回复后单独写”。原来的 `table-enabled`、`inline-table-enabled`、`turn-processing-mode` 输入框已删除，读取时缺失就保留原值。顶部和“最近几轮”读楼层索引（`getCurrentFloorMemoryIndex`）。
- **向量关键词**（v1.18.0）：模型改写多要一行 `KEYWORDS:`，`parseVectorQueryRewriteLines` 解析；`prepareVectorQueries` 只留最近对话里原样出现、且不在用户词表里的词（最多 6 个），存在运行期字段 `lastInferredKeywords`，召回时和用户词表合并参与关键词加分与候选。
- **保存栏**（v1.18.1）：`#bakemono-memory-page-savebar` 只在有未保存修改、正在保存或刚有结果时显示；保存成功显示“已保存”，2.5 秒后收起；失败时留着，好再点一次。保存核对（`global-config-save.js`）在约 10 秒内回读 5 次（0 / 0.6 / 1.6 / 3 / 5 秒，总超时 15 秒）；`savePage` 失败时抛出具体原因（设置文件没确认 / 聊天没保存 / 保存时设置又变了），由保存栏的提示显示。
- **颜色按意思分**（v1.19.0）：`#bakemono-workbench-root` 上有六个表示意思的颜色：`--ns-c-event`（发生的事）、`--ns-c-voice`（台词）、`--ns-c-people`（人物、地点、表格内容）、`--ns-c-thread`（没解开的线）、`--ns-c-wall`（第四面墙、插件自己的进度）、`--ns-c-done`（已保存），另有中性的 `--ns-c-plain`。每个都是一个固定色相和 `--ns-ink`（当前文字色）用 oklab 混出来的，所以深色主题上偏浅、浅色主题上偏深，跟随酒馆主题；跟随酒馆时 `--ns-c-voice` 用主题的 `--SmartThemeQuoteColor`。不再一页一个颜色，每页按意思混用；页面之间靠布局区分。
- **摘要排版**（v1.19.0）：`summarySectionKind(段名)` 把段分成 events / voice / elsewhere / threads / wall / people / plain，`.bk-sum-sec.is-<kind>` 决定颜色和排法（场记编号、收音浅底台词、副镜地点标签、暗线 ○/●、第四面墙虚线框）。没有“➤【段名】”也没有【☆『…』】头的摘要改用 `readLooseSummary` 读：【】/# /整行加粗当标题或段名，时间/地点/人物并进头部，“名称：内容”成标签行（名称能看出类型的单独成段），带引号的整行当台词，其余按原来的换行分段。总结、摘要树、待确认共用这一套。
- **自动总结**（v1.20.0）：`automation` 面板是 `bk-sum bk-auto bk-stage`，沿用自动记忆的行、开关和“点开选”的样式。“整理完怎么办”写进隐藏的 `#bakemono-memory-auto-mode`，由 `hub-automation-ui.js` 的 `renderAutomationForm` 画选项、`bindAutomation` 处理点击，所以走底部保存栏；“按条数 / 按字数”和对应的数字框按表单当前值切换。状态句仍来自 `stageAutomationStatus`，只有等待时改写成“再攒 N 条摘要就整理成下一章”。“最近整理”取最近 4 个阶段总结和阶段草稿，已保存的点了用 `data-bakemono-summary-focus` 跳到总结页。生成 API 在 v1.23.0 移成生成模型页自己的内容，本页只留一行链接。
- **入口页**（v1.21.0）：`data-hub` 和 `settings-hub` 面板是 `bk-sum bk-hub`。自动与数据的四格（`[data-hub-frame]`）由 `hub-automation-ui.js` 的 `renderHubPanels` 经 `setFrame` 填写：一句状态、一句次要说明、小进度条宽度和 `data-tone`（ok / wait / alert / off，对应 `--ns-c-done`、`--ns-c-event`、`--ns-alert`、淡色）。自动总结的“离下一章多远”由 `stageProgress` 算，两页共用。原来移进来的“记忆数据库”块（`data-bakemono-owned-section="database"`）和 `memory-records-ui.js` 已删除，改成页面里的一排数字（`#bakemono-memory-count-story` 等仍由 workbench-renderer 填）。设置中心是分组列表，每行 `data-hub-keys` 供顶上的“找设置”过滤。
- **少写说明**（v1.21.1，用户要求）：标题下面不再放换个说法重复标题的小字，分组标题下也不放一行介绍。只留三类：会多花请求（“+1 次请求”）、数字怎么填（“0 表示全部”）、会重建或覆盖的提醒。新页面照这个写。
- **记忆从哪来三页**（v1.22.0）：`settings`、`scan`、`archive` 面板都加了 `bk-sum bk-auto`，沿用自动记忆的状态区、行和设置列表。摘要方式的四个单选仍是 `name="bakemono-memory-summary-source"`，由 summary-source-wizard 填高级搭配，走底部保存栏；高级搭配状态写在 `#bakemono-memory-summary-source-adv`。楼层收纳不再是启动时移进来的块（删了 `data-bakemono-owned-section="archive"` 和对应插槽），直接写在 `archive` 面板里；`renderAutoHideRecentPanel` 画标题和楼层条，连续的隐藏 / 可见楼合并成一段（`flex-grow` 按楼数），隐藏按宿主的 `is_system` 或插件记录的隐藏楼判断；打开这一页时也会渲染。扫描页的识别结果每条一行：楼层、类型、摘要标题（有『…』时取标题）。
- **生成与注入三页**（v1.23.0）：`generation`、`prompts`、`injection` 面板同样是 `bk-sum bk-auto`。生成模型：接口来源改成两个单选 `name="bakemono-memory-api-provider"`（`configuration-service` 读选中的那个），选“自定义接口”才显示 `#bakemono-memory-custom-api-fields`；温度、最大输出长度、请求方式只对自定义接口生效，所以也放在里面。启动时移块的 `generation` 插槽已删。生成提示词：四份提示词各一行（`[data-bakemono-prompt]`，色点按意思：补课中性、补写琥珀、阶段青绿、多次紫），行里是开头一行和“默认 / 已修改”（和默认、通用默认都不同才算修改），点开才是编辑框，一次只开一份（`openPrompt`）。注入内容：标题“本轮注入 N 字”和顶栏同一个数（`renderInjectionContent` 的长度），分段条和图例用首页的来源名和 `--ns-source-*` 颜色；“记忆正文 · 只读”框去掉了，模板预览改用 `state.generatedMemory`。三页的“预设”行右侧写当前预设名（`data-bakemono-preset-value`）。
- **最后三页**（v1.24.0）：`appearance`、`config`、`maintenance` 面板是 `bk-sum bk-auto`。外观：顶部色卡是六个 `--ns-c-*` 在当前主题下的样子；四个主题按钮仍是 `.bakemono-memory-theme-mode [data-bakemono-theme-mode]`（`theme-controller` 另外写 `aria-checked`、标题和每个主题的三块色片：跟随酒馆读宿主变量，夜/日读内置预设，自定义读当前或用户自己存的主题）；自定义编辑器不再分“色板 / 质感 / JSON”三个标签，色板和质感直接排着，配置库、导入导出、恢复模板收进设置行。整套配置：不再是从摘要方式页移进来的块（删了 `data-bakemono-owned-section="config"` 和插槽），`#bakemono-memory-preset-select` 隐藏着，由 `renderConfigOverview` 画成单选行，点一行就设值并触发它原来的 change（会先确认）；上面的“通告单”由 `configSheet` 从当前设置算出，每行 `data-bakemono-nav` 跳到对应页。撤回与事务：`maintenance-ui` 重写了渲染，自动保存事务一行一条（仍带 `.bakemono-memory-auto-tx-item` 和 `data-transaction-id` 供回滚处理），最近记录是细线时间线，点的颜色按类型；备份与来源检查直接写在 `#bakemono-story-backup` 里（story-tools-ui 看到已有内容就不再插旧卡片）。生成提示词页的复制按钮改用 `data-bakemono-gen-prompt-copy`，因为提示词检查器已经用了 `data-bakemono-prompt-copy`。
- **提示词检查器**（v1.25.0）：面板是 `bk-sum bk-auto bk-insp`，默认“按来源”。顶部是上一轮 Token 总数、分段条和图例（来源用 `buildPromptSourceEntries` 算，任何看法下都画），虚线下一句剧情剪辑台占多少：`getPluginInjection`（index.js）给出插件注入的全文、每段的第一行（`markers`）和 `found(promptText)`（沿用首页的 `doesLastPromptMatchCurrentInjection`）。每个来源一个 `data-tone`（角色卡青绿、人设台词色、世界书紫、聊天蓝、扩展注入琥珀），条、图例、行首小方块同色；按消息时插件加的消息（含任一 marker）标琥珀并写“· 剧情剪辑台”，用户消息青绿、助手蓝。行里只有名称和 Token（用户要求不放开头预览），搜索时 Token 换成“N 处”。搜索、跳转、复制仍是原来的函数和 id，JS 用的 `.bakemono-memory-prompt-inspector-item / -item-toggle / -item-body` 类名保留，旧样式全部删掉重写。模拟页面加 `?prompt` 会造一条上一轮记录（带插件当时的注入）。
- **长聊天**（v1.25.1，用户反馈 2,000 多楼时在待确认点保存把 Termux 卡掉）：聊天文件每次保存都整份写回服务器，所以插件放进聊天文件的东西必须有上限。
  - 向量索引不再放在聊天文件里：`src/vector/sidecar.js` 把记录写成酒馆用户文件（`/api/files/upload`，文件名 `bakemono-vectors-<聊天哈希>.json`），聊天里只留 `vectorMemory.sidecar = { signature, count, parts }`。v1.25.3 起按楼层每 200 楼一个文件（`SIDECAR_FLOORS`，文件名末尾带段号），只重写签名变了的段，所以新回复只重写最新一段；签名与记录顺序无关，1.25.1 的单文件指针仍能读；`serializeVectorMemory` 在签名一致时输出空的 records。索引建好 2 秒后写文件（`scheduleSidecarSave`），写失败就照旧留在聊天里；`markVectorIndexDirty`（打开 / 切换聊天和每次消息变化都会调用）也会排一次，所以旧聊天里的向量不必等索引刷新就会搬出去（v1.25.2）。打开聊天时 `whenRecordsReady` 先读文件（建索引、召回、标记待刷新前都会等它），读不到就标记需要重建。清空索引时删掉指针。
  - 剧情状态三处平方级增长：① 每条事实的 `change` 以前存整个前后实体（人物的全部临时状态），现在 `compactChange` 只存变了的字段、列表里只存增删改的项，旧账本在下一次提取时压缩一次（`compactChanges` 标记）；② 每接受一条候选都完整重放两次账本，现在 `createReplayCache` 在只追加的情况下接着上次结果算，`service.extractionReplay` 把它跨回复保留（先核对它读过的每楼来源戳，有变化或有撤回就整段重放）；③ 读来源时每次都把整段聊天逐字规范化，现在 `readChatSource({ light: true })` 用按文本缓存的版本号，只有需要定位证据的那一楼才读全文。`decideSingleCandidate` 改为写时复制，不再每条候选复制整本账。
  - 剧情状态只保留最近 `RP_DETAIL_FLOORS`（300）楼的明细，每多 100 楼把更早的折进起点（`foldLedger`：起点投影、已结束的临时状态丢掉、说法和推测保留并把楼层抬到新起点，`baseline.startFloor` 记原起点，变化页写一句“之前的变化已经并入起点”）。折进起点的楼层之后再改不会影响状态。
  - 测量（`tests/long-chat.test.mjs` 之外用临时脚本）：每回复 4 个事件，第 120 次回复的处理时间 3.2 秒 → 约 0.06 秒，账本每回复 48.8 KB 且越来越大 → 约 12 KB 且只保留 300 楼；1,100 条 1536 维向量约 9.8 MB 不再进聊天文件。
- **向量批量建索引**（v1.25.7，用户反馈换 Embedding-8B 重建后十分钟还在“正在建索引”）：以前每段文字单独请求、一个接一个，2,000 多楼（摘要 + 正文约 4,000 段）要半小时以上，而且记录要全部算完才写入，标题一直是“正在建索引…”。现在 `performIndexBuild` 先收集所有文字，查本次复用、运行缓存和 IndexedDB 缓存，剩下的由 `embedMissing` 每 16 段（不超过 24,000 字）一次发给接口（`input` 为数组，按返回行的 `index` 对应）；接口返回行数不对或拒绝数组时，本次会话里对这个接口改回逐条请求。每批回来先核对聊天和向量配置没变，才写缓存。进度在 `indexRun.progress`（`getVectorIndexProgress`），向量页标题显示“正在建索引：已算 / 总段数”。
- **写聊天文件的闸门**（v1.28.1，用户重进酒馆后整个聊天被写空）：酒馆切换聊天时先把角色设成新的、清空 `chat`、`chat_metadata = {}`，读完文件才发 `CHAT_CHANGED`；“重新载入当前聊天”会清空 `chat` 但保留旧的元数据对象。这段空档里任何保存都会把空聊天写进文件。另外酒馆的 `saveChatConditional` 一律先等 ≥100 ms（`waitUntilCondition` 的第一次检查在 100 ms 后），再保存“那一刻”的当前聊天，调用时检查过也没用。所以：
  - `src/core/chat-ready.js` 的 `createChatGate`：`CHAT_CHANGED`（`init` 里最先注册）记下“聊天 id + 元数据对象”，之后只有两者都对得上、而且加载时有消息的聊天没变成 0 条，才算可写。integrity 只做佐证（1.13 才有，1.12 没有，不能只靠它）。元数据被换成同 integrity 的副本（`updateChatMetadata`）仍算同一个聊天。
  - `index.js` 里 `saveChatConditional` / `saveMetadataDebounced` / `hideChatMessageRange` 都是自己的包装，所有模块注入的都是它们，不要再从酒馆直接导入这三个。单人聊天：等 `isChatSaving` 结束，同步再查一次闸门，直接调用酒馆的 `saveChat()`（它在第一个 await 之前就取好内容）。群聊只能走酒馆的 `saveChatConditional`（`saveGroupChat` 没导出），仍有那 100 ms。延迟的元数据保存记下 `token()`，触发时 `sameAs` 不对就丢弃。
  - 没就绪时 `ensureState` 返回一个临时状态（`resolveChatStateSlot` / `detachedChatState`），不往元数据里写；`saveState` 返回 `not-ready`；编排器、恢复前台、崩溃恢复、启动流程都跳过，等 `CHAT_CHANGED`。
  - 验收脚本思路：临时酒馆（`--dataRoot` 指到临时目录、单独端口），把 `/api/chats/get` 延迟 2.5 秒，切换角色或 `reloadCurrentChat()` 的同时 `dispatchEvent(new Event('focus'))`，比较聊天文件的消息数和服务端日志里的 “does not have integrity”。
- **原文改动只提示，不作废**（v1.28.0，用户明确要求：正文常会小改，不要硬性要求重建）：`resolveSummaryGraph` 的每个结果过一遍 `soften`，来源改了、楼删了、换了回复、来源记录丢了、下层摘要改过，都变成 `{ valid: true, drift: true, reason }`，照常注入、照常覆盖它的楼；界面用灰字写“原文有改动：…”，摘要树筛选叫“原文改过”。只有读不了的数据仍判无效：循环引用、超深、未知格式、两条记录共用旧身份（`hard`）。来源记录找不到时先用记录里的楼层号再比一次原文（`locateInput`），一样就完全正常（用户的分支聊天第二天整树“第 2 楼已删除或来源缺失”就是这种）。被标记的总结只要有一份新的、没改动的同类总结覆盖了它的全部楼层，就判 `replaced`（无效，显示“已有新版本”），避免新旧两份一起注入。不要再把改动做成作废。
- **填表里的剧情时间**（v1.27.4，反复提示“随正文填表未应用：setStoryClock：日期无效”）：以前时间写得不规范就整批填表作废。现在 `normalizeTableClock` 认得“1889年10月15日 夜晚”“2024.10.15”“…T23:45”（日期后面的部分并进 label），公历里没有的日子、没年份的、架空历法都原样存成 label；没有日期锚点的 `relativeDays` 变成“又过了 N 天”。`prepareTableOperations` 里时钟出任何错都只记一条 warning（草稿页能看到），表格照常写入。不要再让时钟错误抛出到整批。
- **美化主题盖掉填色按钮**（v1.27.3，“寰宇独奏”美化）：有的美化用带好几个 id 的选择器给所有 `.menu_button` 刷底色，权重比插件高，按钮变成美化的深底、字却按强调色选了深色。填色按钮的 `background` 和 `color` 现在都带 `!important`（`tests/contrast.test.mjs` 检查），它们的变体（`.is-quiet`、`[aria-expanded]`）也要带，否则会被基础规则的 `!important` 压住。
- **防崩溃备份的空间**（v1.27.3）：`summary-recovery-journal` 每个聊天在浏览器 localStorage（整个酒馆共用约 5 MB）里留一份，要等下次打开那个聊天才删。放不下时先删掉其他聊天留下的备份再试（存储需提供 `keys()`，`index.js` 的包装已加）。仍放不下只提示一次，说明总结已存进酒馆。
- **重开酒馆后总结失效**（v1.27.2，900 楼的聊天第二天打开，提示未总结并从头自动做阶段总结）：酒馆会给没有 `swipe_id` 的回复（没有备选开场白的开场白、/sendas、导入的楼层）在显示时补上 `swipe_id: 0`，来源核对把 `''` 和 `'0'` 当成不同变体，整条阶段总结判失效，底下的楼又算成未总结。现在 `summary-provenance.sameVariant` 把两者当成同一变体，旧式链接（`checkLegacyRef`）和 `captureSources` 的精确匹配也试一遍不带 `swipe_id` 的写法（`swipeSpellings`）。`messageRevision` 的公式不能改，改了所有已存记录都会失效。另外自动总结只取 `getUnsummarizedStoryBlocks({ newOnly: true })`：已保存的阶段 / 多次总结用过的楼（即使来源失效）不再自动重做，失效的只在总结页标出来，由用户手动重建。
- **填色按钮的字色**（v1.27.1，用户反馈某些酒馆主题下“生成阶段总结”上的字看不见）：跟随酒馆时强调色是引用色混正文色，有的主题推出来和纸色一样深，按钮上的纸色字就没了。现在 `theme-controller.applyAppearanceTheme` 最后调 `fitFilledButtons`：量出实际的纸色、正文色、强调色、警示色（`src/theme/contrast.js`，计算值可能是 `color(srgb …)`，`parseCssColor` 两种都认），强调色和纸色对比不到 3:1 就往正文色推并写进 `--bakemono-theme-accent-strong`（`--ns-accent` 和剧情状态的 `--rp-accent` 都从它来），再按亮度给 `--ns-on-accent` / `--ns-on-alert` 选白色或近黑。所有填色按钮的字写成 `color: var(--ns-on-accent, var(--ns-surface))`，新加填色按钮也照这样写。酒馆换主题时 `syncHostTheme` 会重新算。
- **弹窗**（v1.27.0）：插件不再用浏览器的 `confirm()`。所有确认、离开提醒、生成面板、注入预览都是 `ui/dialogs.js` 的 `<dialog class="bk-dlg">`：手机上从底部弹出，700px 以上居中；工作台开着时挂在 `#bakemono-workbench-root` 里，关着时挂在 `<body>` 上的 `#bakemono-dialog-host`，并从工作台复制 `--ns-*` 颜色变量（新增要用的变量记得加进 `colourTokens`）。样式选择器写成 `:is(#bakemono-workbench-root, #bakemono-dialog-host) …`，两处都带一个 id 的优先级。**`confirmDanger` 现在返回 Promise，每一处都必须 `await`**，所在的函数随之变成 async，用到这些函数返回值的地方也要 await（`tests/dialogs.test.mjs` 会扫源码拦住漏掉的）。按钮文字由标题开头的动词推出（“删除…”→删除），删除、清空、覆盖、恢复默认、导入这类用红色。
- **生成面板**（v1.27.0）：`summary-target-controller.promptGenerationTargetSelection` 把以前的范围弹窗、缺口确认和材料确认合成一个面板。生成控制器传入 `describe(config)`，面板按当前选择实时显示条数、楼层、字数、缺摘要的楼层和材料开头，按钮写请求次数；确认后返回的配置带 `reviewed: true`（不写进 `generationTargets`），控制器看到它就跳过 `confirmStageContinuity`、`confirmGenerationTargets` 和批量确认。自动总结不经过面板，缺口检查照旧。分批时“最早的几条”不可选（它只会成一批）。“先去补写”调用 `openBackfillForm('missing')`。
- **保存栏、操作提示**（v1.27.0）：保存栏是页头下一条细线（左边强调色竖线、文字按钮“撤销”、主按钮“保存”）；操作提示是底部居中的一小条，点一下关闭，错误不会自动消失。
- **另存为预设**（v1.26.1，用户反馈生成模型只能存一个预设）：各区域的“另存为预设”、随正文摘要 / 填表的“保存为预设”和填表提示词的“保存为预设”以前会覆盖下拉框里选中的那个，而刚存的那个会自动被选中，所以第二次保存总是覆盖第一次。现在按名字：名字没有用过就新建，和已有预设同名才覆盖，而且先确认；默认预设不会被覆盖。整套配置另有“保存到这套配置 / 另存副本”两个按钮，不受影响。
- **使用说明**（v1.26.0）：一页三组——“从这里开始”（按顺序，带编号）、“按页面”（和侧栏同一顺序，测试会核对）、“遇到问题”。内容在 `src/features/help-guide-content.js`：`helpGuideSections` 定分组，`helpGuideArticles` 每篇 `title / label（按页面组的行名）/ keys / codes / minutes / goto / lead / steps / note / noteAfter`，`helpPageTargets` 把正文里“页面”或“页面 → 部分”变成跳转按钮（`data-bakemono-nav`，由工作台自己的导航处理），按钮名、字段名照旧只加引号。只写现在的界面，版本历史留在 CHANGELOG（测试会拦“旧版”“v1.x”和已经没有的页面名）。界面改名或挪位置时记得同步这里。
- **维度上限**（v1.25.8，`vectorMemory.embeddingMaxDimensions`，0 = 模型原本的维度，默认 0）：向量设置 →“向量从哪来 → 存多少维”。设了上限时先带 `dimensions` 参数请求；接口报错就记下这个接口（本次会话）不再带，改为本地截取前 N 个值，再由 `compactEmbedding` 重新归一化。只对按 Matryoshka 方式训练的模型（Qwen3-Embedding、text-embedding-3）有意义，其他模型截短会明显变差，所以默认不开。上限写进向量空间键（`native:1024`），改了之后旧索引和缓存都不复用、需要重建；不设上限时空间键仍是 `native`，已有索引不受影响。4096 维的模型在 2,000 楼时约 4,000 条，手机内存约 130 MB、索引文件约 80 MB；截到 1024 维都降到四分之一。
- **一对人物一条关系**（v1.25.5）：模型几乎每轮都换个说法再写一次 `relationship_established`，以前只有 kind 完全相同才算重复，所以同一对人越积越多。现在 `domain.js` 里同一方向（或双向关系的反方向）只有一条当前关系，新说法改写 `kind`，旧说法进 `history`（最多 20 条），新 id 记进 `aliases`，之后用任一 id 的里程碑、冲突、结束都能找到它（`findRelationship`）。`state_updated` 的关系也按人物对匹配。已有账本重放时自动合并；折叠进起点的旧关系在下一次提取时用 `collapseRelationships` 合并一次（`relationsCollapsed` 标记）。合并人物也走同一个函数。
- **多次总结的旧段名**（v1.25.5）：默认分类关键词和分段显示里的 纪元回溯、史诗简史、事件断代史、命运锚点、灵魂蝶变、高维观测 是最早那版提示词的名字，提示词早就改成 时间线总览 / 关键锚点 / 角色状态 / 未解事项 / 第四面墙·长期笔记。默认值已删掉旧名字；`src/config/legacy-rule-defaults.js` 在读取聊天状态和全局设置（在用配置、整套配置、扫描区域配置）时，把仍是旧默认值的多次总结规则换成新默认，改过的不动。扫描时 纪元回溯 / 史诗简史 仍按多次总结识别，旧聊天里的块不会被当成普通摘要。
- **向量默认索引全部楼层**（v1.25.4）：`maxIndexedMessages` 默认 0。它属于共享配置（整套配置里保存完整的向量设置），已经保存过设置的人保持原来的值（多半是 300），不会因为更新自动重建全部楼层；新安装和从没保存过的人默认全部。
- **开场白**（v1.23.0）：第一条用户消息之前的角色消息是开场白（`src/shared/opening.js`，只在已经有用户消息时成立）。开场白没有自己的摘要时不算缺摘要：楼层索引里第一条回复有摘要后它跟着算，否则不列出；剧情状态不对它单独提取、不记失败、进度里不算“还没处理”，旧版本留下的开场白失败提示也不再显示。第一条回复时，随正文写的摘要 / 表格 / 剧情状态指令各加一句“连同开场白一起记”（开场白已有摘要块时摘要不加）；回复后单独写的摘要和表格把开场白放进同一次请求，独立提取剧情状态时也一起读。不额外发请求。
- **合并人物**（v1.23.0）：剧情状态新增事实 `person_merged`（`data: { id, into }`，只由用户发起）。重放时把被合并者的关系、约定、物品、在场、别人的状态指向转到保留的人，名字和别名并入保留者的别名，特征和临时状态合并，自己跟自己的关系和重复的持续关系去掉；`projection.merged` 记下旧 id，旧记录的名字（`entityName`）仍能显示成保留者。人物页有“合并重复人物”，可能重复的人（`sameShortName`：单独的名和“名·姓”的第一段相同）直接列出，其余人在一个下拉里；概览和档案页有“可能有重复的人物”提示。登记新人物和解析人名引用时，精确名字找不到就按同样规则找唯一的一个（`findPeopleByName`），所以“夏尔”不会再另建一个人。
- **多次总结的材料**（v1.23.0）：多次总结只用阶段总结或已有的多次总结，不再用剧情摘要（`selectEpicSourcePool`）；没有阶段总结时多次总结页的按钮不可点，提示先生成阶段总结。
- **来源检查的速度**（v1.23.0）：每楼的哈希按消息对象缓存（`messageHashes`，文本、重 roll、角色、排除标签不变就不重算）；同一个聊天数组再次登记时不清空来源图缓存（签名已包含每楼版本）；来源图里按 id / 楼层建了索引。分批加入任务时用 `summarySources.once()` 只刷新一次来源并在期间固定来源图（`holdSummaryGraph`），`silent` 的批量入队合并成一次保存（`saveSoon`）。900 楼、45 个阶段总结分 9 批：约 1.5 秒降到 0.1 秒（电脑）。忙的时候点生成会提示“上一个任务还在进行”。
- **滚动**：把某一项滚进视野时用 `src/ui/scroll-into-main.js` 的 `scrollIntoMain`，只滚内容区 `.bakemono-workbench-main`；不要用 `Element.scrollIntoView()`，它会连带滚动被裁剪的外层，手机上曾把整个剪辑台（连同顶栏和关闭按钮）推出屏幕。切换页面时 `resetWorkbenchFrame` 会把外层滚动归零。
- **侧栏**（v1.15.1）：常用是 剪辑台 / 总结 / 剧情状态 / 表格 / 向量记忆 / 待确认；记忆库在 v1.20.1 去掉了（只是浏览已保存的摘要，和总结页重复，用户不用）。`state.memoryRecords` / `buildMemoryRecords` 仍在，供注入和统计使用。表格和向量记忆仍可从“自动与数据”进入。
- **来源检查与排除标签**（v1.15.1）：总结的来源检查除了用生成时记录的排除标签，还会用当前的排除标签（扫描规则 + 向量设置）再算一次，并去掉没有结束标签的排除标签（如 `<img …>`，`stripConfiguredTags(text, tags, { unpaired: true })`）；任一种算法与记录一致就算没变。这样后来往旧楼层插入的图片等内容，只要标签在排除列表里，就不会让总结变成“需重建”。
- **操作单**：`src/ui/action-sheet.js` 是共用的“⋯”单子（`open({ title, subtitle, render(view), run(name) })`，`data-sheet-view` 切换确认步骤，`data-sheet-do` 执行），样式类 `bk-sheet*` / `bk-act` / `bk-confirm`。总结页和待确认都用它。
- **剧情状态结构**：四个标签（概览 / 档案 / 变化 / 设置）+ 详情 / 编辑 / 时间子页，子页左上角统一“‹ 返回”。关系图只画当前场景的人和直接相关的人，最多 6 人，否则回到列表（`relationGraph` 返回空串）。设置是草稿 + 粘性保存栏，修改数与首次渲染时的表单比较（`settingsBaseline`）。

### 数据与运行

- 总结页路由是 `preview`；异常摘要跳转要连同真实面板检查。向量计数/字数按整数校验，默认值须通过原生 validity；错误字段展开定位且保留输入。
- 宿主实时元数据用 getter；`ensureGlobalSettings()` 不返回对象，初始化后从 `extension_settings[STORAGE_KEY]` 取值。
- 后台不读隐藏表单、不把运行状态升为全局配置；合法的 false/0/空字符串不是缺失值。全局保存须回读核验，聊天保存不等于全局成功。
- 注入预览、计数与发送用实时有效来源；`generatedMemory` 只是每次重建的缓存（因此注入页“记忆正文”只读）。“已选入”不等于已发送。向量 `lastIndexError` 只属本聊天，失败后靠手动刷新恢复，不随后台事件重试刷屏。
- `vector/source-policy` 仍清理老聊天里的 RP 向量索引与命中，不删数据。
- 恢复副本只在新载入核对到修订后清理，focus/切页不算落盘证明；轻量恢复不能丢正式摘要、账本与决定。
- 日志/诊断用白名单，不含正文、密钥、接口地址或原始模型输出。
- 摘要有效性/覆盖统一走 `memory/summary-provenance`；持久覆盖数组不是当前事实。新摘要 UUID 与 contentHash 分离，provenance 固定实际输入，编辑输出不能重绑来源。旧档迁移须预览/备份。
- 自动总结选材、编排与进度共用 `summary-selectors`、`summary/material-quality`、`summary/automation-status`；触发标记只在入队后写入，同批防重；来源校验比较实际输入。只检查所选批次内的缺口；选材、补写、覆盖与隐藏共用 `summarySourceFloors`。
- 自动阶段总结（`newOnly`）不取最后一条非用户楼层的材料（酒馆只能重 roll 最后一条），状态码 `holding`；自动任务入队后来源变化只作废该任务、不留草稿、不暂停队列，手动任务仍暂停并保留草稿（v1.28.2）。
- 标签规则 `标签:标题`（`shared/text.js` 的 `parseTagRule`）按块内第一个 `<summary>` 是否包含标题筛选，读取与去掉都支持；`matchedTag` 存规则本身，来源核对按同一规则重读。剧情状态证据的排除标签仍只按标签名（v1.28.2）。
- 开场白判断（`shared/opening.js` 的 `openingFloors`）要传插件隐藏的楼层（`hidden`），否则被收纳的开场白会被当成系统消息、变成普通楼层；楼层索引与补写缺失摘要都这样传，补写不把开场白列为目标（范围写明时除外）。扫描在读取标签之外还读补写写回的 `<bakemono>` 块（与已读块重叠的不重复读），与补写的“已有摘要”判断一致（v1.28.3）。
- 生成用自定义接口可选“经酒馆后端转发”（`customApi.viaTavern`）：请求发给酒馆 `/api/backends/chat-completions/generate`（拉模型走 `/status`），`chat_completion_source: 'custom'`，`custom_url` 为去掉 `/chat/completions` 的根地址，插件密钥放在 `custom_include_headers` 的 Authorization 里覆盖酒馆自存的 custom 密钥；没填密钥时发空值，不让酒馆自存密钥流向别的地址。酒馆把上游失败回成 200 + `{ error }`（拉模型是 `{ error: true }`），要当错误处理；流式失败会把 401 改成 400。向量嵌入接口不走转发（v1.28.4，已在 1.19 临时实例上实测）。
- 剧情事实（v1.29.0 起）：`state.facts` 每聊天一份，`facts.settings` 随整套配置同步（`getConfigPayloadFromState` 的 `facts`、提示词 `factsPrompt`）。整理任务 kind 为 `blockTypes.FACTS`，走摘要任务队列的 `resultHandlers`，不生成草稿；来源校验只按 `sourceMessageIds` 指纹。`applyFactsUpdate` 按名字/别名对应卡片，省略=保持，`userFields` 不被模型覆盖，每次结果写一条 `history`，`undoFactsUpdate` 按条逆向。阶段保存钩子是 `summary-draft-service` 的 `onSummaryCommitted`（持久化成功后才调）。被 data: URL 内联加载的模块（`configuration-controller`、`turn-processing-controller` 等，见 `tests/state-config-sync`、`tt-runtime-regressions`）不能有相对 import，事实相关的默认值和函数要作为参数注入；`tests/helpers/rp-runtime-host.mjs` 的 vm 上下文要提供 `renderFactsSection`、`factsController`。
- 剧情事实的注入（v1.41.0 起）：单独一个扩展提示词 `${injectionKey}_facts`，深度是 `facts.settings.injectDepth`（默认 2，0 合法，999 放回最前），角色跟主块。`parts.memory` 和 `renderInjectionContent` 不含它，`parts.sources.facts` 已带外壳；页面显示和计数用 `renderInjectionDisplay`（两块都有）。`doesLastPromptMatchCurrentInjection` 只认外壳的第一行 `factsInjectionOpening`，因为卡片每轮都变。
- 整理请求（v1.41.0 起）：回复是补丁，`fields` 替换、`add` 追加、省略保持。`factFieldLimits` 只告诉模型和判断“请精简”（超 1.3 倍），写入时不截断；精简记 `change.compacted`，不写“经过”、不动 `asOf`。卡片 JSON 约 8000 字封顶，超出的点名卡发 `briefCard`。**改 `defaultFactsPrompt` 时要把新文本的 `hash:长度` 加进 `prompt.js` 的 `stockFactsPrompts`**（`isStockFactsPrompt(defaultFactsPrompt)` 有测试），不然存过默认提示词的聊天收不到下一次规则变更；读提示词一律过 `effectiveFactsPrompt`。
- 生成接口（v1.41.0 起）：`callGenerationModel` 按 `thinkingOffParams(model, baseUrl)` 带关闭思考的字段，经酒馆转发时放进 `custom_include_body`。酒馆 1.19 对上游失败的回答：非流式是 200 加 `{error}`，流式是 400；两种都重发一次不带该字段，重发成功才记住（本次会话）。长度超限抛 `error.code = 'output_limit'`，回复中途断了（`parseFactCards`）也是；队列把它存到 `task.errorCode`，控制器据此不自动重试（`overLimit` 按批次前缀匹配）。
- 召回查询（v1.42.0 起）：`src/vector/query-split.js` 把最新的用户消息逐条、逐句拆成查询（`{ text, weight }`），前面的回复合成一条，权重 `contextQueryWeight` 0.5。别改回拼成一条：词项有 180 个的上限，最新的消息排在最后会被截掉。`prepareWeightedQueries` 是入口，手动试查仍是一条。一轮的查询走 `getQueryEmbeddings` 一次请求。
- 点名保底（v1.42.0 起）：`factsRecallHints` 的 `named` 是最新发言提到、而可见范围没提到的卡片；`markNamedRecords` 在记录上标 `guaranteed`（每张卡 2 处，一轮 3 处），`selectHybridCandidates`、`groupRecallCandidates` 让它们排在最前并绕过阈值，但仍受“最多带几条”的限制。
- 带上整件事（v1.42.0 起）：`selectRecallPlan` 的 `events` 是不常驻的已存阶段总结，强命中（够 `rerankThreshold` 或点名）的楼层带上它所在的一段，`recallTier: 'event'`，每轮 `eventRecallCount`（2）段。已存的阶段或多次总结本身也归这个计数，且必须够像：它们很长，不能当空名额的填充。重建保存的结果时要跳过 `event` 档，它们由楼层重新带出。线索卡走 `renderFactsSection` 的 `recalledFloors`，只传楼层命中。
- 总结篇幅（v1.42.0 起）：`src/summary/length-target.js`，`generationPrompts.summaryLength`（随提示词预设同步）。提示词末尾追加，不改模板，所以自定义提示词也生效。
- 旧阶段总结按需（v1.42.0 起）：`src/memory/stage-on-demand.js`。`injection.stageOnDemand` 和 `recentStages` 按聊天存，不进整套配置；新聊天在 `ensureState` 里打开，老聊天靠默认值保持关闭。配置层（`planStageInjection`）决定哪些进索引，和这一轮召回成没成功无关，否则索引签名会跟着变；这一轮能不能省由 `isRecallReady` 决定，不能就全发。新增会让召回不能替代全发的跳过原因时，确认它不匹配 `isRecallReady` 里的正则。扫描自回复的阶段块不走按需：索引里没有完整的。
- 发送时精简（v1.43.0 起）：`features/send-trim.js`，生成拦截器先跑它再跑召回。酒馆给拦截器的 `coreChat` 是这次请求专用的数组，每项是 `{ ...消息, mes, index }` 的副本（`index` 是它在可见消息里的位置），从数组里删、改副本的 `mes` 都不影响聊天；`extra` 是共用引用，不能往上打标记。按 `index` 对回真实楼层，`send_date`、`is_user`、`name` 有一项对不上就整轮不动。覆盖用 `resolveSummaryGraph` 的 `coveredStoryHashes`（剧情摘要被有效的阶段或多次总结覆盖），和楼层收纳同一套，另外把插件存下的剧情摘要也算上。摘要块也只去掉已覆盖楼层的（最近两个留作格式示例），同样要总结到得了模型：摘要写在回复里时普通摘要不单独注入（`getInjectionMemoryParts`），没覆盖的楼层只靠回复里的摘要块到达模型，用户的提示词正则还可能已经把旧楼层的正文去掉、只剩摘要块。`state.sendTrim` 按聊天存，不进整套配置；新聊天在 `ensureState` 里打开。`dryRun` 不跑拦截器，酒馆自己的 token 预估看不到精简。世界书按 `coreChat` 扫描，扫描深度超过保留条数时，只在被跳过楼层里出现的关键词不再触发。
- 自动合并（v1.43.0 起）：`memory-orchestrator.maybeRunAutoEpic`，没被覆盖的阶段总结达到 `automation.epicAfterStages`（6）时，把最早的一批（留最近 2 段；一批 `epicAfterStages − 2` 段，v1.43.1 起还不超过一次请求能带的材料，至少 2 段）交给 `generateEpicDraft({ automatic: true, targetConfig: { mode: 'oldest', count } })`；同一批记在 `lastEpicSignature`，不重复，积压很多时这一批合并以后才轮到下一批。任务队列只自动保存阶段总结，多次总结总是进待确认。`memory-orchestrator` 会被以 data: URL 加载，排序函数 `getSortedTargetBlocks` 和材料上限 `getMaterialBudget` 由外面传进来。
- 请求长度（v1.43.1 起）：`summary/length-target.summaryMaterialBudget` 估一次请求能带多少材料：模型上下文 token 的 40% 折成字，4,000–60,000；读不到上下文的自定义接口按 32k 算。`index.js summaryMaterialChars` 接到自动合并和生成面板（`describeBatches` 的 `tooLong`，最长的那一次请求超出时提醒）。酒馆的 `generateRaw` 不截断也不检查长度，太长的请求由服务商拒绝；`summary/request-overflow.js` 认出各家的说法，任务队列的 `explainFailure` 按任务种类换成该去哪里改，后面附接口原话。`runApiRequest` 把被拒请求的错误正文（最多 300 字）作为第二个参数交给 `formatError`，自定义接口的报错因此带上接口原话；以长度被拒时不再去掉关闭思考的字段重发。
- v1.33.0 起剧情状态和表格的代码已删：`inlineGeneration.tableEnabled` 恒为 false、`turnSummary.processingMode` 恒为 summary（`chat-state-service` 归一化），注入来源键为 summary / memory / facts / time / vector（`time` 只有 `storyTimeContext`）。被 data: URL 内联加载的模块不能有相对 import（见上）。
- 摘要来源选择写入旧配置字段，保留旧手动及组合方式（“旧版组合设置”）；运行错误不进全局预设。

## 6. 测试与界面检查

### 常规检查（每次发布前）

```powershell
node --test
Get-ChildItem index.js, src -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName }
git diff --check
```

### 离线 DOM 与原生浏览器

- `tests/offline/*.mjs`：`BAKEMONO_TEST_LINKEDOM` 指向已有 linkedom 的 `esm/index.js`（file URL），部分还需 `BAKEMONO_TEST_CSSTREE`；`rp-display` 另需 `BAKEMONO_TEST_TAVERN` 指向只读宿主。
- `tests/browser/settings-save-native.mjs`：`BAKEMONO_TEST_PLAYWRIGHT` 指向 Playwright 的 `index.mjs`，`BAKEMONO_TEST_BROWSER_PATH` 指向本机 Chrome。
- 这些依赖不装进仓库。v1.8.8 之后的版本在本机没有这些依赖，未运行它们；`tests/offline/automation-recovery-ui.mjs` 已按摘要方式向导更新但未实跑。

### 模拟酒馆页面（scripts/ui-harness）

不需要安装酒馆，也不调用模型：

```powershell
node scripts/ui-harness/server.mjs
# 浏览器打开 http://127.0.0.1:8765，点“剧情剪辑台”
```

- 模拟宿主在 `scripts/ui-harness/script.js`（8 楼示例对话，其中 2 楼带摘要；加 `?sum` 再追加 48 楼，每条回复带一段完整格式的剧情摘要，用来看总结页）与 `scripts/ui-harness/scripts/*.js`。它没有酒馆自己的样式，所以对话框里的输入框是白色的，这不代表插件有问题；`box-sizing` 已按酒馆补上。
- `?rp` 会让最后一楼带一段旧版 `rpEvents`，现在只用来确认阅读区仍把它隐藏。
- 插件会把聊天状态备份到 `localStorage`，刷新页面后旧状态会被恢复；要从头开始，先在控制台执行 `localStorage.clear()` 再刷新。
- 手机宽度（< 768px）在浏览器模拟时会自动刷新一次页面，脚本要等刷新完成再运行。
- 一次拍全：`node scripts/ui-harness/tools/snap-all.mjs 名字`（模拟页面要先开着；无头 Chrome，默认 1280、800、375 三个宽度 × 日、夜、跟随酒馆三种外观，先给模拟聊天加摘要树并启用剧情状态），再用 snapdiff 逐个比较。帮助页第 21 节里的一个小标签偶尔上下差 1 像素，同一份样式连拍也会出现，是时序问题，不算差异。拍“改动前”的基准时不要用 `git stash`：本机 `core.autocrlf=true`，stash pop 会把改过的文件换成 CRLF，读源码的测试会失败；用 `git worktree` 或先拍基准再改。
- 快照：在页面控制台执行 `(await import('/snap.js')).run('名字')`，结果写到 `scripts/ui-harness/.output/名字.json`；比较两次：`node scripts/ui-harness/tools/snapdiff.mjs a.json b.json`。它会逐页打开全部折叠栏，记录所有元素的位置与 40 余项计算样式，并关闭动画以保证可重复（同一版本连续两次应为 0 差异）。

### 剧情事实评测（scripts/facts-eval）

```powershell
node scripts/facts-eval/run.mjs                                   # 离线：脚本回复，不发请求
node scripts/facts-eval/run.mjs --long 1000                       # 同一个故事拉长到约 1000 楼
node scripts/facts-eval/run.mjs --api https://host/v1 --model 模型名 --dry          # 只估算真实运行会发多少请求
node scripts/facts-eval/run.mjs --api https://host/v1 --model 模型名 --name 自取名   # 真实模型；密钥用 --key 或环境变量 FACTS_EVAL_KEY；默认关闭思考，接口不认就加 --keep-thinking
node scripts/facts-eval/compare.mjs 之前.json 之后.json            # 两次结果对比
node scripts/facts-eval/perf.mjs 500 1000 2000 5000               # 长聊天下的耗时与体积
```

- `corpus.mjs`：60 条摘要（第 2–120 楼每个偶数楼一条）、离线用的脚本回复（按每批第一楼编号；补写和 118 楼重 roll 各一份，有两处故意写得像不谨慎的模型）、场景检查和允许出现的卡片名单（其余算“无据新增”）。改摘要要连带改检查、脚本回复和 `measures.mjs`。
- `measures.mjs`：关键事实（结尾时记忆必须有的，没中算遗漏）、错误事实（不能有的：过时现状、传闻当事实、死人复活）、召回问句（角色以后可能说的话 + 能回答它的楼层）。
- `run.mjs`：真实的 controller + 任务队列 + 提示词 + 解析 + 注入，先按 `everySummaries` 自动分批整理，再补写第 9 楼、改写第 118 楼各整理一次。报告：场景、关键事实命中/遗漏、错误事实、无据新增卡、召回（插件自己的混合检索 + 本地哈希嵌入，前 3 条命中，不用卡片 / 用卡片两组对比）、两个流程检查（过期审阅结果不应用、补写不复活死人，总用脚本回复，不花钱）、一轮注入字数、请求次数、平均提示词长度、Token（有 usage 用 usage，否则按字数估）、耗时。`--long N` 在第 60 楼后插入中性填充楼层，把后半段推远 N 楼左右，离线时填充批次回空结果；真实模型时每 12 楼多一次请求，先用 `--dry` 看数。`--dry` 不发请求（回复当空结果），提示词会比真实运行短。JSON 写到 `scripts/facts-eval/.output/`（已忽略）。比较旧版本：`git worktree add` 检出旧提交，把新的语料复制进去跑，再用 `compare.mjs`；不要用 `git stash`。
- `perf.mjs`：合成长聊天（N 条摘要、约 150 张卡按真实方式逐批整理出来），测每条消息都会跑的选材、注入、召回提示，开向量记忆时每轮跑的混合召回（本地嵌入），一次整理写入，以及剧情事实的 JSON 体积。电脑上的数，手机慢 3–5 倍。`tests/facts-eval-offline.test.mjs` 对 2,000 条摘要设了上限（选材 < 50 ms、注入和召回提示 < 20 ms、体积 < 700 KB）。
- 离线全过只说明流水线和代码层的保护没问题，不代表真实模型记得对；真实模型的结果看关键事实遗漏、错误事实和无据新增，调提示词前后各跑一次用 `compare.mjs` 比。本地嵌入只认字面相近，召回分数偏保守，真实 Embedding 只会更好或持平。

## 7. 样式表现状与整理方法

- 现状（v1.27.0）约 4,750 行、226 KB（重做界面前 12,074 行、329 KB、`!important` 135 处）。剩下的基本都在用：约 820 条规则作用于脚本生成的内容；旧的 `bakemono-memory-*` / `bakemono-workbench-*` 底层除工作台外壳外，主要是工作台外壳和一些通用表单样式。帮助页（v1.26.0）、各种弹窗和提示（v1.27.0）重写时都整段删掉了旧规则；酒馆扩展设置里的入口跟着酒馆主题走，不改。再缩减要按组件重写这些部分（外观会变，先做样板给用户确认），重写时整段删掉它们的旧规则。
- **找死类名**：`node scripts/ui-harness/tools/css-dead-names.mjs` 列出样式表里、HTML 和 JS 都没提到的类名和 id；`maybeBuilt` 是某个前缀在代码里被拼接过的（如 `is-${状态}`），要人工核对。确认后用 `css-drop-classes.mjs` 删。这一步不依赖页面覆盖范围，是最安全的清理。
- **生效分析的盲区**：`cascade.js` 只看工作台内部，且只看模拟数据里出现过的状态。挂在 body 上的弹窗、提示，以及剧情状态子页、待确认草稿等没打开过的状态，它都看不到；某条声明在看得到的地方都被压过，不代表在看不到的地方也被压过。v1.25.6 试跑时它删掉了批量面板、编辑框的声明，已撤回——删之前必须逐条看 diff，只接受同一元素上无条件被覆盖的。
- 历史层（注释里的 “precision pass”、“v1.2.3 refinement” 等）按出现顺序叠加。新增样式时优先修改真正生效的那条规则（可在浏览器里用 CSSOM 查 `el.matches(rule.selectorText)`），不要再追加一层覆盖。
- **安全删除流程**（`scripts/ui-harness/tools/`）：
  1. `css-dedupe.mjs`：删除同选择器、同媒体条件下必然被后面覆盖的声明（不删新语法的兜底写法）。
  2. 生效分析：`css-export.mjs style.css . .output/rules.json`、`css-conditions.mjs . .output/conditional.json`，然后在模拟页面按每个断点区间各一个宽度（360、415、480、580、660、710、800、1000、1280）运行 `(await import('/cascade.js')).analyze('w宽度')`，最后 `css-remove-dead.mjs style.css .output/rules.json 输出.css .output/cascade-*.json`。只有被“无条件”规则始终压过的声明才会删除；运行时切换的类名/属性、伪类、非宽度媒体查询都算有条件；作用于脚本渲染类名的规则一律保留。
  3. 用 `CSS_OVERRIDE=输出.css` 启动模拟页面，在 1280、800、375 三个宽度拍快照，与改动前比较必须为 0 差异；有差异就先修分析工具，不要手工放行。
- 注意：样式表内容改了之后，规则序号会变，分析结果必须针对同一份样式表重新生成。
- **清理某页旧样式**：`node scripts/ui-harness/tools/css-drop-classes.mjs style.css '<类名或编号的正则>'`（匹配 `.` 或 `#` 之后的名字）删掉提到这些名字的选择器，整条规则的选择器都删光时删除整条规则；名字只出现在 `:is()/:where()/:not()/:has()` 里的选择器只报告、不动，需手工处理。用于已经从 HTML 和 JS 中移除的名字，或整体重写某个组件时（先删旧规则，再写完整的新规则，包括布局）。第三个参数写 `--raw` 时把第二个参数当普通正则匹配整个选择器，可用来删属性选择器（如 `'^(?!.*data-active-tab).*data-bakemono-panel="preview"' --raw`）。
- **按页重写**（v1.10.0 起）：剧情状态的样式是一整段（注释 `Story state (剧情状态): film-slate layout`），替换了原来那段。后续页面同样整段替换该页旧规则，不在旧规则上再叠一层；替换前用快照工具确认别的页面 0 差异。

## 8. 发布流程

1. 版本号：`manifest.json`、帮助页 `settings.html` 中的 `v版本 ·`、README 顶部 `当前版本：**v版本**`（有测试核对），以及本文第 1 节。
2. 在 `CHANGELOG.md` 最上面加一节 `## v版本 · 标题`：先写用户能看懂的变化，验证细节放在 `<details><summary>验证记录</summary>` 里。
3. 跑第 6 节的常规检查。
4. 获授权后：`git -c http.sslVerify=true fetch origin`，确认本地与 `origin/main` 一致；提交；`git -c http.sslVerify=true push origin main`；用 `git ls-remote origin refs/heads/main` 比对 SHA。网络参数只在单次命令里加，不改全局配置。
5. 不提交本机依赖、截图、快照或临时数据（`scripts/ui-harness/.output/` 已忽略）。

## 9. 后续工作

- 手机实测：v1.8.8 – v1.44.0 的改动都只在模拟页面验证过，需要用户在真实酒馆（尤其手机、iOS Safari）确认；宿主保存、后台冻结、重 roll、流式协议隐藏同样需要实机。
- 新样式推广到其他页面（见第 5 节“新样式”）。已完成：剧情状态（v1.10.0）、首页（v1.11.0）、顶栏与侧栏（v1.12.0：电脑上 264px 细线侧栏，手机 ≤900px 为左侧抽屉 + 遮罩 `[data-bakemono-menu-close]`，布局尺寸与旧版一致，顶栏由 82px 收到 70px）、总结页（v1.13.0）、待确认（v1.14.0）、摘要树（v1.15.0）、表格（v1.16.0）、向量记忆（v1.17.0）、自动记忆（v1.18.0）、自动总结（v1.20.0）、自动与数据和设置中心（v1.21.0）。设置中心第一组子页（摘要方式、扫描与识别、楼层收纳，v1.22.0）、第二组（生成模型、生成提示词、注入内容，v1.23.0）、第三组（外观、整套配置、撤回与事务，v1.24.0）和提示词检查器（v1.25.0）。所有页面都已换成新样式。用户给的每页参考：首页 Magic Bento + 编辑式仪表盘；总结 时间线 + 卡片堆叠；摘要树 嵌套时间线；待确认 审阅队列；提示词检查器 文档阅读器；设置中心 系统设置列表；电脑导航 细线侧栏；手机导航 抽屉 + 分段标签。React 组件库（React Bits、Aceternity）不能直接用，只借效果、用 CSS 和原生 JS 实现。
- 剧情事实替换剧情状态和表格，分五批（`docs/FACT_CARDS_DESIGN.md` §9）：① 数据模型 + 整理 + 注入（v1.29.0）；② 卡片编辑、历史、待确认 diff（v1.30.0）；③ 旧状态/旧表导入与各处改口（v1.31.0）；④ 默认开启、隐藏旧入口（v1.32.0）；⑤ 删旧代码（v1.33.0）。第一批未用真实模型验证卡片质量，是整个方案的前提。
- 剧情事实整理的质量还没用真实模型验证过（五批都只跑了自动化测试和模拟页面）。质量不行时先调 `src/facts/prompt.js` 的提示词和 `model.js` 的字段粒度。
- `rp-core` 的只读重放和 `backup-package` 里的旧表/旧账本进出，等老聊天都导入过以后可以再删一轮。
- 固定模型输出的测试不证明真实模型语义准确率。

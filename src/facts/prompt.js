/**
 * The 整理事实 request: the stage's material, the cards it names, the user's notes and the current reflection.
 */
import { getHash } from '../shared/text.js';
import { cardInvolvesPerson, cardMentions, cardTextLength, clip, currentStateFields, describeTransition, factFieldHints, factFieldLimits, factFields, factKindLabels, isOpenThread, isUserPersonaCard, latestFloor, overlongFields, selectRelevantCards, storyOrder } from './model.js';

export const defaultFactsPrompt = `你是剧情剪辑台的事实整理器。请按摘要材料更新相关事实卡片。

规则：
- 只按材料里明确发生的事更新；不续写、不猜测、不编造。
- 只输出有变化或新增的卡，只写变了的字段；没变的勿写勿抄。补一句写 "add":{"备注":"新句"}。
- 卡片只写现状：现状一两句，性格外貌只写稳定特征，备注只留后续有用的，不超字数；事件经过交给剧情摘要。
- 不要在卡片里留“昨天、明晚、刚才”等相对时间或当场动作；时间改楼层锚点，处境只写跨场景状态。
- "请精简"的卡压缩所列字段到字数内（留【】标记）。"用户填写"的字段不动，除非明确推翻。
- 字段写 null 清空失效项，勿用空串；目标换了直接写新值，旧值自动记进“经过”，不用自写“曾经”。“经过”只供参考勿改回。
- 现状字段只写明确事实；说法猜测进备注标【声称】【猜测】【某某认为】，推翻标【已推翻】，隐情标【只有某某知道】【秘密】。人物（含主角）认知写知晓秘密、被瞒或误解（揭开写 null）；偏好写稳定喜好禁忌。
- 难辨真假的矛盾不改字段，写 conflicts：{"name":"卡名","field":"字段","says":"说法"}。
- 按名对应已有卡，换称呼进 aliases；不常直呼的设定线索物品可加 "triggers":["场景词"]。确认同体的代称马甲写 "merge":[{"into":"保留名","from":"旧名"}]；同名不同类分建卡，存疑写 conflicts（field 填“身份”）。
- 死亡、了结、永久离场进 retired；已结束卡仅明确复活归来重启才进 revived。便签只读。
- 伏笔约定任务记 thread（未了/已了/失效），可记起因与结果楼层，了结改状态勿删。
- reflection 各一两句，没变留空：mainline 主线，arcs 弧线，tensions 信息差（揭开写 null）；推测标【推测】。
- 只输出一个 <factCards> JSON 块，无解释无围栏。

字段说明：
{{fields}}

当前反思：
{{reflection}}

相关卡片（JSON）：
{{cards}}

未了的线索：
{{threads}}

用户便签：
{{notes}}

材料：
{{material}}

输出格式：
<factCards>
{"cards":[{"kind":"person","name":"姓名","fields":{"处境":"变了的字段"},"add":{"备注":"补一句"}}],"merge":[],"retired":[],"revived":[],"conflicts":[],"reflection":{"mainline":"","arcs":"","tensions":""}}
</factCards>`;

export const factsSystemPrompt = '你是剧情剪辑台的事实整理器。只根据提供的材料更新事实卡片，不续写剧情，不扮演角色，不编造材料里没有的事。每张卡只写变了的字段，不要抄没变的内容。输出一个 <factCards> 块，不要解释或 Markdown 代码围栏。';

// Every default this prompt has had (hash:length of the text), the current one included. A chat or a saved configuration
// keeps the text of its day; that is not a choice anyone made, so it reads as the current default and rule changes
// reach it. A changed default goes on this list (tests/facts-request.test.mjs checks); the saved text is not rewritten.
const stockFactsPrompts = new Set(['4f89005e:1189', '02c88bcf:1382', '61dd7e4f:1517', '3a6ad119:1481', '305999cd:1319', '3797ebcb:1255', 'a73972b8:1170', '90fbac11:1066', '413617db:677']);
const promptKey = value => { const source = String(value || '').replace(/\r\n/g, '\n').trim(); return `${getHash(source)}:${source.length}`; };
export const isStockFactsPrompt = value => stockFactsPrompts.has(promptKey(value));
export const effectiveFactsPrompt = saved => !String(saved || '').trim() || isStockFactsPrompt(saved) ? defaultFactsPrompt : String(saved);

export function describeFactFields() {
    return Object.entries(factFields).filter(([kind]) => kind !== 'note').map(([kind, fields]) =>
        `- ${kind}（${factKindLabels[kind]}）：${fields.map(key => `${key}（${factFieldLimits[kind][key]} 字内）=${factFieldHints[kind][key]}`).join('；')}`).join('\n');
}

export function cardForPrompt(card) {
    const result = { kind: card.kind, name: card.name };
    if (card.aliases.length) result.aliases = card.aliases;
    if (card.triggers?.length) result.triggers = card.triggers;
    result.fields = Object.fromEntries(factFields[card.kind].filter(key => card.fields[key]).map(key => [key, card.fields[key]]));
    if (card.userFields.length) result['用户填写'] = card.userFields;
    if (card.status === 'retired') result['已结束'] = true;
    const past = storyOrder(card.timeline).slice(-2);
    if (past.length) result['经过'] = past.map(item => `${item.floor != null ? `第 ${item.floor} 楼 ` : ''}${describeTransition(item, { max: 20 })}`);
    const overlong = overlongFields(card);
    if (overlong.length) result['请精简'] = overlong;
    return result;
}

// A named card the request has no more room for: what is the case now, enough to tell what changed.
function briefCard(card) {
    const result = { kind: card.kind, name: card.name };
    if (card.aliases.length) result.aliases = card.aliases;
    const state = (card.kind === 'thread' ? ['内容', '状态'] : currentStateFields[card.kind] || []).filter(key => card.fields[key]);
    const keys = state.length ? state : factFields[card.kind].filter(key => card.fields[key]).slice(0, 1);
    result.fields = Object.fromEntries(keys.map(key => [key, clip(card.fields[key], factFieldLimits[card.kind]?.[key] || 60)]));
    if (card.userFields.length) result['用户填写'] = card.userFields;
    if (card.status === 'retired') result['已结束'] = true;
    return result;
}
// A long card the material does not name, along only to be rewritten: the fields past their limit.
const rewriteOnly = card => ({ kind: card.kind, name: card.name, fields: Object.fromEntries(overlongFields(card).map(key => [key, card.fields[key]])), '请精简': overlongFields(card) });

// How much of a request the cards may take. The first card always goes whole.
const cardsBudget = 8000;
const threadRows = 40;
const directoryRows = 40;

// One-line index entry for an active card not sent as JSON (Orient): lets the model recognize aliases/pronouns and avoid duplicate cards.
export function directoryRow(card) {
    const firstKey = (currentStateFields[card.kind] || []).find(key => card.fields[key]) || factFields[card.kind].find(key => card.fields[key]);
    const gist = firstKey ? `：${clip(card.fields[firstKey], 28)}` : '';
    const aliases = card.aliases.length ? `（${clip(card.aliases.join('、'), 24)}）` : '';
    return `- [${factKindLabels[card.kind]}] ${card.name}${aliases}${gist}`;
}

export function buildFactsPrompt(facts, material, { template = defaultFactsPrompt, maxCards = facts.settings?.maxCards || 40, timeContext = '', directory = false, userName = '' } = {}) {
    const nonNotes = facts.cards.filter(card => card.kind !== 'note');
    const cleanUser = String(userName || '').trim();
    // Only what the material names goes whole, most named first; plus the active user persona card when present, and relationships whose two parties are both in the material.
    const directNamed = selectRelevantCards(nonNotes, material, { max: maxCards, includeNotes: false, namedOnly: true });
    const userCards = !cleanUser || !String(material || '').trim() ? []
        : nonNotes.filter(card => card.status === 'active' && isUserPersonaCard(card, cleanUser) && !directNamed.includes(card));
    const namedPeople = nonNotes.filter(card => card.kind === 'person' && (cardMentions(card, material) > 0 || userCards.includes(card)));
    const coRelationships = namedPeople.length < 2 ? [] : nonNotes.filter(card => card.status === 'active' && card.kind === 'relationship'
        && !directNamed.includes(card) && namedPeople.filter(person => cardInvolvesPerson(person, card)).length >= 2);
    const named = [...directNamed, ...userCards, ...coRelationships].slice(0, Math.max(1, maxCards));
    let used = 0;
    const fits = shown => { const length = JSON.stringify(shown).length; if (used && used + length > cardsBudget) return false; used += length; return true; };
    const relevant = [], shown = [];
    for (const card of named) { const whole = cardForPrompt(card); relevant.push(card); shown.push(fits(whole) ? whole : briefCard(card)); }
    // Up to two long cards the material does not name come along to be rewritten shorter, so cards do not keep
    // growing (a 整理 rewrites and merges; it does not only append). When the request is full they wait.
    const namedIds = new Set(named.map(card => card.id));
    const long = facts.cards.filter(card => card.status === 'active' && card.kind !== 'note' && !namedIds.has(card.id) && overlongFields(card).length)
        .sort((a, b) => cardTextLength(b) - cardTextLength(a)).slice(0, 2);
    for (const card of long) { const fields = rewriteOnly(card); if (fits(fields)) { relevant.push(card); shown.push(fields); } }
    const notes = facts.cards.filter(card => card.status === 'active' && card.kind === 'note' && card.fields.内容);
    const reflection = ['mainline', 'arcs', 'tensions'].filter(key => facts.reflection[key]).map(key => `${{ mainline: '主线', arcs: '弧线', tensions: '信息差' }[key]}：${facts.reflection[key]}`).join('\n') || '（还没有）';
    const relevantIds = new Set(relevant.map(card => card.id));
    // Other open threads, the most recent first: enough to close one by name.
    const openThreads = facts.cards.filter(card => isOpenThread(card) && !relevantIds.has(card.id))
        .map((card, index) => ({ card, index })).sort((a, b) => latestFloor(b.card) - latestFloor(a.card) || a.index - b.index).map(({ card }) => card);
    const threadIds = new Set(openThreads.map(card => card.id));
    const threadRow = card => `- ${card.name}${card.fields.内容 ? `：${clip(card.fields.内容, 40)}` : ''}${card.fields.参与者 ? `（${clip(card.fields.参与者, 30)}）` : ''}`;
    const otherActive = !directory ? [] : nonNotes.filter(card => card.status === 'active' && !relevantIds.has(card.id) && !threadIds.has(card.id))
        .sort((a, b) => latestFloor(b) - latestFloor(a));
    const directoryText = otherActive.length
        ? [...otherActive.slice(0, directoryRows).map(directoryRow), ...(otherActive.length > directoryRows ? [`另有 ${otherActive.length - directoryRows} 张`] : [])].join('\n')
        : '';
    const replacements = {
        fields: describeFactFields(),
        reflection,
        cards: shown.length ? `[\n${shown.map(item => JSON.stringify(item)).join(',\n')}\n]` : '（还没有相关卡片，请按材料新建）',
        threads: openThreads.length ? [...openThreads.slice(0, threadRows).map(threadRow), ...(openThreads.length > threadRows ? [`另有 ${openThreads.length - threadRows} 条`] : [])].join('\n') : '（没有别的）',
        notes: notes.length ? notes.map(card => `- ${card.name}：${card.fields.内容}`).join('\n') : '（无）',
        material: String(material || '').trim(),
    };
    let prompt = String(template || defaultFactsPrompt);
    for (const [key, value] of Object.entries(replacements)) prompt = prompt.replaceAll(`{{${key}}}`, value);
    if (directoryText) {
        const block = `已有其他卡片（只读名录，供核对重名与代称；没变化不要输出）：\n${directoryText}`;
        prompt = prompt.includes('\n材料：') ? prompt.replace('\n材料：', `\n${block}\n\n材料：`) : `${prompt}\n\n${block}`;
    }
    if (!String(template || '').includes('{{material}}')) prompt += `\n\n材料：\n${replacements.material}`;
    const userContext = cleanUser ? `当前主角／玩家角色：${cleanUser}（材料里的“你/我”若指主角，对应其人物卡）` : '';
    const header = [timeContext, userContext].filter(Boolean).join('\n');
    return { prompt: [header, prompt].filter(Boolean).join('\n\n'), systemPrompt: factsSystemPrompt, cardIds: relevant.map(card => card.id) };
}

export const defaultDeepFactsPrompt = `你是剧情剪辑台的全局记忆对账器（深度整理）。下面是一段阶段总结背景，以及目前记录的全部在场事实卡片。请对整套卡片做一次全局对账、合卡与瘦身。

规则：
- 只输出需要合并、退场、修正或精简的内容；没问题、没变化的卡片和字段一律不要输出。
- 合并重复与马甲（merge）：检查全部卡片，早期代称、马甲或重复建卡经剧情确认与另一张同类型卡是同一对象时，写进 "merge":[{"into":"保留卡名","from":"被并入卡名"}]；拿不准是否同一人时写进 conflicts（field 填“身份”）。
- 清退龙套与一次性杂物（retired）：早已离场、“最后提及”远早于当前楼层、且不牵涉任何未了线索的路人或一次性道具，把名字写进 retired（数据保留，以后点名仍能找回）；主要角色、重要关系与核心设定不要退场。
- 消除时间腐败与精简（cards）：把卡片里残留的“昨天、明晚、三天前、正在做某动作”等过期字眼按当前进展修正或改成楼层锚点；已揭开的误解或隐情及时更新人物「认知」（彻底解除写 null）；标了"请精简"的字段压缩到字数内（留【】标记）；标了"用户填写"的字段不动。已在剧情里兑现或失效的未了线索，把状态改为 已了 或 失效。
- 原文证据纠错：若下方附有「原文证据核查」，当摘要缩写导致人物认知、物品归属、现状或线索起因／结果与原文出入时，以原文片段为准纠错；若原文自身前后矛盾则写进 conflicts。
- 补充触发词（triggers）：名字不常被直呼的设定、线索、物品，可补 2–4 个场景触发词（聊到这些词时应想起它，非别名）。
- 场记反思（reflection）：各一两句，没变留空——mainline 当前主线，arcs 人物弧线变化，tensions 当前关键信息差（谁还被瞒着什么重要事；已揭开写 null）；推测标【推测】。便签（note）只读勿改。
- 只输出一个 <factCards> JSON 块，不要解释或代码围栏。

字段说明：
{{fields}}

当前反思：
{{reflection}}

全部在场卡片（JSON）：
{{cards}}

未了的线索：
{{threads}}

用户便签：
{{notes}}

近期阶段背景：
{{material}}

输出格式：
<factCards>
{"cards":[{"kind":"person","name":"姓名","fields":{"处境":"修正后的现状"},"triggers":["场景词"]}],"merge":[{"into":"保留名","from":"旧卡名"}],"retired":[],"revived":[],"conflicts":[],"reflection":{"mainline":"","arcs":"","tensions":""}}
</factCards>`;

export const deepFactsSystemPrompt = '你是剧情剪辑台的全局记忆对账器。请核对全部在场事实卡片，合并确认同体的重复/马甲卡，退场早已离场且无伏笔的龙套与杂物，清理残留的相对时间和超长字段，更新信息差与主线反思。只输出有变化的部分，输出一个 <factCards> JSON 块，不要解释或代码围栏。';

const deepCardsBudget = 12000;

function cardForDeepPrompt(card) {
    const base = cardForPrompt(card);
    const last = latestFloor(card);
    if (last >= 0) base['最后提及'] = `第 ${last} 楼`;
    return base;
}

export function buildDeepFactsPrompt(facts, material, { currentFloor = facts.lastIntegratedFloor, timeContext = '', evidence = [], userName = '' } = {}) {
    const active = facts.cards.filter(card => card.status === 'active' && card.kind !== 'note')
        .sort((a, b) => overlongFields(b).length - overlongFields(a).length || latestFloor(b) - latestFloor(a));
    let used = 0;
    const fits = item => { const length = JSON.stringify(item).length; if (used && used + length > deepCardsBudget) return false; used += length; return true; };
    const shown = active.map(card => {
        const whole = cardForDeepPrompt(card);
        if (fits(whole)) return whole;
        const brief = briefCard(card);
        const last = latestFloor(card);
        if (last >= 0) brief['最后提及'] = `第 ${last} 楼`;
        return brief;
    });
    const openThreads = facts.cards.filter(isOpenThread)
        .sort((a, b) => latestFloor(b) - latestFloor(a));
    const threadRow = card => `- ${card.name}${card.fields.内容 ? `：${clip(card.fields.内容, 40)}` : ''}${card.fields.参与者 ? `（${clip(card.fields.参与者, 30)}）` : ''}`;
    const notes = facts.cards.filter(card => card.status === 'active' && card.kind === 'note' && card.fields.内容);
    const reflection = ['mainline', 'arcs', 'tensions'].filter(key => facts.reflection[key])
        .map(key => `${{ mainline: '主线', arcs: '弧线', tensions: '信息差' }[key]}：${facts.reflection[key]}`).join('\n') || '（还没有）';
    const replacements = {
        fields: describeFactFields(),
        reflection,
        cards: shown.length ? `[\n${shown.map(item => JSON.stringify(item)).join(',\n')}\n]` : '（暂无在场卡片）',
        threads: openThreads.length ? openThreads.slice(0, threadRows).map(threadRow).join('\n') : '（没有未了线索）',
        notes: notes.length ? notes.map(card => `- ${card.name}：${card.fields.内容}`).join('\n') : '（无）',
        material: String(material || '').trim() || '（暂无阶段总结，请仅对现有卡片做去重、精简与过期清理）',
    };
    let prompt = defaultDeepFactsPrompt;
    for (const [key, value] of Object.entries(replacements)) prompt = prompt.replaceAll(`{{${key}}}`, value);
    const validEvidence = (Array.isArray(evidence) ? evidence : []).filter(item => item && Number.isInteger(item.floor) && item.text);
    if (validEvidence.length) {
        const evidenceBlock = `原文证据核查（摘要若有缩写歧义或失真，以以下原文片段为准纠错）：\n${validEvidence.map(item => `- 第 ${item.floor} 楼${item.role || '正文'}${item.reason ? `（${item.reason}）` : ''}：${item.text}`).join('\n')}`;
        prompt = prompt.includes('\n近期阶段背景：')
            ? prompt.replace('\n近期阶段背景：', `\n${evidenceBlock}\n\n近期阶段背景：`)
            : `${prompt}\n\n${evidenceBlock}`;
    }
    const cleanUser = String(userName || '').trim();
    const header = [
        timeContext,
        cleanUser ? `当前主角／玩家角色：${cleanUser}` : '',
        Number.isInteger(currentFloor) && currentFloor >= 0 ? `当前已整理至：第 ${currentFloor} 楼` : '',
    ].filter(Boolean).join('\n');
    return { prompt: [header, prompt].filter(Boolean).join('\n\n'), systemPrompt: deepFactsSystemPrompt, cardIds: active.map(card => card.id), evidenceFloors: validEvidence.map(item => item.floor) };
}

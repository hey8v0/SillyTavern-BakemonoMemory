/**
 * The 剧情事实 section of the injected memory, in layers (v1.40.0):
 * - the user's notes, always;
 * - 当前局面: the cards the latest floors name (the scene), pinned cards and the relationship of two people in the
 *   scene, with every field and their latest change;
 * - 其他相关: cards named a few floors back or by a recalled old summary, relationships and open threads of someone in
 *   the scene, in one line of what is the case now;
 * - the rest is not injected; it comes back when the story names it or reaches back to it.
 * When the budget runs out, the least relevant cards step down one rung at a time (one line → name only → left out),
 * the scene last. A card is never cut in the middle.
 */
import { cardCausalFloors, cardEffectFloors, cardInvolvesPerson, cardMentions, cardTriggerHits, clip, describeCard, factFields, factKindLabels, injectionBudget, isOpenThread, isUserPersonaCard, latestFloor, normalizeName, storyOrder } from './model.js';
import { formatSceneFrameLine } from './scene-frame.js';

// The section goes near the latest message as a block of its own (it changes from round to round, and whatever follows
// a changed block in a prompt cannot be cached), so it says what it is.
export const factsInjectionOpening = '【剧情剪辑台：当前局面】';
export const wrapFactsInjection = (text, { asOfFloor = -1, hasBuffer = false } = {}) => {
    if (!text) return '';
    const cutoff = Number.isInteger(asOfFloor) && asOfFloor >= 0
        ? `（卡片截至第 ${asOfFloor} 楼；第 ${asOfFloor + 1} 楼起的新变化以${hasBuffer ? '下方隐藏楼层动态及' : ''}后面的摘要与对话为准）`
        : '';
    return `${factsInjectionOpening}\n以下是记录的现状${cutoff}，只作参考，不要复述给用户。\n\n${text}\n【剧情剪辑台：当前局面结束】`;
};

// Compact one-line state digest from a 剧情摘要 not yet consolidated into cards (0 extra requests).
export function summarizePendingSummary(raw, { maxChars = 150 } = {}) {
    const cleaned = String(raw || '').replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, '').replace(/<[^>]+>/g, '').replace(/\r\n/g, '\n').trim();
    if (!cleaned) return '';
    const lines = cleaned.split('\n').map(line => line.trim()).filter(Boolean);
    const meta = [];
    const pieces = [];
    let section = 'events';
    for (const line of lines) {
        if (/^[📋\s]*(?:剧情摘要|正文摘要|摘要)$/.test(line)) continue;
        if (/^【.*『[^』]*』.*】$/.test(line)) {
            const bits = line.replace(/^【[^『]*『[^』]*』/, '').replace(/[☆】]+$/g, '').split('★').map(bit => bit.trim())
                .filter(bit => bit && !/^(?:时间(?:\/时间跨度)?[：:]\s*未知|未知)$/.test(bit));
            meta.push(...bits);
            continue;
        }
        const sec = line.match(/^➤.*?【([^】]+)】/);
        if (sec) {
            const name = sec[1];
            section = /收音|对话|台词|语录|原话/.test(name) ? 'skip' : 'keep';
            continue;
        }
        if (section === 'skip' || /^>/.test(line)) continue;
        const body = line.replace(/^(?:[-*•]|\d+[.、])\s*/, '').trim();
        if (!body || /^(?:\[(?:未回收伏笔|✅\s*本回合回收)\][：:]\s*无|无)$/.test(body)) continue;
        pieces.push(body);
    }
    const joined = [...(meta.length ? [`[${meta.join(' · ')}]`] : []), ...pieces].join('；');
    return clip(joined, maxChars);
}

// The last couple of transitions of a card, as one clause: 曾经：持有者 林晚（到第 24 楼）、沈砚（到第 51 楼）.
export function describeTimeline(card, { max = 2 } = {}) {
    const items = storyOrder(card.timeline).filter(item => item.from && item.field !== '已结束' && item.field !== '恢复').slice(-max);
    if (!items.length) return '';
    const byField = new Map();
    for (const item of items) byField.set(item.field, [...(byField.get(item.field) || []), item]);
    const when = item => item.floor == null ? '' : item.past ? `（第 ${item.floor} 楼时）` : `（到第 ${item.floor} 楼）`;
    return '曾经：' + [...byField.entries()].map(([field, list]) => `${field} ${list.map(item => `${clip(item.from, 24)}${when(item)}`).join('、')}`).join('；');
}

const cardHead = card => `${factKindLabels[card.kind]} ${card.name}${card.aliases.length ? `（${card.aliases.join('、')}）` : ''}${card.status === 'retired' ? '（已结束）' : ''}`;
// Every field, and the last `timeline` changes.
export function renderFactCardLine(card, { timeline = 2 } = {}) {
    const body = [describeCard(card), describeTimeline(card, { max: timeline })].filter(Boolean).join('；');
    return `${cardHead(card)}${body ? '：' + body : ''}`;
}
// One line of what is the case now; a card with none of those fields gives its first field instead.
const shortFields = { person: ['处境', '目标', '认知'], relationship: ['当前关系'], place: ['常在此处'], item: ['持有者'], thread: ['状态', '起因', '结果', '参与者'], rule: ['说明'], note: ['内容'] };
export function renderFactCardShort(card) {
    let keys = (shortFields[card.kind] || []).filter(key => card.fields[key]);
    if (!keys.length) { const first = factFields[card.kind].find(key => card.fields[key]); keys = first ? [first] : []; }
    const body = keys.map(key => `${key} ${card.fields[key]}`).join('；');
    return `${cardHead(card)}${body ? '：' + body : ''}`;
}

// 伏笔与约定 come from the 线索 cards still open, so a closed one leaves the reminder by itself; the text the model
// wrote into reflection.threads is used only by chats that have no 线索 cards (from before v1.36.0).
export function renderOpenThreads(cards = []) {
    return cards.filter(isOpenThread).map(card => `${card.name}（${[card.fields.状态 || '未了', card.fields.起因 ? `起因 ${clip(card.fields.起因, 24)}` : '', card.fields.参与者, card.fields.期限 ? `期限 ${card.fields.期限}` : ''].filter(Boolean).join('；')}）`).join('、');
}
export function renderReflection(reflection, cards = []) {
    const threads = cards.some(card => card.kind === 'thread') ? renderOpenThreads(cards) : reflection?.threads || '';
    const lines = [['mainline', '主线', reflection?.mainline], ['threads', '伏笔与约定', threads], ['arcs', '人物弧线', reflection?.arcs], ['tensions', '信息差', reflection?.tensions]]
        .filter(([, , value]) => value).map(([, label, value]) => `${label}：${value}`);
    return lines.length ? '## 主线与伏笔\n' + lines.join('\n') : '';
}

const marksLine = '（【】里是传闻、推测或只有部分人物知道的事，不是所有人物都知道的事实。）';
const epistemicLine = '（人物的「认知」标明其知情与误解边界；扮演时严禁让角色提前知晓或说出其不知情、被隐瞒的事实。）';
const emptyPlan = budget => ({ budget, used: 0, full: [], short: [], named: [], dropped: [], buffered: 0, over: false });

// `recent`: { scene, recent, recalled, unconsolidated, userName } (the latest floors, a few floors back, recalled old
// summaries, new summaries not yet consolidated, and the active user persona name), or one string that counts as the scene.
export function renderFactsSection(facts, recent, { budgetChars = injectionBudget(facts?.settings || {}, 0).chars, injectReflection = facts?.settings?.injectReflection !== false } = {}) {
    if (!facts?.settings?.enabled) return { text: '', cards: [], omitted: 0, plan: emptyPlan(budgetChars) };
    const parts = recent && typeof recent === 'object' ? recent : { scene: String(recent || '') };
    const scene = String(parts.scene || ''), wide = [parts.scene, parts.recent, parts.recalled].filter(Boolean).join('\n');
    const userName = String(parts.userName || '').trim();
    const sceneFrame = parts.sceneFrame && typeof parts.sceneFrame === 'object' ? parts.sceneFrame : null;
    const sceneFrameLine = formatSceneFrameLine(sceneFrame);
    const presentSet = new Set((sceneFrame?.presentNames || []).map(normalizeName).filter(Boolean));
    const departedSet = new Set((sceneFrame?.departedNames || []).map(normalizeName).filter(Boolean));
    const matchesKeySet = (card, set) => set.size > 0 && (set.has(normalizeName(card.name)) || card.aliases.some(alias => set.has(normalizeName(alias))));
    // Floors recall brought back: the 线索 told there (or causally linked to there) come along, closed ones too.
    const recalledFloors = new Set(parts.recalledFloors || []);
    const cards = facts.cards || [];
    const entries = new Map();
    const add = (card, tier, want, priority) => {
        const previous = entries.get(card.id);
        if (previous && previous.priority >= priority) return;
        entries.set(card.id, { card, tier, want, level: want, priority });
    };
    const isUserInScene = card => card.status === 'active' && isUserPersonaCard(card, userName) && !!(scene.trim() || userName || presentSet.size);
    const isDeparted = card => card.kind === 'person' && matchesKeySet(card, departedSet);
    const isFramePresent = card => card.status === 'active' && !isDeparted(card)
        && ((card.kind === 'person' && matchesKeySet(card, presentSet)) || (card.kind === 'place' && sceneFrame?.placeCardId === card.id));
    const scenePeople = cards.filter(card => card.kind === 'person' && !isDeparted(card)
        && (cardMentions(card, scene) > 0 || isUserInScene(card) || isFramePresent(card)));
    const involves = cardInvolvesPerson;
    for (const card of cards) {
        if (card.kind === 'note') { if (card.status === 'active' && card.fields.内容) add(card, 'note', 'full', 1e7); continue; }
        const active = card.status === 'active';
        const inScene = cardMentions(card, scene), around = cardMentions(card, wide);
        const trigScene = active ? cardTriggerHits(card, scene) : 0, trigWide = active ? cardTriggerHits(card, wide) : 0;
        if (active && card.pinned) add(card, 'scene', 'full', 1e6 + inScene);
        if (inScene && !isDeparted(card)) add(card, 'scene', 'full', (active ? 1e5 : 5e4) + inScene * 10 + around);
        else if (inScene && isDeparted(card)) add(card, 'related', 'short', 4.8e4 + inScene * 5 + around);
        else if (isUserInScene(card)) add(card, 'scene', 'full', 9.5e4 + around);
        else if (isFramePresent(card)) add(card, 'scene', 'full', 9.2e4 + around);
        if (active && card.kind === 'relationship') {
            const parties = scenePeople.filter(person => involves(person, card)).length;
            if (parties >= 2) add(card, 'scene', 'full', 9e4 + parties);
            else if (parties === 1) add(card, 'related', 'short', 3e4);
        }
        if (!inScene && trigScene) add(card, 'related', 'short', 4.5e4 + trigScene * 5);
        if (isOpenThread(card) && scenePeople.some(person => involves(person, card))) add(card, 'related', 'short', 2e4 + around);
        if (card.kind === 'thread' && [...(card.floors || []), ...cardCausalFloors(card), ...cardEffectFloors(card)].some(floor => recalledFloors.has(floor))) add(card, 'related', 'short', 1.2e4 + around);
        if (around) add(card, 'related', 'short', (active ? 1e4 : 5e3) + around);
        else if (trigWide) add(card, 'related', 'short', 8e3 + trigWide);
    }
    const ordered = [...entries.values()].sort((a, b) => b.priority - a.priority);
    const shownThreads = new Set(ordered.filter(entry => entry.card.kind === 'thread').map(entry => entry.card.id));
    // Open threads of people who are not here: names in the reminder, the most recent first.
    let otherThreads = cards.filter(card => isOpenThread(card) && !shownThreads.has(card.id))
        .map((card, index) => ({ card, index })).sort((a, b) => latestFloor(b.card) - latestFloor(a.card) || a.index - b.index).map(({ card }) => card.name);
    const legacyThreads = cards.some(card => card.kind === 'thread') ? '' : facts.reflection?.threads || '';
    const lines = new Map();
    const lineOf = entry => {
        const key = `${entry.card.id}|${entry.level}`;
        if (!lines.has(key)) lines.set(key, entry.level === 'full' ? renderFactCardLine(entry.card, { timeline: 1 }) : renderFactCardShort(entry.card));
        return lines.get(key);
    };
    // Working buffer: summaries newer than lastIntegratedFloor not yet consolidated into cards, newest prioritized.
    const rawBuffer = (Array.isArray(parts.unconsolidated) ? parts.unconsolidated : []).map(item => {
        const from = Number.isInteger(item?.floorStart) ? item.floorStart : item?.floorEnd;
        const to = Number.isInteger(item?.floorEnd) ? item.floorEnd : from;
        const digest = summarizePendingSummary(item?.text);
        if (!digest || !Number.isInteger(to)) return null;
        const range = from === to ? `${to}` : `${from}–${to}`;
        return { from, to, line: `- 第 ${range} 楼：${digest}` };
    }).filter(Boolean);
    const bufferCap = Math.min(1200, Math.max(240, Math.floor(budgetChars * 0.28)));
    let bufferUsed = 0;
    let buffered = [];
    for (const item of [...rawBuffer].reverse()) {
        if (buffered.length && bufferUsed + item.line.length + 1 > bufferCap) break;
        bufferUsed += item.line.length + 1;
        buffered.unshift(item);
    }
    const compose = () => {
        const shown = level => tier => ordered.filter(entry => entry.tier === tier && (level ? entry.level === level : ['full', 'short'].includes(entry.level))).map(lineOf);
        const notes = shown()('note'), now = shown()('scene'), related = shown()('related');
        const named = ordered.filter(entry => entry.level === 'name').map(entry => entry.card.name);
        const cardLines = [...notes, ...now, ...related];
        const bufferHead = buffered.length
            ? `### 近期隐藏楼层动态（第 ${buffered[0].from === buffered.at(-1).to ? buffered[0].from : `${buffered[0].from}–${buffered.at(-1).to}`} 楼，待归档）`
            : '';
        const body = [
            ...notes,
            ...((now.length || sceneFrameLine) ? ['### 当前局面', ...(sceneFrameLine ? [sceneFrameLine] : []), ...now] : []),
            ...(related.length ? ['### 其他相关', ...related] : []),
            ...(named.length ? [`另有：${named.join('、')}（这一轮没写详情，提到时会写出）`] : []),
            ...(buffered.length ? [bufferHead, ...buffered.map(item => item.line)] : []),
        ];
        const hasEpistemic = ordered.some(entry => ['full', 'short'].includes(entry.level) && entry.card.kind === 'person' && entry.card.fields?.认知);
        const guardLines = [
            ...(cardLines.some(line => /【[^】\n]{1,14}】/.test(line)) ? [marksLine] : []),
            ...(hasEpistemic ? [epistemicLine] : []),
        ];
        const factsText = body.length ? ['## 剧情事实', ...guardLines, ...body].join('\n') : '';
        const threads = otherThreads.length ? otherThreads.join('、') : legacyThreads;
        const reflectionLines = injectReflection ? [['主线', facts.reflection?.mainline], ['伏笔与约定', threads], ['人物弧线', facts.reflection?.arcs], ['信息差', facts.reflection?.tensions]].filter(([, value]) => value).map(([label, value]) => `${label}：${value}`) : [];
        const reflectionText = reflectionLines.length ? '## 主线与伏笔\n' + reflectionLines.join('\n') : '';
        return [factsText, reflectionText].filter(Boolean).join('\n\n');
    };
    // Steps down, least relevant first: other cards to a name, the open-thread names past the five most recent, older
    // buffered lines past the latest two, the scene to one line, the remaining thread names, other names out, remaining
    // buffer lines, the scene to a name, pinned cards to one line, then out. The user's notes never step down.
    const lowFirst = [...ordered].reverse().filter(entry => entry.tier !== 'note');
    const dropThread = () => { otherThreads = otherThreads.slice(0, -1); };
    const dropOldestBuffer = () => { buffered = buffered.slice(1); };
    const steps = [
        ...lowFirst.filter(entry => entry.tier === 'related').map(entry => () => { entry.level = 'name'; }),
        ...otherThreads.slice(5).map(() => dropThread),
        ...buffered.slice(0, -2).map(() => dropOldestBuffer),
        ...lowFirst.filter(entry => entry.tier === 'scene' && !entry.card.pinned).map(entry => () => { entry.level = 'short'; }),
        ...otherThreads.slice(0, 5).map(() => dropThread),
        ...lowFirst.filter(entry => entry.tier === 'related').map(entry => () => { entry.level = 'drop'; }),
        ...buffered.slice(-2).map(() => dropOldestBuffer),
        ...lowFirst.filter(entry => entry.tier === 'scene' && !entry.card.pinned).map(entry => () => { entry.level = 'name'; }),
        ...lowFirst.filter(entry => entry.card.pinned).map(entry => () => { entry.level = 'short'; }),
        ...lowFirst.filter(entry => entry.tier === 'scene').map(entry => () => { entry.level = 'drop'; }),
    ];
    let text = compose();
    for (const step of steps) {
        if (text.length <= budgetChars) break;
        step();
        text = compose();
    }
    const names = level => ordered.filter(entry => entry.level === level).map(entry => entry.card.name);
    const plan = { budget: budgetChars, used: text.length, full: names('full'), short: names('short'), named: names('name'), dropped: names('drop'), buffered: buffered.length, ...(sceneFrameLine ? { sceneFrame: sceneFrameLine.replace(/^当前场景帧：/, '') } : {}), over: text.length > budgetChars };
    return { text, cards: ordered.filter(entry => ['full', 'short'].includes(entry.level)).map(entry => entry.card), omitted: plan.named.length + plan.dropped.length, plan };
}

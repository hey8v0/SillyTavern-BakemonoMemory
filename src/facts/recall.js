/**
 * 剧情事实 and recall working together. Pure.
 * - factsRecallKeywords: the cards the recent conversation names or triggers, as every name they go by, for vector and
 *   keyword recall to find older summaries that used another name (“小晚” now, “林晚” back then; “城门盘查” → “青石镇封锁”).
 * - recallText: what the recalled hits say, so the facts injection can bring the cards they name.
 * - factsRecallHints: keywords, floors from triggered cards and 1-hop entity bridges on deed callbacks, and guaranteed
 *   cards a line names or triggers that the visible chat does not.
 */
import { cardCausalFloors, cardEffectFloors, cardInvolvesPerson, cardMentions, cardTriggerHits } from './model.js';

export function factsRecallKeywords(facts, text, { max = 8 } = {}) {
    const source = String(text || '');
    if (!facts?.settings?.enabled || !source.trim()) return [];
    const cards = (facts.cards || []).filter(card => card.kind !== 'note');
    const named = [
        ...cards.filter(card => cardMentions(card, source) > 0),
        ...cards.filter(card => cardMentions(card, source) === 0 && cardTriggerHits(card, source) > 0),
    ];
    const names = [];
    for (const card of named) {
        for (const name of [card.name, ...card.aliases]) {
            const clean = String(name || '').trim();
            if (clean.length >= 2 && !names.includes(clean)) names.push(clean);
        }
    }
    return names.slice(0, Math.max(1, max));
}

// A line that reaches back without naming what it means: “那天晚上你答应过我的事”, “还记得吗”.
const callbackCue = /答应|约定|承诺|发誓|说好|保证过|许诺|还记得|记不记得|记得吗|那天|那晚|那夜|那次|那一次|当初|当年|上次|上回|以前你|那时候/;
// A line that reaches back to someone's past deed or secret without naming the event or artifact (“你父亲做过的事”).
const deedCue = /做过的事|干过的事|经手|犯下的|瞒着|隐瞒/;
const deedNoise = /做过的事|干过的事|经手|犯下的|瞒着|隐瞒|我不怪你|不怪你|我们|你们|他们|她们|自己|什么|怎么|为什么|事情|的事/g;
const bridgeStopGrams = new Set(['已经', '没有', '自己', '现在', '以前', '之后', '之前', '一起', '知道', '地方', '东西', '时候', '北方', '南边', '留下']);

function extractDeedTerms(source) {
    const stripped = String(source || '').replace(deedNoise, ' ').replace(/[^\p{Script=Han}a-zA-Z0-9]+/gu, ' ');
    const terms = [];
    for (const chunk of stripped.split(/\s+/).filter(Boolean)) {
        const clean = chunk.replace(/^[你我他她它的了在和与把被让对跟向从到]+|[你我他她它的了啊吗呢吧呀]+$/g, '');
        if (clean.length >= 2 && clean.length <= 6 && !terms.includes(clean)) terms.push(clean);
    }
    return terms;
}

function contentGrams(text, excludeTerms = []) {
    const out = new Set();
    let cleaned = String(text || '');
    for (const term of excludeTerms) cleaned = cleaned.replaceAll(term, ' ');
    for (const run of cleaned.match(/\p{Script=Han}{2,}/gu) || []) {
        for (let i = 0; i <= run.length - 2; i++) {
            const gram = run.slice(i, i + 2);
            if (!bridgeStopGrams.has(gram)) out.add(gram);
        }
    }
    return out;
}

// The floors a card's story is on; cards from before floors were kept go by the floors of their changes.
const floorsOf = card => card.floors?.length ? card.floors
    : [...new Set([...Object.values(card.asOf || {}), ...(card.timeline || []).map(item => item.floor)].filter(Number.isInteger))];

// Causal links across cards: when a recalled floor touches an effect/event floor of a thread or card, recall can
// expand 2-hop to pull in its causal origin floor(s) (e.g. #58 ambush → #12 swapped letter).
export function buildCausalFloorLinks(facts) {
    if (!facts?.settings?.enabled) return [];
    const links = [];
    for (const card of facts.cards || []) {
        if (card.kind === 'note') continue;
        const originFloors = cardCausalFloors(card);
        if (!originFloors.length) continue;
        const originSet = new Set(originFloors);
        const effectFloors = [...new Set([...floorsOf(card), ...cardEffectFloors(card)])].filter(floor => !originSet.has(floor));
        if (!effectFloors.length) continue;
        links.push({
            cardId: card.id,
            name: card.name,
            triggerFloors: effectFloors,
            originFloors,
            causeText: String(card.fields?.起因 || '').trim(),
        });
    }
    return links;
}

// 1-hop bridge for indirect deed callbacks (“你父亲做过的事” → 沈砚.备注 mentions “父亲” & “抵押镇民” → 档案 shares “抵押/镇民” & floors).
function bridgeDeedFloors(cards, terms, scopedPeople = []) {
    if (!terms.length) return { names: [], floors: [] };
    const peoplePool = scopedPeople.length ? scopedPeople : cards.filter(card => card.kind === 'person');
    const artifacts = cards.filter(card => ['item', 'thread', 'rule'].includes(card.kind));
    const names = [], floors = [];
    for (const person of peoplePool) {
        // Focus on notes/state where deeds/secrets live, skipping plain possession phrases like “父亲留下的…”.
        const matchedValues = [person.fields?.备注, person.fields?.处境, person.fields?.目标]
            .filter(val => val && terms.some(term => val.includes(term) && !val.includes(`${term}留下`)));
        if (!matchedValues.length) continue;
        const pGrams = contentGrams(matchedValues.join(' '), terms);
        if (!pGrams.size) continue;
        const pFloors = new Set(floorsOf(person));
        for (const artifact of artifacts) {
            const aText = [artifact.name, ...(artifact.aliases || []), ...(artifact.triggers || []), ...Object.values(artifact.fields || {})].join(' ');
            const aGrams = contentGrams(aText, terms);
            let overlap = 0;
            for (const gram of pGrams) if (aGrams.has(gram)) overlap += 1;
            if (!overlap) continue;
            const aFloors = floorsOf(artifact);
            const shared = pFloors.size ? aFloors.filter(floor => pFloors.has(floor)) : aFloors;
            if (!shared.length) continue;
            if (artifact.name.length >= 2 && !names.includes(artifact.name)) names.push(artifact.name);
            floors.push(...shared);
        }
    }
    return { names, floors: [...new Set(floors)].sort((a, b) => b - a) };
}

export function factsRecallHints(facts, text, { maxKeywords = 8, maxFloors = 12, line = '', visible = '', maxNamed = 3 } = {}) {
    const source = String(text || '');
    if (!facts?.settings?.enabled || !(source.trim() || String(line).trim())) return { keywords: [], floors: [], named: [] };
    const cards = (facts.cards || []).filter(card => card.kind !== 'note');
    const keywords = factsRecallKeywords(facts, source, { max: maxKeywords });
    const causalLinks = buildCausalFloorLinks(facts);
    const directCards = cards.filter(card => cardMentions(card, source) > 0 || cardTriggerHits(card, source) > 0);
    // 2-hop entity + causal expansion: direct cards also surface their causal origin floors and linked participants/items.
    const directCausalFloors = [...new Set(directCards.flatMap(card => cardCausalFloors(card)))].sort((a, b) => b - a);
    for (const card of directCards) {
        if (card.kind === 'thread') {
            for (const other of cards) {
                if (other === card || !['person', 'item', 'place'].includes(other.kind)) continue;
                const threadText = [card.fields?.起因, card.fields?.结果, card.fields?.内容, card.fields?.参与者].filter(Boolean).join('\n');
                if (cardMentions(other, threadText) > 0 && other.name.length >= 2 && keywords.length < Math.max(1, maxKeywords) && !keywords.includes(other.name)) {
                    keywords.push(other.name);
                }
            }
        }
    }
    const named = !String(line).trim() ? [] : cards
        .filter(card => (cardMentions(card, line) > 0 || cardTriggerHits(card, line) > 0) && !cardMentions(card, visible))
        .map(card => ({ name: card.name, floors: [...new Set([...floorsOf(card), ...cardCausalFloors(card)])] }))
        .filter(item => item.floors.length)
        .slice(0, Math.max(0, maxNamed));
    const triggeredFloors = cards.filter(card => cardTriggerHits(card, source) > 0).flatMap(card => [...floorsOf(card), ...cardCausalFloors(card)]);
    const hasCallback = callbackCue.test(source), hasDeed = deedCue.test(source);
    if (!hasCallback && !hasDeed) {
        const floors = [...new Set([...triggeredFloors, ...directCausalFloors])].sort((a, b) => b - a).slice(0, maxFloors);
        return {
            keywords,
            floors,
            ...(directCausalFloors.length ? { causalFloors: directCausalFloors } : {}),
            ...(causalLinks.length ? { causalLinks } : {}),
            named,
        };
    }
    const people = cards.filter(card => card.kind === 'person' && cardMentions(card, source) > 0);
    const bridge = hasDeed ? bridgeDeedFloors(cards, extractDeedTerms(source), people) : { names: [], floors: [] };
    for (const name of bridge.names) {
        if (keywords.length < Math.max(1, maxKeywords) && !keywords.includes(name)) keywords.push(name);
    }
    const matchedThreads = !hasCallback ? [] : cards.filter(card => card.kind === 'thread')
        .filter(card => !people.length || people.some(person => cardInvolvesPerson(person, card)));
    const threadCausalFloors = [...new Set(matchedThreads.flatMap(card => cardCausalFloors(card)))];
    const threadFloors = [...new Set(matchedThreads.flatMap(card => [...floorsOf(card), ...cardCausalFloors(card)]))].sort((a, b) => b - a);
    const causalFloors = [...new Set([...directCausalFloors, ...threadCausalFloors])].sort((a, b) => b - a);
    const floors = [...new Set([...triggeredFloors, ...directCausalFloors, ...bridge.floors, ...threadFloors])].slice(0, maxFloors);
    return {
        keywords,
        floors,
        ...(causalFloors.length ? { causalFloors } : {}),
        ...(causalLinks.length ? { causalLinks } : {}),
        named,
    };
}

export function recallText(hits = [], { maxChars = 6000 } = {}) {
    let text = '';
    for (const hit of Array.isArray(hits) ? hits : []) {
        const piece = [hit?.title, hit?.summary, hit?.matchedText, hit?.text].filter(value => typeof value === 'string' && value.trim()).join('\n');
        if (!piece) continue;
        if (text.length + piece.length > maxChars) break;
        text += (text ? '\n' : '') + piece;
    }
    return text;
}

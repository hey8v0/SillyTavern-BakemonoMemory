/**
 * Working-memory current scene frame (当前场景帧), derived locally with 0 LLM requests.
 * Extracts time, location, present characters, departed characters, and immediate state from recent
 * <bakemono> / structured summaries and the latest chat turns so silent characters in the room stay anchored
 * until the scene shifts or they leave. Pure: no DOM, no host, no persistence.
 */
import { cardMatchesName, cardMentions, clip, isSentChatMessage, isUserPersonaCard } from './model.js';

const unknownValue = /^(?:未知|无|暂无|未说明|地点(?:\/状态)?|本[轮楼批]出现角色|在场角色|时间(?:\/时间跨度)?)$/;
const departureVerb = '(?:先行|转身|起身|独自|已经|已|匆匆|推门|拂袖)?(?:离开|离去|走了|告别|告辞|退下|走出|前往|赶往|动身去|回房休息)';
const locationArrivalCue = /(?:来到|抵达|赶到|走进|步入|踏入|回到|转往|潜入)([^\s，。！？；：“”"'、（）()]{2,14})/g;

function cleanToken(value, max = 40) {
    const out = String(value ?? '').replace(/<[^>]+>/g, '').replace(/^[\s★☆【】\[\]()（）「」『』]+|[\s★☆【】\[\]()（）「」『』]+$/g, '').trim();
    if (!out || unknownValue.test(out)) return '';
    return clip(out, max);
}

function splitNames(raw) {
    const cleaned = String(raw || '')
        .replace(/^(?:本[轮楼批]出现角色|在场(?:人物|角色)?|出场(?:人物|角色)?|人物|角色)\s*[：:]\s*/, '')
        .trim();
    if (!cleaned || unknownValue.test(cleaned)) return [];
    return [...new Set(cleaned
        .split(/[、,，/／·&\s]+/)
        .map(item => item.replace(/^[【\[（(「『]+|[】\]）)」』]+$/g, '').replace(/（[^）]*）|\([^)]*\)/g, '').trim())
        .filter(item => item.length >= 1 && item.length <= 24 && !unknownValue.test(item)))];
}

// Parses one structured summary block (<bakemono> header or Markdown bullet metadata) into { time, location, state, people }.
export function parseSummarySceneMeta(raw) {
    const source = String(raw || '').replace(/\r\n/g, '\n');
    if (!source.trim()) return null;
    let time = '', location = '', immediateState = '';
    const people = [];

    // 1. Classic <bakemono> slate header: 【☆『标题』★时间：深夜★青石镇客栈/对峙中|林晚、沈砚☆】
    const headerMatch = source.match(/【[^】\n]*『[^』\n]*』([^】\n]+)】/);
    if (headerMatch) {
        const segments = headerMatch[1].replace(/[☆】]+$/g, '').split('★').map(seg => seg.trim()).filter(Boolean);
        for (const seg of segments) {
            if (/^时间(?:\/时间跨度)?\s*[：:]/.test(seg)) {
                const val = cleanToken(seg.replace(/^时间(?:\/时间跨度)?\s*[：:]\s*/, ''), 40);
                if (val) time = val;
                continue;
            }
            if (/^(?:第?\s*\d+\s*[-–—~至到]?\s*\d*\s*楼|跨度|总跨度)/.test(seg)) continue;
            if (seg.includes('|')) {
                const [left, right] = seg.split('|');
                const locRaw = String(left || '').replace(/^(?:地点(?:\/状态)?|场景)\s*[：:]\s*/, '').trim();
                if (locRaw && !unknownValue.test(locRaw)) {
                    const [locPart, ...stateParts] = locRaw.split(/[\/／]/).map(s => s.trim()).filter(Boolean);
                    if (locPart && !unknownValue.test(locPart)) location = cleanToken(locPart, 32);
                    const stateJoined = stateParts.filter(s => !unknownValue.test(s)).join('·');
                    if (stateJoined) immediateState = cleanToken(stateJoined, 40);
                }
                for (const p of splitNames(right)) if (!people.includes(p)) people.push(p);
                continue;
            }
            if (/^(?:地点|场景)\s*[：:]/.test(seg)) {
                const val = cleanToken(seg.replace(/^(?:地点|场景)\s*[：:]\s*/, ''), 32);
                if (val) location = val;
            }
        }
    }

    // 2. Plain / generic summary metadata lines.
    for (const rawLine of source.split('\n')) {
        const line = rawLine.replace(/<[^>]+>/g, '').replace(/^(?:[-*•➤]|\d+[.、])\s*/, '').trim();
        if (!line) continue;
        let m;
        if (!time && (m = line.match(/^(?:当前)?时间(?:\/时间跨度)?\s*[：:]\s*(.+)$/))) {
            time = cleanToken(m[1], 40);
        } else if (!location && (m = line.match(/^(?:当前)?(?:地点|位置|场景)\s*[：:]\s*(.+)$/))) {
            location = cleanToken(m[1], 32);
        } else if ((m = line.match(/^(?:在场(?:人物|角色)?|本[轮楼批]出现角色)\s*[：:]\s*(.+)$/))) {
            for (const p of splitNames(m[1])) if (!people.includes(p)) people.push(p);
        } else if (!immediateState && (m = line.match(/^(?:即时状态|当前态势|气氛)\s*[：:]\s*(.+)$/))) {
            immediateState = cleanToken(m[1], 40);
        }
    }

    if (!time && !location && !people.length && !immediateState) return null;
    return { time, location, immediateState, people };
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripSummaryTags(raw) {
    return String(raw || '')
        .replace(/<bakemono\b[^>]*>[\s\S]*?<\/bakemono\s*>/gi, ' ')
        .replace(/<summaryDraft\b[^>]*>[\s\S]*?<\/summaryDraft\s*>/gi, ' ')
        .replace(/<(?:thinking|think|reasoning)\b[^>]*>[\s\S]*?<\/(?:thinking|think|reasoning)\s*>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function hasDepartedInProse(card, prose) {
    if (!prose) return false;
    const names = [card.name, ...(card.aliases || [])].map(s => String(s || '').trim()).filter(s => s.length >= 2);
    if (!names.length) return false;
    const pattern = new RegExp(`(?:${names.map(escapeRegExp).join('|')})${departureVerb}`);
    if (!pattern.test(prose)) return false;
    // If they are mentioned again near the very end after leaving, keep them; otherwise treat as departed.
    const tail = prose.slice(-Math.min(80, Math.floor(prose.length / 2)));
    const reentered = new RegExp(`(?:${names.map(escapeRegExp).join('|')})(?:回来|折返|追上来|推门进来)`);
    return !reentered.test(tail);
}

/**
 * Derives the working-memory Current Scene Frame with 0 API calls.
 * `summaries`: optional [{ floorEnd, text }] or raw strings for recent floors; inline <bakemono> inside `chat` is also scanned.
 */
export function deriveSceneFrame({ chat = [], summaries = [], facts = null, userName = '', clockTime = '', lookbackFloors = 6 } = {}) {
    const cards = (facts?.cards || []).filter(card => card.status === 'active');
    const personCards = cards.filter(card => card.kind === 'person');
    const placeCards = cards.filter(card => card.kind === 'place');

    const sentIndices = [];
    for (let i = Math.max(0, chat.length - lookbackFloors * 2); i < chat.length; i++) {
        if (isSentChatMessage(chat[i])) sentIndices.push(i);
    }
    const windowFloors = sentIndices.slice(-Math.max(2, lookbackFloors));
    const minFloor = windowFloors.length ? windowFloors[0] : Math.max(0, chat.length - lookbackFloors);

    // Collect structured scene snapshots in floor order (inline <bakemono> in chat + saved recent summaries).
    const snapshots = [];
    const byFloorSummary = new Map();
    for (const item of Array.isArray(summaries) ? summaries : []) {
        const floor = Number.isInteger(item?.floorEnd) ? item.floorEnd : Number.isInteger(item?.messageId) ? item.messageId : null;
        if (floor == null || floor < minFloor) continue;
        const meta = parseSummarySceneMeta(item.text || item.content || '');
        if (meta) byFloorSummary.set(floor, meta);
    }
    for (const floor of windowFloors) {
        const rawMes = String(chat[floor]?.mes || '');
        const inlineMeta = /<bakemono\b|『[^』]+』.*★/.test(rawMes) ? parseSummarySceneMeta(rawMes) : null;
        const meta = inlineMeta || byFloorSummary.get(floor) || null;
        if (meta) snapshots.push({ floor, ...meta });
    }
    for (const [floor, meta] of [...byFloorSummary.entries()].sort((a, b) => a[0] - b[0])) {
        if (!snapshots.some(item => item.floor === floor)) snapshots.push({ floor, ...meta });
    }
    snapshots.sort((a, b) => a.floor - b.floor);

    const latestTwoFloors = windowFloors.slice(-2);
    const latestProse = latestTwoFloors.map(floor => stripSummaryTags(chat[floor]?.mes || '')).filter(Boolean).join('\n');

    let time = '';
    let location = '';
    let immediateState = '';
    let anchorFloor = -1;
    let sceneChanged = false;
    const stickyPeople = new Set();

    for (const snap of snapshots) {
        if (snap.time) time = snap.time;
        if (snap.location) {
            if (location && snap.location !== location && !snap.location.includes(location) && !location.includes(snap.location)) {
                sceneChanged = true;
                stickyPeople.clear();
            }
            location = snap.location;
            anchorFloor = snap.floor;
        }
        if (snap.immediateState) immediateState = snap.immediateState;
        for (const name of snap.people) stickyPeople.add(name);
    }

    // Check if the latest 2 turns' prose moved to a different known place card after the last summary snapshot.
    const latestSnapFloor = snapshots.at(-1)?.floor ?? -1;
    const postSnapProse = latestTwoFloors.filter(floor => floor > latestSnapFloor).map(floor => stripSummaryTags(chat[floor]?.mes || '')).filter(Boolean).join('\n');
    if (postSnapProse) {
        for (const place of placeCards) {
            if (cardMentions(place, postSnapProse) > 0) {
                if (location && !cardMatchesName(place, location) && !location.includes(place.name) && !place.name.includes(location)) {
                    sceneChanged = true;
                    stickyPeople.clear();
                }
                location = place.name;
                break;
            }
        }
        if (!location) {
            const match = [...postSnapProse.matchAll(locationArrivalCue)].at(-1);
            if (match?.[1]) location = cleanToken(match[1], 24);
        }
    } else if (!location && latestProse) {
        const hitPlace = placeCards.find(place => cardMentions(place, latestProse) > 0);
        if (hitPlace) location = hitPlace.name;
    }

    if (!time && clockTime) {
        time = cleanToken(String(clockTime).replace(/^当前剧情时间[：:]\s*/, '').replace(/。.*$/, ''), 40);
    }

    // Resolve present & departed character cards.
    const departedNames = [];
    const presentNames = [];
    const addPresent = name => { if (name && !presentNames.includes(name)) presentNames.push(name); };

    for (const card of personCards) {
        const inLatest = cardMentions(card, latestProse) > 0;
        const inSticky = [...stickyPeople].some(name => cardMatchesName(card, name) || name.includes(card.name) || card.name.includes(name));
        const isUser = isUserPersonaCard(card, userName) && !!(latestProse || stickyPeople.size);
        if (!inLatest && !inSticky && !isUser) continue;
        if (!isUser && hasDepartedInProse(card, postSnapProse || latestProse)) {
            departedNames.push(card.name);
            continue;
        }
        addPresent(card.name);
    }
    // Also keep raw names from structured summary headers even before their person card is consolidated!
    for (const rawName of stickyPeople) {
        const matchedCard = personCards.find(card => cardMatchesName(card, rawName));
        if (matchedCard) continue;
        const leftRe = rawName.length >= 2 ? new RegExp(`${escapeRegExp(rawName)}${departureVerb}`) : null;
        if (leftRe && leftRe.test(postSnapProse || latestProse)) continue;
        addPresent(rawName);
    }

    const placeCard = location ? placeCards.find(place => cardMatchesName(place, location) || location.includes(place.name) || place.name.includes(location)) || null : null;

    return {
        time,
        location,
        placeCardId: placeCard?.id || null,
        presentNames: presentNames.slice(0, 10),
        departedNames,
        immediateState,
        sceneChanged,
        anchorFloor,
        hasSignal: !!(time || location || presentNames.length || immediateState),
    };
}

export function formatSceneFrameLine(frame) {
    if (!frame?.hasSignal) return '';
    // Only render the compact header line when there is concrete spatial/temporal/state context or >=1 anchored character from structured metadata.
    if (!frame.location && !frame.time && !frame.immediateState) return '';
    const parts = [
        frame.time ? `时间 ${frame.time}` : '',
        frame.location ? `地点 ${frame.location}` : '',
        frame.presentNames?.length ? `在场 ${frame.presentNames.join('、')}` : '',
        frame.immediateState ? `态势 ${frame.immediateState}` : '',
    ].filter(Boolean);
    return parts.length ? `当前场景帧：${parts.join(' · ')}` : '';
}

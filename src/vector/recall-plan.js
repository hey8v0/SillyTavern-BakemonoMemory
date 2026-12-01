import { getMatchedPhrases } from './matched-phrases.js';

const score = item => Number(item.hybridScore ?? item.rerankScore ?? item.score ?? 0);
const compare = (a, b) => Number(!!b.guaranteed) - Number(!!a.guaranteed) || score(b) - score(a)
    || Number(b.embeddingScore ?? b.similarity ?? 0) - Number(a.embeddingScore ?? a.similarity ?? 0)
    || Number(b.messageId || 0) - Number(a.messageId || 0) || String(a.id).localeCompare(String(b.id));
const sourceKey = item => item.isSavedSummary || item.memoryHash
    ? `memory:${item.memoryHash || item.id}` : `floor:${item.messageId}`;
const normalText = text => String(text || '').normalize('NFKC').replace(/\s+/g, ' ').trim();

// The cards a line names (factsRecallHints): per card the closest sources among its floors are marked, so they come
// back whatever the similarity says. Few on purpose: this makes sure the old story is there, it does not fill the slots.
export function markNamedRecords(records, named, { perCard = 2, total = 3 } = {}) {
    let left = Math.max(0, total);
    const taken = new Set();
    for (const { name, floors } of named || []) {
        const wanted = new Set(floors);
        const onCard = records.filter(record => [record.messageId, ...(record.sourceMessageIds || [])].some(floor => wanted.has(Number(floor))))
            .sort((a, b) => Number(b.embeddingScore || 0) - Number(a.embeddingScore || 0));
        let picked = 0;
        for (const record of onCard) {
            if (left <= 0 || picked >= perCard) break;
            const key = sourceKey(record);
            if (taken.has(key)) continue;
            taken.add(key);
            record.guaranteed = name;
            picked++;
            left--;
        }
    }
    return records;
}

// One group per floor (or per saved summary): the floor's inline summary and its cleaned body travel together.
export function groupRecallCandidates(candidates, records, bodies, limit, config = {}, queries = []) {
    const related = new Map();
    for (const record of records) {
        const key = sourceKey(record);
        if (!related.has(key)) related.set(key, []);
        related.get(key).push(record);
    }
    const groups = new Map();
    for (const item of candidates) {
        const key = sourceKey(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    return [...groups.entries()].map(([key, matches]) => {
        const best = matches.slice().sort(compare)[0];
        const siblings = related.get(sourceKey(best)) || [];
        const independent = !!(best.isSavedSummary || best.memoryHash);
        const summary = matches.filter(r => r.kind === 'summary').sort(compare)[0]
            || siblings.find(r => r.kind === 'summary');
        const bodyText = !independent && siblings.some(r => r.kind !== 'summary') ? String(bodies.get(Number(best.messageId)) || '').trim() : '';
        const label = best.role === 'user' ? '用户' : best.isHidden ? '隐藏楼层' : '助手';
        return { ...best, sourceGroup: key, rerankScore: score(best), score: score(best), matchedText: best.text,
            matchedChunks: matches.length,
            bodyText, bodyTitle: `${label} #${best.messageId}`,
            bodyPhrases: bodyText ? getMatchedPhrases({ text: bodyText }, queries, []) : [],
            summaryText: String(summary?.text || best.summary || '').trim(),
            summaryTitle: independent ? best.title : `${best.role === 'user' ? '用户摘要' : best.isHidden ? '隐藏摘要' : '助手摘要'} #${best.messageId}`,
        };
    }).sort(compare).slice(0, limit);
}

const heading = '## 向量召回记忆\n';
export function recallHitHeader(hit) {
    const tier = hit.recallTier === 'full' ? '全文' : hit.recallTier === 'event' ? '整段' : '摘要';
    return `- 来源：${hit.title}（${tier}，重排 ${hit.rerankScore ?? hit.score ?? 0}，相似度 ${hit.similarity ?? 0}）\n`;
}
export function renderRecallPlan(hits) {
    return hits.length ? heading + hits.map(hit => recallHitHeader(hit) + hit.text).join('\n\n') : '';
}

export function recallLimits(config = {}) {
    const count = (value, fallback) => Math.max(0, Math.floor(Number(value ?? fallback)) || 0);
    return {
        maxSummary: count(config.maxSummaryRecall, 4),
        maxFull: count(config.fullRecallCount, 2),
        threshold: Math.max(0, Number(config.rerankThreshold ?? .45)),
        cap: Math.max(1000, Number(config.recallSafetyChars ?? 12000) || 12000),
        maxEvents: count(config.eventRecallCount, 2),
    };
}

// The chapter a floor belongs to: the one that lists it, or holds it in its range; the narrowest if several do.
function chapterOf(events, floor) {
    const span = event => Number(event.sourceEnd) - Number(event.sourceStart);
    const listed = events.filter(event => event.sourceMessageIds?.includes(floor));
    const pool = listed.length ? listed : events.filter(event => floor >= Number(event.sourceStart) && floor <= Number(event.sourceEnd));
    return pool.slice().sort((a, b) => span(a) - span(b))[0] || null;
}

// Summaries and full texts have their own counts. Nothing is cut: an item that would push the injection over the
// safety cap is left out whole (a full text first falls back to the floor's summary). A saved chapter (阶段或多次总结) is
// long, so it comes only when it matches well, with a count of its own. `events`: the saved chapters not injected every
// round; a floor that matches well, or that the line names, brings its chapter once.
export function selectRecallPlan(groups, config = {}, { isCurrent = () => true, events = [], causalLinks = [], causalPool = null } = {}) {
    const { maxSummary, maxFull, threshold, cap, maxEvents } = recallLimits(config);
    const hits = [], decisions = [], seen = new Set();
    let summaries = 0, fulls = 0, chapters = 0, causalExpanded = 0, used = heading.length;
    for (const group of groups) {
        const decision = { ...group, recallTier: 'dropped', decisionReason: '' };
        decisions.push(decision);
        const drop = reason => { decision.decisionReason = reason; };
        if (!isCurrent(group)) { drop('来源已变化'); continue; }
        // A floor the line names and that has no summary comes with its body, or it would not come at all.
        const closeEnough = !!group.bodyText && (group.rerankScore >= threshold || (!!group.guaranteed && !group.summaryText));
        const isChapter = !!group.isSavedSummary && ['stage', 'epic'].includes(group.summaryType);
        const strongChapter = isChapter && (group.rerankScore >= threshold || !!group.guaranteed);
        const options = [];
        if (isChapter) { if (strongChapter && chapters < maxEvents) options.push('event'); }
        else {
            if (closeEnough && fulls < maxFull) options.push('full');
            if (group.summaryText && summaries < maxSummary) options.push('summary');
        }
        if (!options.length) {
            drop(isChapter ? (strongChapter ? `整段已满 ${maxEvents} 段` : '这段总结不够像')
                : !group.summaryText && !group.bodyText ? '没有可用内容'
                : !group.summaryText && seen.has(`text:${normalText(group.bodyText)}`) ? '相同内容已经带上'
                : group.summaryText ? `摘要已满 ${maxSummary} 条`
                : closeEnough ? `正文已满 ${maxFull} 条，这一楼没有摘要`
                : '这一楼没有摘要，正文又不够像');
            continue;
        }
        let chosen = null, reason = '';
        for (const tier of options) {
            const text = tier === 'full' ? group.bodyText : group.summaryText;
            const identity = `${group.memoryHash ? group.sourceGroup : 'text'}:${normalText(text)}`;
            if (seen.has(identity)) { reason = '相同内容已经带上'; continue; }
            const hit = { ...group, text, kind: tier === 'full' ? 'message' : 'summary', recallTier: tier,
                title: tier === 'full' ? group.bodyTitle : group.summaryTitle, truncated: false,
                score: Number(group.rerankScore.toFixed(4)), rerankScore: Number(group.rerankScore.toFixed(4)),
                similarity: Number(Number(group.embeddingScore ?? group.similarity ?? 0).toFixed(4)),
            };
            const cost = (hits.length ? 2 : 0) + recallHitHeader(hit).length + text.length;
            if (used + cost > cap) { reason = `放不下：超过保险上限 ${cap} 字`; continue; }
            chosen = { hit, cost, identity };
            break;
        }
        if (!chosen) { drop(reason); continue; }
        const { hit } = chosen;
        hit.decisionReason = hit.recallTier === 'event' ? '这段总结本身够像'
            : hit.recallTier === 'full' ? '够像，带正文'
            : !group.bodyText ? (group.isSavedSummary || group.memoryHash ? '已存的总结' : '带摘要')
            : !closeEnough ? '没到带正文的程度，带摘要'
            : fulls >= maxFull ? `正文已满 ${maxFull} 条，带摘要`
            : '正文放不下或重复，带摘要';
        if (group.guaranteed) hit.decisionReason = `点名「${group.guaranteed}」，保底带上；${hit.decisionReason}`;
        hit.preview = hit.text.slice(0, 220);
        seen.add(chosen.identity);
        used += chosen.cost;
        decision.recallTier = hit.recallTier; decision.decisionReason = hit.decisionReason; decision.truncated = false;
        hits.push(hit);
        if (hit.recallTier === 'full') fulls++; else if (hit.recallTier === 'event') chapters++; else summaries++;
    }
    // 2-hop causal expansion: when a recalled floor touches an event/effect floor of a card with causal origin floors,
    // pull in the causal origin floor's summary (or body when no summary exists and full slots allow) within safety cap.
    if (Array.isArray(causalLinks) && causalLinks.length && causalPool instanceof Map && (maxSummary > 0 || maxFull > 0)) {
        const hitFloors = new Set(hits.filter(h => !h.memoryHash && !h.isSavedSummary && Number.isInteger(Number(h.messageId))).map(h => Number(h.messageId)));
        for (const hitFloor of [...hitFloors]) {
            if (causalExpanded >= 2) break;
            for (const link of causalLinks) {
                if (causalExpanded >= 2) break;
                if (!Array.isArray(link?.triggerFloors) || !link.triggerFloors.includes(hitFloor)) continue;
                for (const originFloor of link.originFloors || []) {
                    if (causalExpanded >= 2) break;
                    const floorNo = Number(originFloor);
                    if (!Number.isInteger(floorNo) || hitFloors.has(floorNo)) continue;
                    const candidate = causalPool.get(floorNo);
                    if (!candidate || !isCurrent(candidate)) continue;
                    const canSummary = !!candidate.summaryText && (summaries < maxSummary || (maxSummary > 0 && causalExpanded < 1));
                    const canFull = !canSummary && !!candidate.bodyText && fulls < maxFull;
                    if (!canSummary && !canFull) continue;
                    const tier = canSummary ? 'summary' : 'full';
                    const text = tier === 'full' ? candidate.bodyText : candidate.summaryText;
                    const identity = `text:${normalText(text)}`;
                    if (!text || seen.has(identity)) continue;
                    const baseScore = Number((candidate.rerankScore ?? candidate.score ?? 0.5).toFixed(4));
                    const item = {
                        ...candidate,
                        text,
                        kind: tier === 'full' ? 'message' : 'summary',
                        recallTier: tier,
                        title: tier === 'full' ? candidate.bodyTitle : candidate.summaryTitle,
                        truncated: false,
                        score: baseScore,
                        rerankScore: baseScore,
                        similarity: Number(Number(candidate.embeddingScore ?? candidate.similarity ?? 0).toFixed(4)),
                        preview: text.slice(0, 220),
                        decisionReason: `因果扩展：「${link.name}」起因（由第 ${hitFloor} 楼追溯）`,
                    };
                    const cost = (hits.length ? 2 : 0) + recallHitHeader(item).length + text.length;
                    if (used + cost > cap) {
                        decisions.push({ ...item, recallTier: 'dropped', decisionReason: `放不下：超过保险上限 ${cap} 字` });
                        continue;
                    }
                    seen.add(identity);
                    hitFloors.add(floorNo);
                    used += cost;
                    causalExpanded++;
                    if (tier === 'full') fulls++; else summaries++;
                    hits.push(item);
                    const existingDecision = decisions.find(d => d.sourceGroup === item.sourceGroup);
                    if (existingDecision) Object.assign(existingDecision, item);
                    else decisions.push({ ...item });
                }
            }
        }
    }
    for (const hit of [...hits]) {
        if (chapters >= maxEvents) break;
        if (hit.memoryHash || hit.isSavedSummary || !(hit.guaranteed || hit.rerankScore >= threshold)) continue;
        const event = chapterOf(events, Number(hit.messageId));
        if (!event) continue;
        const sourceGroup = `memory:${event.hash}`, identity = `${sourceGroup}:${normalText(event.text)}`;
        if (seen.has(identity) || seen.has(`text:${normalText(event.text)}`)) continue;
        seen.add(identity);
        const item = { id: event.id, kind: 'summary', recallTier: 'event', messageId: event.messageId, memoryHash: event.hash, sourceGroup, isSavedSummary: true, summaryType: event.type,
            sourceMessageIds: event.sourceMessageIds, sourceStart: event.sourceStart, sourceEnd: event.sourceEnd, title: event.title, text: event.text, matchedText: event.text, preview: event.text.slice(0, 220),
            truncated: false, score: hit.rerankScore, rerankScore: hit.rerankScore, similarity: hit.similarity, decisionReason: `第 ${hit.messageId} 楼够像，带上它所在的整段` };
        const cost = (hits.length ? 2 : 0) + recallHitHeader(item).length + event.text.length;
        if (used + cost > cap) { decisions.push({ ...item, recallTier: 'dropped', decisionReason: `放不下：超过保险上限 ${cap} 字` }); continue; }
        used += cost;
        chapters++;
        hits.push(item);
        decisions.push({ ...item });
    }
    hits.sort((a, b) => Number(a.messageId) - Number(b.messageId) || String(a.id).localeCompare(String(b.id)));
    return { hits, decisions, text: renderRecallPlan(hits) };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactsUpdate, cardCausalFloors, createDefaultFacts, extractFloorRefs, findCard, undoFactsUpdate } from '../src/facts/model.js';
import { deriveSceneFrame, formatSceneFrameLine, parseSummarySceneMeta } from '../src/facts/scene-frame.js';
import { cleanFloorEvidenceText, selectEvidenceSnippets } from '../src/facts/evidence.js';
import { renderFactsSection } from '../src/facts/injection.js';
import { buildDeepFactsPrompt, buildFactsPrompt } from '../src/facts/prompt.js';
import { buildCausalFloorLinks, factsRecallHints, recallText } from '../src/facts/recall.js';
import { shouldSkipRoutineRecall } from '../src/vector/recall-gate.js';
import { computeHybridRerankScore } from '../src/vector/hybrid-retrieval.js';
import { extractRerankModelCandidates, getCustomRerankUrl } from '../src/vector/provider-config.js';
import { createFactsUi } from '../src/features/facts-ui.js';
import { createRequestCounts } from '../src/features/request-counts.js';
import { factsRuntime } from './helpers/facts-runtime.mjs';
import { recallFixture } from './helpers/recall-fixture.mjs';
import { getHash } from '../src/shared/text.js';

test('Upgrade 1: person cards track 认知 & 偏好 without hearsay stripping, enforce time order, anchor {{user}}, and inject anti-omniscience guardrails', () => {
    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            {
                kind: 'person',
                name: '陆昭',
                fields: {
                    处境: '在青石镇客栈落脚',
                    认知: '不知沈砚就是当年救她的黑衣人',
                    偏好: '不吃香菜；讨厌别人翻看她的旧怀表',
                },
            },
            {
                kind: 'person',
                name: '沈砚',
                fields: {
                    处境: '在客栈柜台擦杯子',
                    认知: '沈砚以为铜钥匙还在青石手里；隐瞒了自己左肩的旧伤',
                    偏好: '习惯坐在靠窗能看见街口的位置',
                },
            },
            {
                kind: 'person',
                name: '阿砚',
                fields: {
                    处境: '守在北门驿站',
                    认知: '误以为商队改道是掌柜临时起意',
                },
            },
            {
                kind: 'relationship',
                name: '陆昭与沈砚',
                fields: { 双方: '陆昭 与 沈砚', 当前关系: '互相试探的同行者', 态度: '陆昭信赖沈砚 / 沈砚暗中护着陆昭' },
            },
        ],
    }, { floorFrom: 2, floorTo: 10 });

    const shen = findCard(facts.cards, '沈砚');
    assert.match(shen.fields.认知, /沈砚以为铜钥匙还在青石手里/, 'epistemic beliefs stay in 认知 instead of being moved to 备注');
    assert.equal(shen.fields.备注, '');

    // Later floor updates 认知, and an older backfilled floor cannot revert 认知 back to ignorance.
    applyFactsUpdate(facts, {
        cards: [{ kind: 'person', name: '陆昭', fields: { 认知: '已认出沈砚就是当年的黑衣人' } }],
    }, { floorFrom: 28, floorTo: 30 });
    applyFactsUpdate(facts, {
        cards: [{ kind: 'person', name: '陆昭', fields: { 认知: '完全不知道黑衣人是谁' } }],
    }, { floorFrom: 4, floorTo: 6 });

    const lu = findCard(facts.cards, '陆昭');
    assert.equal(lu.fields.认知, '已认出沈砚就是当年的黑衣人');
    assert.ok(lu.timeline.some(item => item.field === '认知' && !item.past), 'forward epistemic shift recorded in timeline');
    assert.ok(lu.timeline.some(item => item.field === '认知' && item.past && item.floor === 6), 'backfilled old epistemic state recorded as past');

    // Dialogue only uses “你” and “我” without naming 陆昭, yet userName keeps 陆昭 + 陆昭与沈砚 in 当前局面!
    const section = renderFactsSection(facts, {
        scene: '沈砚递给你一碗热汤。\n我接过碗吹了吹热气。',
        recent: '几天前阿砚从驿站捎来口信。',
        recalled: '',
        userName: '陆昭',
    }, { budgetChars: 6000 });

    assert.ok(section.plan.full.includes('陆昭'), 'protagonist card anchored in scene');
    assert.ok(section.plan.full.includes('沈砚'));
    assert.ok(section.plan.full.includes('陆昭与沈砚'), 'relationship between {{user}} and scene NPC co-selected in full');
    assert.match(section.text, /人物 陆昭：.*偏好 不吃香菜/);
    assert.match(section.text, /严禁让角色提前知晓或说出其不知情、被隐瞒的事实/, 'anti-god-mode guardrail injected');
    assert.match(section.text, /人物 阿砚：处境 守在北门驿站；认知 误以为商队改道是掌柜临时起意/, '1-line related tier also retains 认知');

    // buildFactsPrompt also brings the protagonist card and user header when userName is given.
    const built = buildFactsPrompt(facts, '沈砚替你挡下了门外的盘问。', { userName: '陆昭' });
    assert.match(built.prompt, /当前主角／玩家角色：陆昭/);
    assert.ok(built.cardIds.includes(lu.id));
    assert.ok(built.cardIds.includes(findCard(facts.cards, '陆昭与沈砚').id));
});

test('Upgrade 2: 0-request 当前场景帧 anchors silent characters until departure or scene shift, and thread cards track 起因/结果 causal floors', () => {
    const meta = parseSummarySceneMeta('<bakemono><details><summary>📋 剧情摘要</summary>【☆『正文摘要』★时间：冬夜三更★青石镇客栈/压低声音密谈|林晚、沈砚、阿砚☆】</details></bakemono>');
    assert.deepEqual(meta, {
        time: '冬夜三更',
        location: '青石镇客栈',
        immediateState: '压低声音密谈',
        people: ['林晚', '沈砚', '阿砚'],
    });

    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            { kind: 'person', name: '林晚', fields: { 处境: '在客栈', 性格: '敏锐' } },
            { kind: 'person', name: '沈砚', fields: { 处境: '在客栈', 性格: '沉稳' } },
            { kind: 'person', name: '阿砚', fields: { 处境: '在客栈', 性格: '急躁' } },
            { kind: 'place', name: '青石镇客栈', fields: { 描述: '镇口老店', 常在此处: '掌柜' } },
            { kind: 'place', name: '北城码头', fields: { 描述: '货运渡口', 常在此处: '船夫' } },
            {
                kind: 'thread',
                name: '商队遇袭',
                fields: {
                    内容: '追查黑松林伏击幕后主使',
                    状态: '未了',
                    起因: '第 12 楼路线信被掌柜调包',
                    结果: '第 58 楼商队在黑松林遇袭受损',
                    参与者: '林晚、沈砚',
                },
            },
        ],
    }, { floorFrom: 10, floorTo: 58 });

    const thread = findCard(facts.cards, '商队遇袭');
    assert.deepEqual(extractFloorRefs('第 12 楼路线信被调包，波及 #15 与第 18–20 楼'), [12, 15, 18, 19, 20]);
    assert.deepEqual(cardCausalFloors(thread), [12]);

    // 1) Quiet turns in the same room: 沈砚 & 阿砚 are not named in the last 2 messages, yet sceneFrame keeps them in full!
    const chatSameRoom = [
        { is_user: false, mes: '三人围坐在桌边。<bakemono>【☆『第1楼：夜谈』★时间：冬夜三更★青石镇客栈/密谈|林晚、沈砚、阿砚☆】</bakemono>' },
        { is_user: true, mes: '“这封信看着不对劲。”' },
        { is_user: false, mes: '林晚把信纸凑到烛火旁细看。' },
    ];
    const frame1 = deriveSceneFrame({ chat: chatSameRoom, facts });
    assert.equal(frame1.location, '青石镇客栈');
    assert.deepEqual(frame1.presentNames.sort(), ['林晚', '沈砚', '阿砚'].sort());
    assert.match(formatSceneFrameLine(frame1), /当前场景帧：时间 冬夜三更 · 地点 青石镇客栈/);

    const rendered1 = renderFactsSection(facts, { scene: '“这封信看着不对劲。”\n林晚把信纸凑到烛火旁细看。', recent: '', recalled: '', sceneFrame: frame1 }, { budgetChars: 6000 });
    assert.ok(rendered1.plan.full.includes('沈砚') && rendered1.plan.full.includes('阿砚'), 'silent characters in the room stay in full scene');
    assert.ok(rendered1.plan.full.includes('青石镇客栈'), 'current place card anchored in full scene');
    assert.match(rendered1.text, /当前场景帧：时间 冬夜三更 · 地点 青石镇客栈/);

    // 2) Explicit departure: 阿砚 leaves the inn -> demoted out of full scene even though his name was in the latest message!
    const chatDeparted = [
        ...chatSameRoom,
        { is_user: false, mes: '阿砚起身告别，推门离开了客栈。林晚合上信封。' },
    ];
    const frame2 = deriveSceneFrame({ chat: chatDeparted, facts });
    assert.ok(!frame2.presentNames.includes('阿砚'));
    assert.ok(frame2.departedNames.includes('阿砚'));
    const rendered2 = renderFactsSection(facts, { scene: '林晚把信纸凑到烛火旁细看。\n阿砚起身告别，推门离开了客栈。林晚合上信封。', recent: '', recalled: '', sceneFrame: frame2 }, { budgetChars: 6000 });
    assert.ok(!rendered2.plan.full.includes('阿砚'), 'departed character steps down from full scene');
    assert.ok(rendered2.plan.short.includes('阿砚'), 'still shown briefly as 1-line context for that turn');

    // 3) Scene switch to 北城码头 clears sticky characters from 青石镇客栈.
    const chatMoved = [
        ...chatSameRoom,
        { is_user: true, mes: '我们连夜赶到北城码头。' },
        { is_user: false, mes: '林晚站在北城码头的栈桥上吹着江风。' },
    ];
    const frame3 = deriveSceneFrame({ chat: chatMoved, facts });
    assert.equal(frame3.location, '北城码头');
    assert.equal(frame3.sceneChanged, true);
    assert.deepEqual(frame3.presentNames, ['林晚']);
});

test('Upgrade 3: Deep Consolidation automatically slices cleaned raw floor evidence for conflicts & churn, while keeping shallow lastRequest intact', async () => {
    const r = factsRuntime({ every: 3, summaries: 3, floors: 14 });
    r.chat[4].mes = '<thinking>推理过程</thinking>沈砚当着青石的面说钥匙掉进了河里，背地里却把真正的铜钥匙塞进了林晚的大衣口袋。<bakemono>【☆『第4楼』★时间：傍晚★河岸|林晚、沈砚、青石☆】摘要误写成铜钥匙掉进河里。</bakemono>';
    r.chat[6].mes = '林晚摸到大衣口袋里冰凉的铜钥匙，没有声张，默认替沈砚瞒下了这件事。';

    applyFactsUpdate(r.state.facts, {
        cards: [
            { kind: 'person', name: '林晚', fields: { 处境: '在河岸', 认知: '知道铜钥匙在自己口袋里' } },
            { kind: 'item', name: '铜钥匙', fields: { 持有者: '林晚', 描述: '外公留下的钥匙' } },
        ],
        conflicts: [{ name: '铜钥匙', field: '持有者', says: '第 4 楼摘要写钥匙掉进了河里' }],
    }, { floorFrom: 2, floorTo: 6, mentionFloors: () => [4, 6] });

    assert.doesNotMatch(cleanFloorEvidenceText(r.chat[4].mes), /推理过程|摘要误写/);
    const snippets = selectEvidenceSnippets(r.state.facts, r.chat);
    assert.ok(snippets.some(s => s.floor === 4 && /塞进了林晚的大衣口袋/.test(s.text)), 'raw floor 4 prose extracted cleanly without <bakemono> or <thinking>');

    const deepPrompt = buildDeepFactsPrompt(r.state.facts, '第一章阶段总结', { currentFloor: 6, evidence: snippets });
    assert.match(deepPrompt.prompt, /原文证据核查/);
    assert.match(deepPrompt.prompt, /第 4 楼正文（核对冲突「铜钥匙·持有者」）：.*塞进了林晚的大衣口袋/);

    const stage = { hash: 'stage-ev-1', type: 'stage', content: '第一章总结', contentHash: getHash('第一章总结'), sourceMessageIds: [2, 4, 6] };
    r.state.stageSummaries.push(stage);
    const task = await r.controller.runDeepManual();
    assert.ok(task);
    assert.match(task.label, /原文核查/);
    assert.ok(task.metadata.factsEvidenceFloors.includes(4));

    r.setResult(args => {
        args.onUsage?.({ input: 1200, output: 90, reasoning: 0 });
        return '<factCards>{"cards":[{"kind":"item","name":"铜钥匙","fields":{"持有者":"林晚"}}]}</factCards>';
    });
    await r.queue.processTaskQueue();
    assert.deepEqual(r.controller.lastRequest().evidenceFloors, task.metadata.factsEvidenceFloors);

    const root = { innerHTML: '' };
    createFactsUi({ documentRef: { getElementById: () => root }, getState: () => r.state, controller: r.controller, escapeHtml: v => String(v ?? '') }).render();
    assert.match(root.innerHTML, /上次深度整理（回翻第 4.*楼原文）/);
});

test('Upgrade 4: Active Recall gates routine banter (0 API calls), supports /v1/rerank with safe fallback, and expands 2-hop causal origins (#58 -> #12)', async () => {
    // 1) Pure recall gate checks
    assert.equal(shouldSkipRoutineRecall({ userLines: ['嗯，好的'], gateEnabled: true }).skip, true);
    assert.equal(shouldSkipRoutineRecall({ userLines: ['点点头'], gateEnabled: true }).skip, true);
    assert.equal(shouldSkipRoutineRecall({ userLines: ['嗯？'], gateEnabled: true }).skip, false, 'question mark is not skipped');
    assert.equal(shouldSkipRoutineRecall({ userLines: ['老周'], factsHints: { named: [{ name: '老周', floors: [2] }] }, gateEnabled: true }).skip, false, 'named card is not skipped');
    assert.equal(shouldSkipRoutineRecall({ userLines: ['嗯，好的'], gateEnabled: false }).skip, false, 'gate toggle off runs every turn');

    // 2) Provider URL & model candidate helpers + Stage A score boosts
    assert.equal(getCustomRerankUrl('https://api.siliconflow.cn/v1'), 'https://api.siliconflow.cn/v1/rerank');
    assert.equal(getCustomRerankUrl('https://api.jina.ai/v1/rerank'), 'https://api.jina.ai/v1/rerank');
    assert.deepEqual(extractRerankModelCandidates({ data: [{ id: 'gpt-4o' }, { id: 'BAAI/bge-reranker-v2-m3' }] }), ['BAAI/bge-reranker-v2-m3']);
    const baseScore = computeHybridRerankScore({ embeddingScore: 0.4, lexicalScore: 0.2, keywordHits: 0 });
    const boostedScore = computeHybridRerankScore({ embeddingScore: 0.4, lexicalScore: 0.2, keywordHits: 0, causalHit: true, sceneEntityHits: 2 });
    assert.ok(boostedScore > baseScore + 0.1, `${boostedScore} > ${baseScore}`);

    // 3) End-to-end 2-hop causal expansion + on-demand gate + /v1/rerank API & fallback
    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            { kind: 'item', name: '密信', fields: { 持有者: '掌柜', 描述: '写着商队行进路线的火漆信' } },
            {
                kind: 'thread',
                name: '商队遇袭',
                fields: {
                    内容: '查明黑松林伏击真相',
                    状态: '未了',
                    起因: '第 0 楼掌柜在茶水里下药并调包密信',
                    结果: '第 4 楼商队在黑松林遭到埋伏',
                    参与者: '林晚、沈砚',
                },
            },
        ],
    }, { floorFrom: 0, floorTo: 4, mentionFloors: card => card.name === '密信' ? [0] : [4] });

    assert.equal(buildCausalFloorLinks(facts).length, 1);
    assert.deepEqual(buildCausalFloorLinks(facts)[0].originFloors, [0]);
    assert.deepEqual(buildCausalFloorLinks(facts)[0].triggerFloors, [4]);

    const chat = [
        { is_user: false, mes: '夜深人静时，掌柜偷偷拆开火漆，把密信换成了假信。<bakemono>第 0 楼：掌柜趁夜调包了密信。</bakemono>' },
        { is_user: true, mes: '出发吧。' },
        { is_user: false, mes: '商队抵达黑松林谷口休整，前哨回报林中寂静异常。<bakemono>第 2 楼：商队进入黑松林谷口前休整。</bakemono>' },
        { is_user: true, mes: '继续赶路。' },
        { is_user: false, mes: '商队行至黑松林峡谷时突然箭如雨下，遭遇埋伏重创。<bakemono>第 4 楼：商队在黑松林峡谷遭遇埋伏受损。</bakemono>' },
        { is_user: true, mes: '后来呢。' },
        { is_user: false, mes: '众人在破庙里包扎伤口。' },
        { is_user: true, mes: '先歇一晚。' },
        { is_user: false, mes: '天快亮了，篝火渐渐熄灭。' },
        { is_user: true, mes: '好呀' }, // Turn A: routine banter -> gated!
    ];

    const counts = createRequestCounts();
    let rewriteCalls = 0;
    let rerankCalls = 0;
    let shouldFailRerank = false;

    const fetchImpl = async (url, init) => {
        if (String(url).endsWith('/rerank')) {
            rerankCalls += 1;
            if (shouldFailRerank) return new Response('upstream error', { status: 502 });
            const body = JSON.parse(init.body);
            // Floor 4 (“遭遇埋伏”) scores highest (0.96 -> full slot), Floor 2 (“黑松林谷口”) scores second (0.72 -> summary slot), Floor 0 has 0 lexical overlap (not even in candidates, or lowest).
            const results = body.documents.map((doc, index) => ({
                index,
                relevance_score: /遭遇埋伏/.test(doc) ? 0.96 : /黑松林/.test(doc) ? 0.72 : 0.12,
            }));
            return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected fetch ${url}`);
    };

    const f = recallFixture(chat, {
        contextWindowMessages: 3,
        embeddingThreshold: 0.35,
        rerankThreshold: 0.4,
        maxSummaryRecall: 1,
        fullRecallCount: 1,
        queryMode: 'model-required',
        rerankMode: 'api',
        rerankCustomApi: { baseUrl: 'https://api.example.test/v1', apiKey: 'k', model: 'BAAI/bge-reranker-v2-m3' },
    }, {
        fetchImpl,
        recordRequest: counts.record,
        rewriteWithTavern: async () => {
            rewriteCalls += 1;
            return 'INTENT: 追查黑松林埋伏\nQ1: 商队在黑松林遭遇埋伏的经过';
        },
        parseVectorQueryRewritePayload: () => ({ intent: '追查黑松林埋伏', queries: ['商队在黑松林遭遇埋伏'], keywords: [] }),
        getFactsHints: (_state, text, options) => factsRecallHints(facts, text, options),
    });

    await f.service.buildVectorMemoryIndex();

    // A) Routine banter “好呀” is gated before query rewrite & rerank: 0 API calls!
    const gatedHits = await f.recall();
    assert.deepEqual(gatedHits, []);
    assert.match(f.state.vectorMemory.lastRecallSkippedReason, /无需翻找旧记忆/);
    assert.equal(rewriteCalls, 0, 'query rewrite skipped on routine banter');
    assert.equal(rerankCalls, 0, 'rerank API skipped on routine banter');
    assert.equal(f.service.isRecallReady(), true, 'stage-on-demand still treats gated banter as healthy recall');

    // B) Real recall question hits #4 (“黑松林遭遇埋伏”), runs /v1/rerank, AND expands 2-hop to pull causal origin #0 (“掌柜调包密信”)!
    chat.push({ is_user: true, mes: '黑松林遭遇埋伏那次到底发生了什么？' });
    await f.service.buildVectorMemoryIndex();
    counts.begin(f.state, 'normal');
    const hits = await f.recall();

    assert.equal(rewriteCalls, 1);
    assert.equal(rerankCalls, 1);
    assert.match(counts.describe(f.state), /向量精排 1 次/);
    const hitFloors = hits.map(h => h.messageId);
    assert.ok(hitFloors.includes(4), `hit floor 4 in ${hitFloors}`);
    assert.ok(hitFloors.includes(0), `2-hop causal origin floor 0 pulled in automatically in ${hitFloors}`);
    const originHit = hits.find(h => h.messageId === 0);
    assert.match(originHit.decisionReason, /因果扩展.*商队遇袭/);
    assert.equal(f.state.vectorMemory.lastRerankCandidates.filter(item => item.messageId === 0).length, 1, 'no duplicate decision row when causal expansion rescues a floor');

    // And feeding those recalled hits into renderFactsSection automatically wakes up both 商队遇袭 AND 密信!
    const factsSection = renderFactsSection(facts, {
        scene: '黑松林遭遇埋伏那次到底发生了什么？',
        recent: '',
        recalled: recallText(hits),
        recalledFloors: hitFloors,
    }, { budgetChars: 4000 });
    assert.match(factsSection.text, /物品 密信/, '2nd hop: causal origin summary wakes up the linked item card 密信');
    assert.match(factsSection.text, /线索 商队遇袭/);

    // C) If /v1/rerank fails (502), recall gracefully falls back to Stage A local hybrid rerank without losing hits!
    shouldFailRerank = true;
    const fallbackHits = await f.recall();
    assert.ok(fallbackHits.some(h => h.messageId === 4), 'fallback to local hybrid rerank still returns floor 4');
    assert.ok(fallbackHits.some(h => h.messageId === 0), '2-hop causal expansion still works on fallback');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactsUpdate, createDefaultFacts, editCard, findCard, maxAutoInjectDepth, resolveFactsInjectDepth, undoFactsUpdate } from '../src/facts/model.js';
import { parseFactCards } from '../src/facts/parser.js';
import { buildFactsPrompt, defaultFactsPrompt } from '../src/facts/prompt.js';
import { renderFactsSection, summarizePendingSummary, wrapFactsInjection } from '../src/facts/injection.js';
import { renderFactsChanges, summarizeFactsChanges } from '../src/facts/diff.js';
import { createInjectionService } from '../src/features/injection-service.js';
import { createSummaryMemoryModel } from '../src/features/summary-memory-model.js';
import { renderInjectionTemplate } from '../src/shared/injection-template.js';
import { factsRuntime, reply } from './helpers/facts-runtime.mjs';

test('dynamic inject depth places 剧情事实 before unconsolidated sent messages without duplicating visible summaries, and rescues hidden blind-spot floors', async () => {
    const structured = `<details><summary>📋 剧情摘要</summary>
【☆『正文摘要』★时间：深夜★青石镇客栈|林晚、沈砚☆】
➤ 🎬 【场记打板】
- 林晚把铜钥匙借给了沈砚。
➤ 🎙️ 【高光收音】
> “天亮前我一定回来。” —— [沈砚]
➤ 🪢 【剧本暗线】
[未回收伏笔]：无
[✅ 本回合回收]：码头之约
➤ 💡 【第四面墙】
*沈砚其实认识老看守*
</details>`;
    const digest = summarizePendingSummary(structured);
    assert.match(digest, /时间：深夜/);
    assert.match(digest, /林晚把铜钥匙借给了沈砚/);
    assert.doesNotMatch(digest, /天亮前我一定回来|未回收伏笔.*无/);

    const r = factsRuntime({ every: 4, summaries: 4, floors: 20 });
    r.controller.maybeRun();
    r.setResult(reply([{ kind: 'person', name: '林晚', fields: { 处境: '在书店', 持有: '铜钥匙' } }]));
    await r.queue.processTaskQueue();
    assert.equal(r.state.facts.lastIntegratedFloor, 8);

    // Floors 9..19 (11 visible messages after floor 8) are already sent in chat (e.g. X-floor summary regex + recent prose).
    r.addSummary(10, '林晚把铜钥匙交给了沈砚。');
    r.addSummary(18, '两人连夜赶到了青石镇。');
    assert.deepEqual(r.controller.unconsolidatedSummaries(), [], 'visible floors are never duplicated into the facts block');
    assert.equal(resolveFactsInjectDepth(r.state.facts, r.chat), 11, 'placed right before floor 9 (11 sent messages from the end)');

    // Turning auto-depth off falls back to fixed injectDepth; 999 stays at the very front; long backlogs cap at maxAutoInjectDepth.
    r.state.facts.settings.injectAutoDepth = false;
    assert.equal(resolveFactsInjectDepth(r.state.facts, r.chat), 2);
    r.state.facts.settings.injectAutoDepth = true;
    r.state.facts.settings.injectDepth = 999;
    assert.equal(resolveFactsInjectDepth(r.state.facts, r.chat), 999);
    r.state.facts.settings.injectDepth = 2;
    const hugeChat = Array.from({ length: 80 }, (_, i) => ({ mes: `m${i}` }));
    assert.equal(resolveFactsInjectDepth(r.state.facts, hugeChat), maxAutoInjectDepth);

    // If floor 10 is hidden (`is_system = true`) before any stage summary or facts consolidation covers it, rescue it!
    r.chat[9].is_system = true;
    r.chat[10].is_system = true;
    const hiddenOnly = r.controller.unconsolidatedSummaries();
    assert.deepEqual(hiddenOnly.map(item => item.floorEnd), [10], 'only the hidden uncovered floor is buffered');
    assert.equal(resolveFactsInjectDepth(r.state.facts, r.chat), 9, 'hidden floors are not in coreChat, so depth counts only the 9 visible messages 11..19');

    // If a stage summary covers floor 10, it is no longer a blind spot either.
    assert.deepEqual(r.controller.unconsolidatedSummaries(r.state, { coveredHashes: new Set(['b10', 's10']) }), []);

    const section = renderFactsSection(r.state.facts, {
        scene: '林晚推开客栈的门。',
        recent: '',
        recalled: '',
        unconsolidated: hiddenOnly,
    }, { budgetChars: 4000 });
    assert.equal(section.plan.buffered, 1);
    assert.match(section.text, /### 近期隐藏楼层动态（第 10 楼，待归档）/);
    const wrapped = wrapFactsInjection(section.text, { asOfFloor: 8, hasBuffer: true });
    assert.match(wrapped, /^【剧情剪辑台：当前局面】\n以下是记录的现状（卡片截至第 8 楼；第 9 楼起的新变化以下方隐藏楼层动态及后面的摘要与对话为准）/);

    // Verify end-to-end through createInjectionService: setExtensionPrompt receives the dynamic depth.
    const prompts = [];
    const model = createSummaryMemoryModel({ blockTypes: { STORY: 'story', STAGE: 'stage', EPIC: 'epic' }, memoryStrategies: { GENERIC: 'generic' }, memoryRecordStatuses: { INJECTED: 'injected', SAVED: 'saved' },
        dedupeByHash: a => a, getSummarySortKey: s => s.sourceMessageIds?.[0] || 0, getSummaryLevel: () => 1, getFiniteMessageIds: a => a, unique: a => [...new Set(a)], getBlockTitle: String, formatSourceRange: a => a.join('-'), getKindLabel: String });
    r.state.injection = { enabled: true, depth: 999, role: 0, template: '{{memory}}' };
    r.state.inlineGeneration = {};
    const service = createInjectionService({ ...model, ensureState: () => r.state, getChat: () => r.chat, memoryStrategies: { GENERIC: 'generic' }, renderVectorMemorySection: () => '',
        setExtensionPrompt: (...args) => prompts.push(args), injectionKey: 'mem', extensionPromptTypes: { IN_CHAT: 1 }, extensionPromptRoles: { SYSTEM: 0 },
        defaultState: { injection: { depth: 999 } }, inlinePromptKeys: {}, defaultInjectionTemplate: '{{memory}}', renderInjectionTemplate,
        getSkippedFloorIds: () => new Set([11]),
        renderFactsSection: (current, parts) => renderFactsSection(current.facts, { ...parts, unconsolidated: r.controller.unconsolidatedSummaries(current, parts) }, { budgetChars: 4000 }) });
    service.syncInjection();
    const sentFacts = prompts.filter(args => args[0] === 'mem_facts').at(-1);
    assert.equal(sentFacts[3], 8, '9 visible messages after floor 8 minus 1 send-trimmed floor = depth 8');
});

test('co-selected relationships and read-only global directory let consolidation see related and disguised cards', () => {
    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            { kind: 'person', name: '林晚', fields: { 处境: '在青石镇' } },
            { kind: 'person', name: '沈砚', fields: { 处境: '在青石镇' } },
            { kind: 'person', name: '黑衣旅人', fields: { 处境: '雨夜救过林晚', 备注: '手背有疤' } },
            { kind: 'relationship', name: '林晚与沈砚', fields: { 双方: '林晚 与 沈砚', 当前关系: '秘密恋人' } },
            { kind: 'item', name: '铜钥匙', fields: { 持有者: '林晚', 描述: '外公留下的遗物' } },
        ],
    }, { floorFrom: 2, floorTo: 20 });

    const co = buildFactsPrompt(facts, '林晚和沈砚大吵一架，陷入冷战。', { directory: true });
    assert.match(co.prompt, /"name":"林晚与沈砚"/);
    assert.match(co.prompt, /已有其他卡片（只读名录/);
    assert.match(co.prompt, /- \[人物\] 黑衣旅人：雨夜救过林晚/);
    assert.match(co.prompt, /- \[物品\] 铜钥匙：林晚/);
    assert.match(defaultFactsPrompt, /不要在卡片里留.*相对时间/);
    assert.match(defaultFactsPrompt, /"merge":\[\{"into"/);
});

test('merge folds a revealed disguise card into the real card reversibly, and protects user-edited cards via conflict', () => {
    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            { kind: 'person', name: '沈砚', fields: { 处境: '在客栈', 性格: '沉稳' } },
            { kind: 'person', name: '黑衣旅人', aliases: ['斗篷客'], fields: { 处境: '曾在雨夜现身', 外貌: '手背有旧疤', 备注: '救过林霜' } },
        ],
    }, { floorFrom: 2, floorTo: 12, mentionFloors: card => card.name === '黑衣旅人' ? [6, 8] : [10] });

    const parsed = parseFactCards('<factCards>{"cards":[{"kind":"person","name":"沈砚","fields":{"处境":"承认当年身份"}}],"merge":[{"into":"沈砚","from":"黑衣旅人"}],"reflection":{"tensions":"林晚还不知道沈砚父亲是当年经手人"}}</factCards>');
    const entry = applyFactsUpdate(facts, parsed, { floorFrom: 14, floorTo: 20 });

    assert.equal(findCard(facts.cards, '黑衣旅人')?.name, '沈砚');
    assert.equal(facts.cards.length, 1);
    const shen = findCard(facts.cards, '沈砚');
    assert.equal(shen.fields.外貌, '手背有旧疤');
    assert.match(shen.fields.备注, /救过林霜/);
    assert.ok(shen.aliases.includes('斗篷客'));
    assert.deepEqual(shen.floors, [6, 8, 10]);
    assert.equal(facts.reflection.tensions, '林晚还不知道沈砚父亲是当年经手人');
    assert.match(summarizeFactsChanges(entry), /合并 1 张/);
    assert.match(renderFactsChanges(entry), /并入[\s\S]*黑衣旅人/);
    assert.match(renderFactsChanges(entry), /信息差[\s\S]*经手人/);
    assert.match(renderFactsSection(facts, '沈砚').text, /信息差：林晚还不知道沈砚父亲是当年经手人/);

    undoFactsUpdate(facts, entry.id);
    assert.equal(facts.cards.length, 2);
    assert.equal(findCard(facts.cards, '黑衣旅人').name, '黑衣旅人');
    assert.equal(findCard(facts.cards, '沈砚').fields.外貌, '');
    assert.equal(facts.reflection.tensions, '');

    const second = findCard(facts.cards, '黑衣旅人');
    editCard(facts, second.id, { fields: { 备注: '用户手写备注' } });
    applyFactsUpdate(facts, { merge: [{ into: '沈砚', from: '黑衣旅人' }] }, { floorFrom: 22, floorTo: 24 });
    assert.equal(facts.cards.length, 2);
    assert.equal(facts.conflicts.at(-1)?.field, '身份');

    applyFactsUpdate(facts, { reflection: { tensions: '秘密A' } }, { floorFrom: 26, floorTo: 28 });
    assert.equal(facts.reflection.tensions, '秘密A');
    applyFactsUpdate(facts, { reflection: { tensions: null } }, { floorFrom: 30, floorTo: 32 });
    assert.equal(facts.reflection.tensions, '');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactsUpdate, createCard, createDefaultFacts, editCard, findCard, undoFactsUpdate } from '../src/facts/model.js';
import { parseFactCards } from '../src/facts/parser.js';
import { buildFactsPrompt, defaultFactsPrompt } from '../src/facts/prompt.js';
import { renderFactsSection, summarizePendingSummary, wrapFactsInjection } from '../src/facts/injection.js';
import { renderFactsChanges, summarizeFactsChanges } from '../src/facts/diff.js';
import { factsRuntime, reply } from './helpers/facts-runtime.mjs';

test('working buffer extracts state and events from unconsolidated summaries, skips quotes, and clears once consolidated', async () => {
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
    assert.match(digest, /码头之约/);
    assert.match(digest, /沈砚其实认识老看守/);
    assert.doesNotMatch(digest, /天亮前我一定回来|未回收伏笔.*无/);

    const r = factsRuntime({ every: 4, summaries: 4, floors: 20 });
    r.controller.maybeRun();
    r.setResult(reply([{ kind: 'person', name: '林晚', fields: { 处境: '在书店', 持有: '铜钥匙' } }]));
    await r.queue.processTaskQueue();
    assert.equal(r.state.facts.lastIntegratedFloor, 8);
    assert.deepEqual(r.controller.unconsolidatedSummaries(), []);

    // Two new turns arrive (not enough for the next batch of 4 yet; floor 19 is the latest reply).
    r.addSummary(10, '林晚把铜钥匙交给了沈砚。');
    r.addSummary(19, '两人连夜赶到了青石镇。');
    const unconsolidated = r.controller.unconsolidatedSummaries();
    assert.deepEqual(unconsolidated.map(item => item.floorEnd), [10, 19], 'includes the open floor for read-only live injection');

    const section = renderFactsSection(r.state.facts, {
        scene: '林晚推开客栈的门。',
        recent: '',
        recalled: '',
        unconsolidated,
    }, { budgetChars: 4000 });
    assert.equal(section.plan.buffered, 2);
    assert.match(section.text, /### 近期动态（第 10–19 楼，待归档）/);
    assert.match(section.text, /- 第 10 楼：林晚把铜钥匙交给了沈砚。/);
    assert.match(section.text, /- 第 19 楼：两人连夜赶到了青石镇。/);

    const wrapped = wrapFactsInjection(section.text, { asOfFloor: r.state.facts.lastIntegratedFloor, hasBuffer: section.plan.buffered > 0 });
    assert.match(wrapped, /^【剧情剪辑台：当前局面】\n以下是记录的现状（卡片整理至第 8 楼，后续变化以下方近期动态与最新对话为准）/);

    // Once consolidated, the buffer empties on its own.
    r.addSummary(12, '在镇口遇到盘查。');
    r.addSummary(14, '住进客栈。');
    r.chat.push({ mes: '休息吧。', is_user: true });
    await r.controller.runManual();
    r.setResult(reply([{ kind: 'person', name: '林晚', fields: { 处境: '在青石镇客栈', 持有: null } }]));
    await r.queue.processTaskQueue();
    assert.deepEqual(r.controller.unconsolidatedSummaries(), []);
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

    // Material writes "林晚和沈砚", not the literal card name "林晚与沈砚": the relationship card still goes in full.
    const co = buildFactsPrompt(facts, '林晚和沈砚大吵一架，陷入冷战。', { directory: true });
    assert.match(co.prompt, /"name":"林晚与沈砚"/);
    assert.match(co.prompt, /已有其他卡片（只读名录/);
    assert.match(co.prompt, /- \[人物\] 黑衣旅人：雨夜救过林晚/);
    assert.match(co.prompt, /- \[物品\] 铜钥匙：林晚/);

    // Anti-temporal-rot rule is part of the stock prompt.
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

    assert.equal(findCard(facts.cards, '黑衣旅人')?.name, '沈砚', 'old name resolves to the kept card as an alias');
    assert.equal(facts.cards.length, 1);
    const shen = findCard(facts.cards, '沈砚');
    assert.equal(shen.fields.外貌, '手背有旧疤', 'empty field filled from merged card');
    assert.match(shen.fields.备注, /救过林霜/);
    assert.ok(shen.aliases.includes('斗篷客'));
    assert.deepEqual(shen.floors, [6, 8, 10]);
    assert.equal(facts.reflection.tensions, '林晚还不知道沈砚父亲是当年经手人');
    assert.match(summarizeFactsChanges(entry), /合并 1 张/);
    assert.match(renderFactsChanges(entry), /并入[\s\S]*黑衣旅人/);
    assert.match(renderFactsChanges(entry), /信息差[\s\S]*经手人/);
    assert.match(renderFactsSection(facts, '沈砚').text, /信息差：林晚还不知道沈砚父亲是当年经手人/);

    // Undo restores both separate cards and previous reflection.
    undoFactsUpdate(facts, entry.id);
    assert.equal(facts.cards.length, 2);
    assert.equal(findCard(facts.cards, '黑衣旅人').name, '黑衣旅人');
    assert.equal(findCard(facts.cards, '沈砚').fields.外貌, '');
    assert.equal(facts.reflection.tensions, '');

    // If the user edited the card to be removed, merge raises an identity conflict instead of deleting it.
    const second = findCard(facts.cards, '黑衣旅人');
    editCard(facts, second.id, { fields: { 备注: '用户手写备注' } });
    applyFactsUpdate(facts, { merge: [{ into: '沈砚', from: '黑衣旅人' }] }, { floorFrom: 22, floorTo: 24 });
    assert.equal(facts.cards.length, 2);
    assert.equal(facts.conflicts.at(-1)?.field, '身份');

    // Clearing tensions with null removes it from injection.
    applyFactsUpdate(facts, { reflection: { tensions: '秘密A' } }, { floorFrom: 26, floorTo: 28 });
    assert.equal(facts.reflection.tensions, '秘密A');
    applyFactsUpdate(facts, { reflection: { tensions: null } }, { floorFrom: 30, floorTo: 32 });
    assert.equal(facts.reflection.tensions, '');
});

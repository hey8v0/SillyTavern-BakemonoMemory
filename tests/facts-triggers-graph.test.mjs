import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactsUpdate, createCard, createDefaultFacts, editCard, findCard, mergeCards, undoFactsUpdate } from '../src/facts/model.js';
import { buildFactsPrompt, cardForPrompt } from '../src/facts/prompt.js';
import { renderFactsSection } from '../src/facts/injection.js';
import { factsRecallHints, factsRecallKeywords } from '../src/facts/recall.js';

test('scene triggers wake up cards for injection, consolidation and recall without turning into aliases', () => {
    const facts = createDefaultFacts();
    const entry = applyFactsUpdate(facts, {
        cards: [
            { kind: 'rule', name: '青石镇封锁', triggers: ['通行证', '城门盘查', '青石镇封锁', 'a'], fields: { 说明: '无通行证不得进出', 影响范围: '青石镇' } },
            { kind: 'person', name: '林晚', fields: { 处境: '在客栈' } },
        ],
    }, { floorFrom: 58, floorTo: 60, mentionFloors: card => card.name === '青石镇封锁' ? [60] : [58] });

    const rule = findCard(facts.cards, '青石镇封锁');
    assert.deepEqual(rule.triggers, ['通行证', '城门盘查'], 'deduplicated against name and filtered by length');
    assert.equal(findCard(facts.cards, '通行证'), null, 'triggers never merge cards by name');
    assert.deepEqual(cardForPrompt(rule).triggers, ['通行证', '城门盘查']);

    // Consolidation brings a triggered card into JSON even when its title is not in the material.
    const built = buildFactsPrompt(facts, '守卫在城门盘查过往马车。');
    assert.ok(built.cardIds.includes(rule.id));

    // Injection brings a triggered card as a one-line related card.
    const injected = renderFactsSection(facts, { scene: '林晚走到镇口，看见守卫在城门盘查。', recent: '', recalled: '' }, { budgetChars: 3000 });
    assert.ok(injected.plan.short.includes('青石镇封锁'));
    assert.match(injected.text, /设定 青石镇封锁：说明 无通行证不得进出/);

    // Recall hints expand triggers into canonical keywords, hint floors, and guaranteed named floors.
    assert.deepEqual(factsRecallKeywords(facts, '需要办一张通行证吗？'), ['青石镇封锁']);
    const hints = factsRecallHints(facts, '需要办一张通行证吗？', { line: '需要办一张通行证吗？', visible: '林晚在客栈喝水。' });
    assert.ok(hints.keywords.includes('青石镇封锁'));
    assert.deepEqual(hints.floors, [60]);
    assert.deepEqual(hints.named, [{ name: '青石镇封锁', floors: [60] }]);

    // User-edited triggers are protected from model overwrites; undo reverts model-set triggers.
    const updateEntry = applyFactsUpdate(facts, { cards: [{ kind: 'rule', name: '青石镇封锁', triggers: ['宵禁'] }] }, { floorFrom: 62, floorTo: 64 });
    assert.deepEqual(rule.triggers, ['宵禁']);
    undoFactsUpdate(facts, updateEntry.id);
    assert.deepEqual(rule.triggers, ['通行证', '城门盘查']);

    editCard(facts, rule.id, { triggers: ['出入证', '守卫盘问'] });
    assert.equal(rule.triggersBy, 'user');
    applyFactsUpdate(facts, { cards: [{ kind: 'rule', name: '青石镇封锁', triggers: ['别的词'] }] }, { floorFrom: 66, floorTo: 68 });
    assert.deepEqual(rule.triggers, ['出入证', '守卫盘问']);

    // Manual merge carries triggers over.
    const extra = createCard(facts, { kind: 'rule', name: '北门禁令', triggers: ['北门'] });
    mergeCards(facts, rule.id, extra.id);
    assert.ok(rule.triggers.includes('北门'));
    assert.ok(entry);
});

test('1-hop entity bridge connects indirect past-deed callbacks through person notes to shared event floors', () => {
    const facts = createDefaultFacts();
    applyFactsUpdate(facts, {
        cards: [
            { kind: 'person', name: '沈砚', fields: { 处境: '在铺子', 备注: '父亲是抵押镇民的经手人' } },
            { kind: 'item', name: '档案', fields: { 持有者: '林晚', 描述: '旧领主把镇民抵押给北方矿主的记录' } },
            { kind: 'item', name: '地图', fields: { 持有者: '林晚', 描述: '父亲留下的矿坑图纸' } },
        ],
    }, {
        floorFrom: 66,
        floorTo: 80,
        mentionFloors: card => card.name === '沈砚' ? [76, 78] : card.name === '档案' ? [74, 76, 78, 80] : [66, 68],
    });

    const hints = factsRecallHints(facts, '你父亲做过的事，我不怪你。');
    assert.ok(hints.keywords.includes('档案'), 'bridges to the artifact card via shared terms and floors');
    assert.ok(hints.floors.includes(76) && hints.floors.includes(78));
    assert.ok(!hints.floors.includes(66), 'unrelated item without shared content does not false-trigger');
});

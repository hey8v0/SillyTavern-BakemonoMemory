import test from 'node:test';
import assert from 'node:assert/strict';
import { applyFactsUpdate, createDefaultFacts, findCard, normalizeFactSettings, normalizeFacts } from '../src/facts/model.js';
import { buildDeepFactsPrompt } from '../src/facts/prompt.js';
import { createFactsUi } from '../src/features/facts-ui.js';
import { factsRuntime, lin, reply } from './helpers/facts-runtime.mjs';
import { getHash } from '../src/shared/text.js';

const renderPage = r => {
    const root = { innerHTML: '' };
    createFactsUi({ documentRef: { getElementById: () => root }, getState: () => r.state, controller: r.controller, escapeHtml: value => String(value ?? '') }).render();
    return root.innerHTML;
};

test('deepAuto is enabled by default, can be turned off, and pre-v1.45 chats seed existing stage summaries without firing old sweeps', () => {
    assert.equal(normalizeFactSettings({}).deepAuto, true);
    assert.equal(normalizeFactSettings({ deepAuto: false }).deepAuto, false);
    assert.equal(normalizeFacts({ version: 1, cards: [] }).deepDoneStages, null, 'legacy chat without deepDoneStages starts unseeded');

    const r = factsRuntime({ every: 3, summaries: 3, floors: 20 });
    // Simulate an older chat that already had two stage summaries before upgrading.
    r.state.facts.deepDoneStages = null;
    r.state.stageSummaries.push(
        { hash: 'stage-old-1', type: 'stage', content: '第一章总结', contentHash: getHash('第一章总结'), sourceMessageIds: [2, 4, 6] },
        { hash: 'stage-old-2', type: 'stage', content: '第二章总结', contentHash: getHash('第二章总结'), sourceMessageIds: [8, 10, 12] },
    );
    applyFactsUpdate(r.state.facts, { cards: [lin()] }, { floorFrom: 2, floorTo: 12 });

    assert.deepEqual(r.controller.pendingDeepStages().map(s => s.hash), []);
    assert.equal(r.controller.maybeRunDeep(), null, 'existing chapters from before upgrade do not burst-fire requests');
    assert.deepEqual(r.state.facts.deepDoneStages, ['stage-old-1', 'stage-old-2']);
});

test('saving a new stage summary automatically runs a global 深度整理 sweep (+1 request) when deepAuto is on, and undo reopens it', async () => {
    const r = factsRuntime({ every: 3, summaries: 3, floors: 24 });
    // First shallow batch creates initial cards (including a disguise card and a minor NPC).
    r.controller.maybeRun();
    r.setResult(reply([
        { kind: 'person', name: '沈砚', fields: { 处境: '在青石镇' } },
        { kind: 'person', name: '黑衣人', fields: { 处境: '曾在雨夜露面', 备注: '左腕有印记' } },
        { kind: 'person', name: '车夫老赵', fields: { 处境: '送完客离开了镇子' } },
    ]));
    await r.queue.processTaskQueue();
    assert.equal(r.state.facts.cards.length, 3);

    // Turning deepAuto off skips automatic deep sweeps on stage commit.
    r.controller.updateSettings({ deepAuto: false });
    const stage1 = { hash: 'stage-new-1', type: 'stage', content: '阶段总结：黑衣人正是沈砚，车夫老赵早已回乡不再出现。', contentHash: getHash('s1'), sourceMessageIds: [2, 4, 6] };
    r.state.stageSummaries.push(stage1);
    assert.equal(r.controller.onSummaryCommitted(stage1), null);

    // Turning deepAuto back on allows the newly saved chapter to run a global sweep.
    r.controller.updateSettings({ deepAuto: true });
    const deepTask = r.controller.onSummaryCommitted(stage1);
    assert.ok(deepTask, 'deep sweep queued for the new stage summary');
    assert.equal(deepTask.trigger, 'facts_deep');
    assert.match(deepTask.label, /深度整理 · 全局对账（3 张卡片）/);
    assert.match(deepTask.prompt, /最后提及/);
    assert.match(deepTask.prompt, /"name":"黑衣人"/);
    assert.match(deepTask.prompt, /"name":"车夫老赵"/);
    assert.match(deepTask.prompt, /黑衣人正是沈砚/);

    r.setResult(args => {
        args.onUsage?.({ input: 1100, output: 140, reasoning: 0 });
        return '<factCards>{"cards":[{"kind":"person","name":"沈砚","triggers":["雨夜救人"]}],"merge":[{"into":"沈砚","from":"黑衣人"}],"retired":["车夫老赵"],"reflection":{"tensions":"镇民还不知道档案下落"}}</factCards>';
    });
    await r.queue.processTaskQueue();

    assert.equal(deepTask.status, 'done');
    assert.deepEqual(r.state.facts.deepDoneStages, ['stage-new-1']);
    assert.equal(findCard(r.state.facts.cards, '黑衣人')?.name, '沈砚');
    assert.equal(findCard(r.state.facts.cards, '车夫老赵')?.status, 'retired');
    assert.equal(r.state.facts.reflection.tensions, '镇民还不知道档案下落');
    assert.equal(r.controller.lastRequest().deep, true);

    // Second call on the same stage does nothing.
    assert.equal(r.controller.onSummaryCommitted(stage1), null);

    // Undo restores the merged & retired cards and reopens stage-new-1.
    await r.controller.undoLast();
    assert.deepEqual(r.state.facts.deepDoneStages, []);
    assert.equal(findCard(r.state.facts.cards, '黑衣人')?.name, '黑衣人');
    assert.equal(findCard(r.state.facts.cards, '车夫老赵')?.status, 'active');
});

test('manual 深度整理 works with or without stage summaries, supports 先审再用, and renders clear theme-aligned UI controls', async () => {
    const r = factsRuntime({ every: 4, summaries: 2, floors: 16, review: false });
    applyFactsUpdate(r.state.facts, {
        cards: [
            { kind: 'person', name: '林晚', fields: { 处境: '在书店' }, triggers: ['店员'] },
            { kind: 'item', name: '铜钥匙', fields: { 持有者: '林晚' } },
        ],
        reflection: { mainline: '追查旧信', tensions: '沈砚隐瞒了矿坑旧事' },
    }, { floorFrom: 2, floorTo: 2, mentionFloors: () => [2] });
    r.state.facts.integrated.b2 = getHash('林晚去码头。');

    const html = renderPage(r);
    assert.match(html, /data-facts-action="run-deep"/);
    assert.match(html, /阶段总结后深度整理/);
    assert.match(html, /自动放在未整理内容之前/);
    assert.match(html, /置于未整理内容前/);
    assert.match(html, /信息差[\s\S]*沈砚隐瞒了矿坑旧事/);
    assert.match(html, /触发词 店员/);

    // Manual deep run works even before any stage summary exists (uses recent summaries as context).
    r.controller.updateSettings({ review: true });
    const manualTask = await r.controller.runDeepManual();
    assert.equal(manualTask.trigger, 'facts_deep_manual');
    r.setResult('<factCards>{"cards":[{"kind":"item","name":"铜钥匙","triggers":["外公遗物"]}]}</factCards>');
    await r.queue.processTaskQueue();

    assert.equal(r.state.drafts.length, 1);
    assert.equal(r.state.drafts[0].metadata.factsDeep, true);
    await r.controller.applyDraft(r.state.drafts[0].id);
    assert.deepEqual(findCard(r.state.facts.cards, '铜钥匙').triggers, ['外公遗物']);

    const promptCheck = buildDeepFactsPrompt(r.state.facts, '第一章总结', { currentFloor: 14, timeContext: '当前剧情时间：冬月初三' });
    assert.match(promptCheck.prompt, /当前剧情时间：冬月初三/);
    assert.match(promptCheck.prompt, /当前已整理至：第 14 楼/);
    assert.match(promptCheck.prompt, /"最后提及":"第 2 楼"/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInjectionService } from '../src/features/injection-service.js';
import { createSendTrim } from '../src/features/send-trim.js';
import { createVectorAutoRecall } from '../src/features/vector-auto-recall.js';
import { createMemoryOrchestrator } from '../src/features/memory-orchestrator.js';
import { createWorkbenchHeaderUi } from '../src/features/workbench-header-ui.js';
import { createWorkflowOverviewModel } from '../src/features/workflow-overview-model.js';
import { createSillyTavernEntry } from '../src/ui/sillytavern-entry.js';

const settingsHtml = fs.readFileSync(new URL('../settings.html', import.meta.url), 'utf8');

test('master plugin switch exists in settings-hub and SillyTavern entry drawer', () => {
    assert.match(settingsHtml, /id="bakemono-memory-plugin-enabled"/);
    assert.match(settingsHtml, /data-hub-keys="[^"]*总开关[^"]*"/);

    const checked = new Map();
    const entryDom = { innerHTML: '', removed: false, append(el) { this.child = el; } };
    const documentRef = {
        getElementById(id) {
            if (id === 'extensions_settings') return entryDom;
            return null;
        },
        createElement() {
            return { id: '', className: '', innerHTML: '' };
        },
    };
    const extensionSettings = { bakemono_memory: { enabled: false, ui: { showTopNavButton: true } } };
    const entry = createSillyTavernEntry({
        documentRef,
        query: sel => ({
            prop(name, val) { checked.set(`${sel}:${name}`, val); },
        }),
        extensionSettings,
        storageKey: 'bakemono_memory',
        openWorkbench: () => {},
    });
    entry.addSettingsBlock();
    assert.match(entryDom.child.innerHTML, /id="bakemono-memory-plugin-enabled-entry"/);
    assert.equal(checked.get('#bakemono-memory-plugin-enabled-entry:checked'), false);

    extensionSettings.bakemono_memory.enabled = true;
    entry.renderSettings();
    assert.equal(checked.get('#bakemono-memory-plugin-enabled-entry:checked'), true);
});

test('master plugin switch OFF clears all extension prompts and restores cleanly when turned ON', () => {
    let enabled = true;
    const prompts = new Map();
    const state = {
        memoryStrategy: 'bakemono',
        injection: { enabled: true, depth: 4, role: 0, template: '{{memory}}', content: '' },
        inlineGeneration: { summaryEnabled: true, summaryPrompt: '请输出摘要块', depth: 1, role: 0 },
        stageSummaries: [{ hash: 's1', content: '第一章阶段总结', sourceMessageIds: [0, 1] }],
        epicSummaries: [],
        storySummaries: [],
        blocks: [],
        facts: { settings: { enabled: true, injectDepth: 2 }, cards: [], lastIntegratedFloor: 2 },
        vectorMemory: { lastHits: [] },
    };
    const service = createInjectionService({
        ensureState: () => state,
        getActiveEpicMemoryBlocks: () => [],
        getMultiSummaryLabel: () => '多次总结',
        getActiveCoveredStageHashes: () => new Set(),
        getStageMemoryBlocks: () => state.stageSummaries,
        memoryStrategies: { BAKEMONO: 'bakemono', GENERIC: 'generic' },
        renderVectorMemorySection: () => '',
        renderFactsSection: () => ({ text: '人物 林晚：在客栈', plan: { buffered: 0 } }),
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        injectionKey: 'bakemono_memory',
        extensionPromptTypes: { IN_CHAT: 1 },
        extensionPromptRoles: { SYSTEM: 0 },
        defaultState: { injection: { depth: 999 } },
        defaultInlineSummaryPrompt: '默认摘要指令',
        inlinePromptKeys: { RP_STATE: 'bakemono_rp', SUMMARY: 'bakemono_inline_summary', TABLE: 'bakemono_inline_table' },
        defaultInjectionTemplate: '{{memory}}',
        renderInjectionTemplate: body => body,
        isPluginEnabled: () => enabled,
    });

    service.syncInjection();
    assert.match(prompts.get('bakemono_memory'), /第一章阶段总结/);
    assert.match(prompts.get('bakemono_memory_facts'), /林晚/);
    assert.match(prompts.get('bakemono_inline_summary'), /请输出摘要块/);

    enabled = false;
    service.syncInjection();
    assert.equal(prompts.get('bakemono_memory'), '');
    assert.equal(prompts.get('bakemono_memory_facts'), '');
    assert.equal(prompts.get('bakemono_inline_summary'), '');
    assert.equal(prompts.get('bakemono_inline_table'), '');
    assert.equal(prompts.get('bakemono_rp'), '');
    assert.match(service.getInjectionMemoryParts(state).diagnostic, /总开关已关闭/);

    enabled = true;
    service.syncInjection();
    assert.match(prompts.get('bakemono_memory'), /第一章阶段总结/);
    assert.match(prompts.get('bakemono_memory_facts'), /林晚/);
});

test('master plugin switch OFF stops send-trim, vector auto-recall, and memory orchestrator', async () => {
    let enabled = false;
    const chat = [
        { is_user: false, name: 'AI', send_date: 't0', mes: '第0楼内容<bakemono>摘要0</bakemono>' },
        { is_user: true, name: 'U', send_date: 't1', mes: '第1楼' },
        { is_user: false, name: 'AI', send_date: 't2', mes: '第2楼' },
    ];
    const state = {
        sendTrim: { skipCovered: true, stripBlocks: true, keepRecent: 2 },
        injection: { enabled: true, template: '{{memory}}' },
        scanRules: { mode: 'tags', includeTags: 'bakemono' },
        storySummaries: [{ hash: 'st0', sourceMessageIds: [0] }],
        blocks: [],
        vectorMemory: { enabled: true },
    };

    const sendTrim = createSendTrim({
        ensureState: () => state,
        getChat: () => chat,
        resolveSummaryGraph: () => ({ signature: 'sig', coveredStoryHashes: new Set(['st0']) }),
        summarySourceFloors: (_s, story) => story.sourceMessageIds || [],
        blockTypes: { STORY: 'story' },
        parseList: v => [String(v)],
        stripConfiguredTags: t => t,
        extractConfiguredTagBlocks: () => ['摘要0'],
        isPluginEnabled: () => enabled,
    });
    const coreChat = chat.map((m, index) => ({ ...m, index }));
    const trimRes = sendTrim.trim(coreChat, 'normal');
    assert.equal(trimRes.skipped, 0);
    assert.equal(coreChat.length, 3);
    assert.equal(sendTrim.skippedIds().size, 0);
    assert.match(sendTrim.summary({}, state).text, /总开关已关闭/);

    let retrieveCalls = 0;
    let clearCalls = 0;
    const autoRecall = createVectorAutoRecall({
        getState: () => state,
        retrieve: async () => { retrieveCalls++; },
        clear: () => { clearCalls++; },
        cancelRecall: () => {},
        syncInjection: () => {},
        saveState: () => {},
        isPluginEnabled: () => enabled,
    });
    await autoRecall.intercept(coreChat, 4096, () => {}, 'normal');
    assert.equal(retrieveCalls, 0);
    assert.equal(clearCalls, 1);

    let scanCalls = 0;
    const orchestrator = createMemoryOrchestrator({
        ensureState: () => state,
        isBusy: () => false,
        scanBakemonoBlocks: () => { scanCalls++; },
        isChatReady: () => true,
        isPluginEnabled: () => enabled,
    });
    const orchResult = await orchestrator.runMemoryOrchestrator('收到新回复');
    assert.deepEqual(orchResult, {});
    assert.equal(scanCalls, 0);
});

test('header badge and overview health show paused state when master switch is OFF', () => {
    const state = { injection: { enabled: true }, stageSummaries: [], storySummaries: [], drafts: [] };
    const header = createWorkbenchHeaderUi({
        documentRef: { getElementById: () => null },
        getState: () => state,
        getChat: () => [],
        getMemoryStrategyLabel: () => '',
        renderInjectionContent: () => '很长的记忆',
        defaultAutomation: {},
        getAppearanceSettings: () => ({}),
        isPluginEnabled: () => false,
    });
    assert.equal(header.getInjectionStatus(state).short, '已关闭');

    const overview = createWorkflowOverviewModel({
        getState: () => state,
        getChat: () => [],
        getContext: () => ({}),
        buildFloorMemoryIndex: () => ({ aggregates: {} }),
        createMemoryOrchestrationPlan: () => ({}),
        memoryStrategies: { BAKEMONO: 'bakemono', GENERIC: 'generic' },
        workflowModes: { BAKEMONO: 'bakemono', GENERIC: 'generic', MIXED: 'mixed' },
        stageSourceModes: { SUMMARIES: 'summaries' },
        getStageSourceMode: () => 'summaries',
        getUnsummarizedStoryBlocks: () => [],
        getIsBusy: () => false,
        isTaskQueueRunning: () => false,
        isPluginEnabled: () => false,
        logWarning: () => {},
    });
    const health = overview.getOverviewHealth({ total: 10, summarized: 10, missing: 0, pendingDraftCount: 0 }, state);
    assert.equal(health.badge, '已关闭');
    assert.equal(health.tone, 'paused');
    const rec = overview.getOverviewRecommendation(state, {});
    assert.equal(rec.target, 'settings-hub');
    assert.equal(rec.buttonLabel, '去设置中心开启');
});

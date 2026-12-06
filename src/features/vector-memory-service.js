import { latestUserLines, splitRecallQueries } from '../vector/query-split.js';
import { shouldSkipRoutineRecall } from '../vector/recall-gate.js';
import { planStageInjection } from '../memory/stage-on-demand.js';
import { createEmbeddingCache, getEmbeddingCacheKey } from '../vector/embedding-cache.js';
import { runApiRequest } from '../shared/request-policy.js';
import { createBm25Index } from '../vector/bm25-index.js';
import { groupRecallCandidates, markNamedRecords, recallLimits, selectRecallPlan } from '../vector/recall-plan.js';
import { vectorRuntimeFieldNames } from '../core/config-sync.js';
import { isMemoryCurrent, activeStoryCoverage, summaryItems, storyTimeContext } from '../memory/story-state.js';
import { isRpVectorRecord, removeRpVectorCache } from '../vector/source-policy.js';

const sourceUpdatingMessage = '正文仍在更新，待稳定后自动刷新索引。';
class VectorSourceChanged extends Error {}
class BatchUnsupported extends Error {}

export function createVectorMemoryService({
    defaultVectorMemory,
    getState: ensureState,
    normalizeLineEndings,
    stripHtml,
    parseList,
    extractConfiguredTagBlocks,
    stripConfiguredTags,
    unique,
    getContext,
    getFallbackChat,
    toPlainPreview,
    normalizeCustomApiBaseUrl,
    getCustomChatCompletionsUrl,
    extractChatCompletionText,
    rewriteWithTavern,
    recordRequest = () => {},
    parseVectorQueryRewritePayload,
    getClippedVectorText,
    computeHybridRerankScore,
    getMessageVariantKey,
    getHash,
    getActiveCoveredStageHashes,
    memoryStrategies,
    getActiveEpicMemoryBlocks,
    getFiniteMessageIds,
    getSourceStart,
    getSourceEnd,
    getBlockTitle,
    getKindLabel,
    getBlockPlainText,
    blockTypes,
    saveState,
    compactEmbedding,
    createLocalEmbedding,
    getCustomEmbeddingsUrl,
    getCustomRerankUrl = baseUrl => getCustomEmbeddingsUrl(baseUrl).replace(/\/embeddings$/, '/rerank'),
    readVectorMemoryFieldsFromUi,
    syncInjection,
    renderWorkbenchScope,
    workbenchRenderScopes,
    toastr,
    cosineSimilarity,
    countKeywordHits,
    selectHybridCandidates,
    fetchImpl = globalThis.fetch,
    // 剧情事实: (state, recentConversationText) => names of the cards it mentions, joined into the recall keywords.
    getFactsKeywords = () => [],
    // Or both hints at once: { keywords, floors, causalFloors, causalLinks, named }.
    getFactsHints = null,
    isPluginEnabled = () => true,
    getSceneEntities = null,
    getStageMemoryBlocks = null,
    // The floors this round leaves out of what it sends (send-trim): the model does not see them, so recall may bring them.
    getSkippedFloorIds = () => new Set(),
    formatApiFailure = response => `嵌入向量接口请求失败：${response.status} ${response.statusText}`,
    setTimer = globalThis.setTimeout,
    vectorSidecar = null,
    clearTimer = globalThis.clearTimeout,
    embeddingCache = createEmbeddingCache(),
    yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0)),
    waitForSourceSettle = () => new Promise(resolve => setTimeout(resolve, 350)),
} = {}) {
    let vectorIndexTimer = null;
    const recallPlans = new WeakMap();
    let recallRevision = 0, recallController = null;
    const runtimeFields = new Set(vectorRuntimeFieldNames);
    const recallConfigKey = state => JSON.stringify(Object.fromEntries(Object.entries(state.vectorMemory || {})
        .filter(([key]) => !runtimeFields.has(key))));
    function cancelVectorRecall() {
        recallRevision++;
        recallController?.abort();
        recallController = null;
    }
    const recallOutputKey = hits => JSON.stringify(hits.map(hit => [hit.id, hit.memoryHash, hit.recallTier, hit.text]));
    let indexRun = null;
    const lexicalIndex = createBm25Index();
    let lexicalState = null;
    function getLexicalIndex(state) {
        if (lexicalState !== state) {
            lexicalIndex.clear();
            lexicalState = state;
        }
        return lexicalIndex;
    }
    const pausedIndexStates = new WeakSet();
    let cachedSourceState = null, cachedSourceRules = '', sourceTextCache = [];
    const vectorEmbeddingRuntimeCache = new Map();
    function pruneVectorRuntimeCache(limit = 120) {
        while (vectorEmbeddingRuntimeCache.size > limit) {
            const firstKey = vectorEmbeddingRuntimeCache.keys().next().value;
            vectorEmbeddingRuntimeCache.delete(firstKey);
        }
    }
    
    function splitTextIntoChunks(text, chunkSize = defaultVectorMemory.chunkSize, overlap = defaultVectorMemory.overlap) {
        const clean = normalizeLineEndings(stripHtml(text)).replace(/\n{3,}/g, '\n\n').trim();
        if (!clean) {
            return [];
        }
        const safeChunk = Math.max(240, Number(chunkSize || defaultVectorMemory.chunkSize));
        const safeOverlap = Math.min(Math.max(0, Number(overlap || 0)), Math.floor(safeChunk / 2));
        const chunks = [];
        let start = 0;
        while (start < clean.length) {
            let end = Math.min(clean.length, start + safeChunk);
            if (end < clean.length) {
                const naturalBreak = Math.max(clean.lastIndexOf('\n', end), clean.lastIndexOf('。', end), clean.lastIndexOf('！', end), clean.lastIndexOf('？', end));
                if (naturalBreak > start + safeChunk * 0.55) {
                    end = naturalBreak + 1;
                }
            }
            const chunk = clean.slice(start, end).trim();
            if (chunk) {
                chunks.push({ text: chunk, start, end });
            }
            if (end >= clean.length) {
                break;
            }
            start = Math.max(end - safeOverlap, start + 1);
        }
        return chunks;
    }
    
    function getVectorSummaryTags(state = ensureState()) {
        return parseList(state.vectorMemory.summaryTags || defaultVectorMemory.summaryTags);
    }
    
    function extractVectorSummaryText(text, state = ensureState()) {
        const summaryTags = getVectorSummaryTags(state);
        const source = /<rpEvents\b/i.test(String(text || '')) ? stripConfiguredTags(text, ['rpEvents']) : text;
        const blocks = extractConfiguredTagBlocks(source, summaryTags.length ? summaryTags : ['bakemono', 'summaryDraft'])
            .map(block => block.content)
            .filter(Boolean);
        if (!blocks.length) {
            return '';
        }
        return normalizeLineEndings(blocks.join('\n\n')).replace(/\n{3,}/g, '\n\n').trim();
    }
    
    function getVectorBodyText(text, state = ensureState()) {
        const excludeTags = unique([
            ...parseList(state.scanRules?.excludeTags || ''),
            ...parseList(state.vectorMemory.excludeTags || defaultVectorMemory.excludeTags),
        ]);
        const summaryTags = getVectorSummaryTags(state);
        return normalizeLineEndings(stripHtml(stripConfiguredTags(text, unique([...excludeTags, ...summaryTags, 'script', 'style', 'rpEvents'])))).trim();
    }
    
    function getVectorSourceMessages(state = ensureState()) {
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        const maxIndexedMessages = Math.max(0, Number(state.vectorMemory.maxIndexedMessages ?? defaultVectorMemory.maxIndexedMessages));
        const rules = JSON.stringify([state.scanRules?.excludeTags, state.vectorMemory.excludeTags, state.vectorMemory.summaryTags]);
        if (cachedSourceState !== state || cachedSourceRules !== rules) {
            cachedSourceState = state;
            cachedSourceRules = rules;
            sourceTextCache = [];
        }
        sourceTextCache.length = sourceChat.length;
        const items = sourceChat
            .map((message, messageId) => {
                const raw = message?.mes || '';
                let cached = sourceTextCache[messageId];
                if (!cached || cached.raw !== raw) {
                    cached = { raw, cleanedText: getVectorBodyText(raw, state), summaryText: extractVectorSummaryText(raw, state) };
                    sourceTextCache[messageId] = cached;
                }
                return { message, messageId, cleanedText: cached.cleanedText, summaryText: cached.summaryText };
            })
            .filter(({ message }) => message?.mes && (state.vectorMemory.includeHidden !== false || !message.is_system))
            .filter(({ message }) => state.vectorMemory.includeUser === true || !message.is_user);
        return maxIndexedMessages > 0 ? items.slice(-maxIndexedMessages) : items;
    }
    
    function getVectorCleanedMessageText(messageId, state = ensureState()) {
        const match = getVectorSourceMessages(state).find(item => Number(item.messageId) === Number(messageId));
        return String(match?.cleanedText || '').trim();
    }
    
    function getRecentConversationQuery(maxMessages = 8) {
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        return sourceChat
            .map((message, messageId) => ({ message, messageId }))
            .filter(({ message }) => message?.mes && !message.is_system)
            .slice(-Math.max(1, Number(maxMessages || 8)))
            .map(({ message, messageId }) => `${message.is_user ? '用户' : '助手'} #${messageId}: ${stripHtml(stripConfiguredTags(message.mes || '', ['rpEvents']))}`)
            .join('\n')
            .trim();
    }
    
    function getRecentRecallMessages(state = ensureState(), maxMessages = 8) {
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        return sourceChat
            .filter(message => message?.mes && !message.is_system)
            .slice(-Math.max(1, Number(maxMessages || 8)))
            .map(message => ({ isUser: !!message.is_user, text: getVectorBodyText(message.mes, state) }));
    }

    function getVectorQueryText(state = ensureState(), explicitQuery = '') {
        const current = String(explicitQuery || '').trim() || getRecentConversationQuery(8);
        const keywords = parseList(state.vectorMemory.keywordTriggers).join(' ');
        return [current, keywords].filter(Boolean).join('\n\n关键词提示：');
    }
    
    function getVectorRewriteIntentText(baseQuery = '') {
        const clean = String(baseQuery || '')
            .split(/\n\n关键词提示：/)[0]
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);
        const userLine = [...clean].reverse().find(line => /^用户\s*#?\d*\s*[:：]/.test(line));
        const lastLine = userLine || clean.at(-1) || '';
        return toPlainPreview(lastLine.replace(/^(?:用户|助手)\s*#?\d*\s*[:：]\s*/, '').trim(), 220);
    }
    
    async function callVectorQueryRewriteModel(prompt, systemPrompt, state = ensureState(), options = {}) {
        const provider = String(state.vectorMemory.queryRewriteProvider || defaultVectorMemory.queryRewriteProvider);
        if (provider === 'custom') {
            const queryConfig = state.vectorMemory.queryCustomApi || {};
            const embeddingConfig = state.vectorMemory.customApi || {};
            const baseUrl = normalizeCustomApiBaseUrl(queryConfig.baseUrl || embeddingConfig.baseUrl || '');
            const model = String(queryConfig.model || '').trim();
            const apiKey = String(queryConfig.apiKey || embeddingConfig.apiKey || '').trim();
            if (!baseUrl || !model) {
                throw new Error('查询重写需要聊天模型。请填写改写模型；接口地址和密钥可留空复用嵌入向量接口。');
            }
            const data = await runApiRequest({ url: getCustomChatCompletionsUrl(baseUrl), fetchImpl, timeoutMs: 120000, signal: options.signal,
                onDispatch: () => recordRequest(state, 'rewrite'),
                formatError: response => formatApiFailure(response, '查询重写请求失败'), init: {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                },
                body: JSON.stringify({
                    model,
                    messages: [
                        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
                        { role: 'user', content: prompt },
                    ],
                    temperature: 0.1,
                    top_p: 0.8,
                    max_tokens: 900,
                    stream: false,
                    enable_thinking: false,
                }),
            } });
            if (data?.choices?.[0]?.finish_reason && data.choices[0].finish_reason !== 'stop') {
                throw new Error('查询重写输出未完整结束，请检查输出上限。');
            }
            const content = extractChatCompletionText(data);
            if (!content) {
                throw new Error('查询重写没有返回可用内容。');
            }
            return content;
        }
        recordRequest(state, 'rewrite');
        return await rewriteWithTavern({ prompt, systemPrompt, signal: options.signal });
    }
    
    // Queries as { text, weight }. A search by hand is one query; otherwise the latest lines one by one (see
    // query-split.js), which needs no model, so a failed rewrite does not leave a round without recall.
    async function prepareWeightedQueries(explicitQuery = '', state = ensureState(), options = {}) {
        const baseQuery = getVectorQueryText(state, explicitQuery);
        const mode = String(state.vectorMemory.queryMode || defaultVectorMemory.queryMode);
        state.vectorMemory.lastRewriteIntent = getVectorRewriteIntentText(baseQuery);
        state.vectorMemory.lastInferredKeywords = [];
        if (!baseQuery.trim()) {
            return [];
        }
        const whole = text => ({ text, weight: 1 });
        const distinct = (list, max) => { const seen = new Set(); return list.filter(query => query.text && !seen.has(query.text) && seen.add(query.text)).slice(0, max); };
        const split = String(explicitQuery || '').trim() ? [] : splitRecallQueries(getRecentRecallMessages(state));
        const lines = split.length ? split : [whole(baseQuery)];
        if (mode === 'off') {
            return lines;
        }
        if (mode === 'local') {
            return distinct([...lines, ...parseList(state.vectorMemory.keywordTriggers).map(whole)], 8);
        }
        const systemPrompt = '你是剧情记忆检索的查询改写器。关闭思考过程。只输出 INTENT、Q1-Q5 与 KEYWORDS 七行中文，不输出解释、英文、JSON、Markdown 或分析。';
        const prompt = `${state.vectorMemory.queryRewritePrompt || defaultVectorMemory.queryRewritePrompt}
    ${storyTimeContext(state)}
    
    <最近剧情>
    ${baseQuery}
    </最近剧情>
    
    请严格输出下面 7 行，不要输出任何解释、标题、JSON 或 Markdown：
    INTENT: 一句话检索意图
    Q1: 第一条旧记忆检索线索
    Q2: 第二条旧记忆检索线索
    Q3: 第三条旧记忆检索线索
    Q4: 第四条旧记忆检索线索
    Q5: 第五条旧记忆检索线索
    KEYWORDS: 这一轮最关键的人名、地名、物品，最多 6 个，用顿号分隔，只写最近剧情里原样出现过的词`;
        let rewritten;
        try {
            rewritten = await callVectorQueryRewriteModel(prompt, systemPrompt, state, options);
        } catch (error) {
            if (options.signal?.aborted || !split.length) throw error;
            console.warn('[BakemonoMemory] vector query rewrite failed, searching the latest lines', error);
            state.vectorMemory.lastRewriteIntent = '改写失败，这一轮直接用最新发言查';
            return split;
        }
        const payload = parseVectorQueryRewritePayload(rewritten);
        if (payload.intent) {
            state.vectorMemory.lastRewriteIntent = payload.intent;
        }
        // A keyword only counts if it really appears in the recent conversation, so a guessed name cannot steer recall.
        const recentText = String(baseQuery).split(/\n\n关键词提示：/)[0].toLowerCase();
        const own = new Set(parseList(state.vectorMemory.keywordTriggers).map(word => word.toLowerCase()));
        state.vectorMemory.lastInferredKeywords = unique(payload.keywords || [])
            .filter(word => recentText.includes(word.toLowerCase()) && !own.has(word.toLowerCase()))
            .slice(0, 6);
        const queries = unique(payload.queries)
            .map(text => text.slice(0, 260))
            .filter(Boolean)
            .slice(0, 6);
        if (!queries.length) {
            if (split.length) {
                state.vectorMemory.lastRewriteIntent = '改写没有结果，这一轮直接用最新发言查';
                return split;
            }
            throw new Error('查询重写没有生成有效检索句。');
        }
        // The user's own words stay a query: a rewrite can drift, the line itself cannot.
        return distinct([...queries.map(whole), ...split.filter(query => query.weight === 1).slice(0, 2)], 8);
    }

    async function prepareVectorQueries(explicitQuery = '', state = ensureState(), options = {}) {
        return (await prepareWeightedQueries(explicitQuery, state, options)).map(query => query.text);
    }

    // The queries of a round go in one request where the endpoint allows it; what was asked before costs nothing.
    async function getQueryEmbeddings(queries, state, { signal } = {}) {
        if (state.vectorMemory.embeddingProvider !== 'custom-openai' || queries.length < 2) {
            const embeddings = [];
            for (const query of queries) embeddings.push(await getEmbeddingForText(query, state, { signal }));
            return embeddings;
        }
        const space = getEmbeddingSpaceKey(state);
        const assertCurrent = () => {
            if (ensureState() !== state || getEmbeddingSpaceKey(state) !== space) throw new Error('聊天或向量配置已变化，请在当前聊天重试。');
        };
        const items = [];
        for (const text of queries) {
            const key = await getEmbeddingCacheKey(space, text);
            let embedding = vectorEmbeddingRuntimeCache.get(key);
            if (!Array.isArray(embedding)) { try { embedding = await embeddingCache.get(key); } catch {} }
            items.push({ key, text, embedding: Array.isArray(embedding) ? embedding : null });
        }
        await embedMissing(items.filter(item => !item.embedding), state, { signal, onBatch: async () => {}, check: assertCurrent });
        assertCurrent();
        for (const item of items) vectorEmbeddingRuntimeCache.set(item.key, item.embedding);
        pruneVectorRuntimeCache();
        return items.map(item => item.embedding);
    }
    
    function getAssistantMessageCount() {
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        return sourceChat.filter(message => message?.mes && !message.is_user && !message.is_system).length;
    }
    
    function getVisibleConversationMessageCount() {
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        return sourceChat.filter(message => message?.mes && !message.is_system).length;
    }
    
    function getRecentVisibleConversationMessageIds(limit = defaultVectorMemory.contextWindowMessages) {
        const max = Math.max(0, Number(limit || 0));
        if (!max) {
            return new Set();
        }
        const context = getContext();
        const sourceChat = context.chat || getFallbackChat?.() || [];
        const skipped = getSkippedFloorIds() || new Set();
        return new Set(sourceChat
            .map((message, messageId) => ({ message, messageId }))
            .filter(({ message }) => message?.mes && !message.is_system)
            .slice(-max)
            .map(({ messageId }) => Number(messageId))
            .filter(messageId => !skipped.has(messageId)));
    }
    
    function getVectorRecallSourceRecords(state = ensureState()) {
        removeRpVectorCache(state.vectorMemory);
        const records = Array.isArray(state.vectorMemory.records) ? state.vectorMemory.records : [];
        const contextWindowMessages = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
        if (state.vectorMemory.skipIfAllInContext === false || contextWindowMessages <= 0) {
            return records;
        }
        const recentVisibleIds = getRecentVisibleConversationMessageIds(contextWindowMessages);
        if (!recentVisibleIds.size) {
            return records;
        }
        return records.filter(record => !recentVisibleIds.has(Number(record.messageId)));
    }
    
    function shouldSkipVectorRecallForRecentWindow(state = ensureState()) {
        const contextWindowMessages = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
        if (state.vectorMemory.skipIfAllInContext === false || contextWindowMessages <= 0) {
            return false;
        }
        const records = Array.isArray(state.vectorMemory.records) ? state.vectorMemory.records : [];
        if (!records.length) {
            return false;
        }
        const recentVisibleIds = getRecentVisibleConversationMessageIds(contextWindowMessages);
        if (!recentVisibleIds.size) {
            return false;
        }
        return !getVectorRecallSourceRecords(state).length;
    }
    
    function makeVectorRecordSummary(text, maxChars = defaultVectorMemory.summaryMaxChars) {
        const clean = normalizeLineEndings(stripHtml(text)).replace(/\n{3,}/g, '\n\n').trim();
        if (!clean) {
            return '';
        }
    
        const hasSummaryEnvelope = /<bakemono\b|<summary\b|剧情摘要|阶段总结|多次总结|剧集终了|长期总览|纪元回溯|正文摘要/i.test(text);
        const sectionLines = clean
            .split(/\n+/)
            .map(line => line.trim())
            .filter(line => line.length >= 12)
            .filter(line => (
                /摘要|总结|事件|关系|线索|伏笔|暗线|第四面墙|角色|地点|时间/.test(line)
                && (/[:：]|[【】\[\]]|^[-*➤]/.test(line) || /摘要|总结/.test(line))
            ));
    
        if (sectionLines.length) {
            return getClippedVectorText(sectionLines.slice(0, 8).join('\n'), Math.max(120, Number(maxChars || defaultVectorMemory.summaryMaxChars)));
        }
    
        if (!hasSummaryEnvelope) {
            return '';
        }
    
        return getClippedVectorText(clean, Math.max(120, Number(maxChars || defaultVectorMemory.summaryMaxChars)));
    }
    
    function computeVectorRerankScore(item, queries = [], state = ensureState()) {
        return computeHybridRerankScore(item, {
            keywordBoost: state.vectorMemory.keywordBoost ?? defaultVectorMemory.keywordBoost,
            explicitKeywordCount: parseList(state.vectorMemory.keywordTriggers).length,
        });
    }
    
    function clearVectorRecall(reason = '', state = ensureState()) {
        recallPlans.delete(state);
        if (lexicalState !== state || !state.vectorMemory.records?.length) {
            lexicalIndex.clear();
            lexicalState = state;
        }
        state.vectorMemory.lastHits = [];
        state.vectorMemory.lastQueries = [];
        state.vectorMemory.lastRewriteIntent = '';
        state.vectorMemory.lastInferredKeywords = [];
        state.vectorMemory.lastFactsKeywords = [];
        state.vectorMemory.lastFactsFloors = [];
        state.vectorMemory.lastEmbeddingCandidates = [];
        state.vectorMemory.lastRerankCandidates = [];
        state.vectorMemory.lastQuery = '';
        state.vectorMemory.estimatedChars = 0;
        state.vectorMemory.trimmedHitCount = 0;
        state.vectorMemory.lastRecallSkippedReason = reason;
        return [];
    }
    
    function serializeVectorRecallItem(item, options = {}) {
        const score = Number((item.rerankScore ?? item.score ?? 0).toFixed(4));
        const similarity = Number((item.embeddingScore ?? item.similarity ?? 0).toFixed(4));
        return {
            id: item.id,
            kind: item.kind || 'message',
            recallTier: options.recallTier || item.recallTier || '',
            messageId: item.messageId,
            chunkIndex: item.chunkIndex,
            sourceTextStart: item.sourceTextStart,
            sourceTextEnd: item.sourceTextEnd,
            role: item.role,
            isHidden: !!item.isHidden,
            isSavedSummary: !!item.isSavedSummary,
            summaryType: item.summaryType || '',
            guaranteed: item.guaranteed || '',
            title: item.title || `楼层 ${item.messageId}`,
            text: getClippedVectorText(item.text || item.summary || '', Number(options.textLimit || 480)),
            preview: toPlainPreview(item.preview || item.text || item.summary || '', Number(options.previewLimit || 220)),
            matchedText: getClippedVectorText(item.matchedText || item.text || '', 360),
            matchedChunks: item.matchedChunks || 1,
            keywordHits: item.keywordHitsTotal || item.keywordHits || 0,
            lexicalScore: Number((item.lexicalScore || 0).toFixed(4)),
            matchedTerms: Array.isArray(item.matchedTerms) ? item.matchedTerms.slice(0, 8) : [],
            matchedPhrases: Array.isArray(item.matchedPhrases) ? item.matchedPhrases.slice(0, 8) : [],
            matchedKeywords: Array.isArray(item.matchedKeywords) ? item.matchedKeywords.slice(0, 8) : [],
            decisionReason: item.decisionReason || '',
            truncated: !!item.truncated,
            score,
            similarity,
            rerankScore: Number((item.rerankScore ?? score).toFixed(4)),
            ...(item.apiRerankScore != null ? { apiRerankScore: Number(Number(item.apiRerankScore).toFixed(4)) } : {}),
        };
    }
    
    function getVectorSourceSignature(state = ensureState()) {
        return [
            getEmbeddingSpaceKey(state),
            JSON.stringify(['index-v5', state.vectorMemory.summaryMaxChars ?? defaultVectorMemory.summaryMaxChars]),
            ...getVectorSourceMessages(state)
                .map(({ message, messageId, cleanedText, summaryText }) => `${messageId}:${getMessageVariantKey(message)}:${getHash(cleanedText || '')}:${getHash(summaryText || '')}`),
            ...getVectorSavedSummarySources(state)
                .map(source => `saved:${source.type}:${source.hash}:${getHash(source.text || '')}`),
        ].join('|');
    }
    
    function getInjectedSummaryHashesForVector(state = ensureState()) {
        const coveredStoryHashes = activeStoryCoverage(state);
        const coveredStageHashes = getActiveCoveredStageHashes(state);
        // What may go on demand has to be in the index whether or not recall works this round, or the index would change with it.
        const stageBlocks = (getStageMemoryBlocks ? getStageMemoryBlocks(state) : state.stageSummaries || []).filter(summary => !coveredStageHashes.has(summary.hash));
        const onDemand = new Set(planStageInjection(state, stageBlocks).onDemand.map(summary => summary.hash));
        return new Set([
            ...(state.memoryStrategy === memoryStrategies.GENERIC
                ? (state.storySummaries || [])
                    .filter(summary => summary.hash && isMemoryCurrent(state, summary) && !coveredStoryHashes.has(summary.hash))
                    .map(summary => summary.hash)
                : []),
            ...(state.stageSummaries || [])
                .filter(summary => summary.hash && isMemoryCurrent(state, summary) && !coveredStageHashes.has(summary.hash) && !onDemand.has(summary.hash))
                .map(summary => summary.hash),
            ...getActiveEpicMemoryBlocks(state)
                .map(summary => summary.hash)
                .filter(Boolean),
        ]);
    }
    
    function getVectorSavedSummarySources(state = ensureState()) {
        const summaryMax = Math.max(120, Number(state.vectorMemory.summaryMaxChars || defaultVectorMemory.summaryMaxChars));
        const sources = [];
        const injectedSummaryHashes = getInjectedSummaryHashesForVector(state);
        const addSummary = (summary, type) => {
            if (!isMemoryCurrent(state, summary)) return;
            const raw = stripConfiguredTags(String(summary?.content || ''), ['rpEvents']).trim();
            if (!summary?.hash || !raw) {
                return;
            }
            if (injectedSummaryHashes.has(summary.hash)) {
                return;
            }
            const sourceMessageIds = getFiniteMessageIds(summary.sourceMessageIds || []);
            const sourceStart = Number.isFinite(summary.sourceStart)
                ? Number(summary.sourceStart)
                : getSourceStart(sourceMessageIds);
            const sourceEnd = Number.isFinite(summary.sourceEnd)
                ? Number(summary.sourceEnd)
                : getSourceEnd(sourceMessageIds);
            const title = summary.title || getBlockTitle(raw, getKindLabel(type));
            const text = getBlockPlainText(raw) || normalizeLineEndings(stripHtml(raw)).trim();
            if (!text) {
                return;
            }
            sources.push({
                id: `vec-saved-${type}-${summary.hash}`,
                hash: summary.hash,
                type,
                messageId: Number.isFinite(sourceStart) && sourceStart < Number.MAX_SAFE_INTEGER ? sourceStart : Number.MAX_SAFE_INTEGER,
                sourceStart,
                sourceEnd,
                sourceMessageIds,
                title: `${getKindLabel(type)}：${title}`,
                text,
                embedText: getClippedVectorText(text, summaryMax),
                preview: toPlainPreview(text, 180),
                createdAt: summary.createdAt || '',
            });
        };
        (state.storySummaries || [])
            .filter(summary => ['backfill', 'turn', 'inline', 'manual', 'turn_manual', 'turn_auto', 'inline_summary', 'backup_tag'].includes(String(summary.sourceKind || summary.metadata?.sourceKind || '')))
            .forEach(summary => addSummary(summary, blockTypes.STORY));
        (state.stageSummaries || []).forEach(summary => addSummary(summary, blockTypes.STAGE));
        (state.epicSummaries || []).forEach(summary => addSummary(summary, blockTypes.EPIC));
        return sources;
    }
    
    // The index may still be on its way from its own file; nothing decides "missing" before that has been tried once.
    const sidecarTried = new WeakSet();
    const waitsForSidecar = state => !!vectorSidecar && !state.vectorMemory.records?.length && !!state.vectorMemory.sidecar?.path;
    async function whenRecordsReady(state = ensureState()) {
        if (!vectorSidecar) return false;
        sidecarTried.add(state.vectorMemory);
        return await vectorSidecar.load(state.vectorMemory);
    }
    let sidecarSaveTimer = null;
    function scheduleSidecarSave(state) {
        if (!vectorSidecar) return;
        clearTimer(sidecarSaveTimer);
        sidecarSaveTimer = setTimer(async () => {
            if (ensureState() !== state) return;
            try {
                if (await vectorSidecar.save(state.vectorMemory) && ensureState() === state) saveState();
            } catch (error) {
                // The records stay in the chat file until a later index can be written.
                console.warn('[BakemonoMemory] vector index file could not be written', error);
            }
        }, 2000);
    }

    function markVectorIndexDirty(reason = 'changed', state = ensureState()) {
        // Chats saved before 1.25.1 carry their vectors in the chat file; this moves them out (a no-op once moved).
        scheduleSidecarSave(state);
        if (waitsForSidecar(state) && !sidecarTried.has(state.vectorMemory)) {
            void whenRecordsReady(state).then(() => { if (ensureState() === state) markVectorIndexDirty(reason, state); });
            return;
        }
        if (state.vectorMemory.records?.length && state.vectorMemory.lastIndexedSignature === getVectorSourceSignature(state)) {
            if (state.vectorMemory.dirty) {
                state.vectorMemory.dirty = false;
                state.vectorMemory.dirtyReason = '';
                if (String(state.vectorMemory.lastRecallSkippedReason || '').startsWith('索引待刷新：')) state.vectorMemory.lastRecallSkippedReason = '';
                saveState();
            }
            return;
        }
        state.vectorMemory.dirty = true;
        state.vectorMemory.dirtyReason = reason;
        clearVectorRecall(`索引待刷新：${reason}`, state);
        saveState();
        scheduleVectorAutoIndex(reason);
    }
    
    function scheduleVectorAutoIndex(reason = 'auto') {
        if (!isPluginEnabled()) {
            clearTimer(vectorIndexTimer);
            vectorIndexTimer = null;
            return;
        }
        const state = ensureState();
        if (!state.vectorMemory.enabled || state.vectorMemory.autoIndex === false || pausedIndexStates.has(state) || state.vectorMemory.lastIndexError) {
            return;
        }
        clearTimer(vectorIndexTimer);
        vectorIndexTimer = setTimer(async () => {
            if (!isPluginEnabled() || ensureState() !== state || pausedIndexStates.has(state) || state.vectorMemory.lastIndexError || indexRun?.state === state
                || !state.vectorMemory.enabled || state.vectorMemory.autoIndex === false) return;
            const configuration = indexConfigurationKey(state);
            try {
                await buildVectorMemoryIndex({ silent: true, reason });
            } catch (error) {
                if (ensureState() !== state || pausedIndexStates.has(state) || configuration !== indexConfigurationKey(state)) return;
                state.vectorMemory.lastIndexError = '自动索引已暂停：上次请求未完成。请检查已保存配置后，点击“建立 / 刷新索引”重试。';
                saveState();
                renderWorkbenchScope(workbenchRenderScopes.VECTOR, state.vectorMemory.lastIndexError);
                toastr.warning(`向量自动索引失败：${error?.message || error} 自动索引已暂停，请手动重试。`);
            }
        }, 1200);
    }

    function deferSourceUpdate(state) {
        state.vectorMemory.dirty = true;
        state.vectorMemory.dirtyReason = '正文仍在更新';
        clearVectorRecall(sourceUpdatingMessage, state);
        saveState();
        renderWorkbenchScope(workbenchRenderScopes.VECTOR, sourceUpdatingMessage);
        scheduleVectorAutoIndex('正文稳定后刷新');
        return [];
    }
    
    function getEmbeddingSpaceKey(state) {
        const config = state.vectorMemory;
        return JSON.stringify(['embedding-native-v1', config.embeddingProvider || 'local',
            config.embeddingProvider === 'custom-openai' ? getCustomEmbeddingsUrl(config.customApi?.baseUrl || 'http://unconfigured.invalid') : '',
            config.customApi?.model || '', config.embeddingProvider === 'custom-openai' ? 'native' + (maxDimensions(config) ? ':' + maxDimensions(config) : '') : config.embeddingDimensions || defaultVectorMemory.embeddingDimensions]);
    }

    const maxDimensions = config => Math.max(0, Math.floor(Number(config?.embeddingMaxDimensions) || 0));
    // Keeps the first N values (the model's own shorter vector for Matryoshka-trained models); compactEmbedding
    // then normalises it again.
    function capDimensions(vector, config) {
        const cap = maxDimensions(config);
        return cap && vector.length > cap ? vector.slice(0, cap) : vector;
    }

    async function getEmbeddingForText(text, state = ensureState(), options = {}) {
        const source = String(text || '');
        const space = getEmbeddingSpaceKey(state);
        const cacheKey = options.key || await getEmbeddingCacheKey(space, source);
        const assertCurrent = () => {
            if (options.signal?.aborted) throw new Error('索引已暂停，已完成片段可在下次继续使用。');
            if (ensureState() !== state || getEmbeddingSpaceKey(state) !== space || (options.space && options.space !== space)) throw new Error('聊天或向量配置已变化，请在当前聊天重试。');
        };
        assertCurrent();
        if (Array.isArray(vectorEmbeddingRuntimeCache.get(cacheKey))) {
            return vectorEmbeddingRuntimeCache.get(cacheKey);
        }
        const dimensions = Math.max(32, Number(state.vectorMemory.embeddingDimensions || defaultVectorMemory.embeddingDimensions));
        if (state.vectorMemory.embeddingProvider === 'custom-openai') {
            let embedding;
            try { embedding = await embeddingCache.get(cacheKey); } catch {}
            assertCurrent();
            if (!embedding) {
                embedding = compactEmbedding(capDimensions(await fetchCustomEmbedding(source, state, options), state.vectorMemory), dimensions);
                assertCurrent();
                try { await embeddingCache.put(cacheKey, embedding); } catch {}
            }
            assertCurrent();
            vectorEmbeddingRuntimeCache.set(cacheKey, embedding);
            pruneVectorRuntimeCache();
            return embedding;
        }
        const embedding = compactEmbedding(createLocalEmbedding(source, dimensions), dimensions);
        vectorEmbeddingRuntimeCache.set(cacheKey, embedding);
        pruneVectorRuntimeCache();
        return embedding;
    }
    
    async function fetchCustomEmbedding(text, state = ensureState(), options = {}) {
        const config = state.vectorMemory.customApi || {};
        const baseUrl = normalizeCustomApiBaseUrl(config.baseUrl);
        const apiKey = String(config.apiKey || '').trim();
        const model = String(config.model || '').trim();
        if (!baseUrl || !model) {
            throw new Error('嵌入向量接口需要填写接口地址和模型。');
        }
        const cap = maxDimensions(state.vectorMemory), endpoint = baseUrl + '|' + model;
        const request = dimensions => runApiRequest({ url: getCustomEmbeddingsUrl(baseUrl), fetchImpl,
            onDispatch: () => recordRequest(state, 'embedding'),
            signal: options.signal, timeoutMs: 120000,
            formatError: response => formatApiFailure(response, '嵌入向量接口请求失败'),
            init: {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({ model, input: text, ...(dimensions ? { dimensions } : {}) }),
        } });
        let data;
        if (cap && !noDimensionsParameter.has(endpoint)) {
            try { data = await request(cap); }
            catch (error) {
                if (options.signal?.aborted) throw error;
                // Many endpoints do not know `dimensions`; the vector is then cut here instead.
                noDimensionsParameter.add(endpoint);
            }
        }
        data ??= await request(0);
        if (Array.isArray(text)) {
            // Rows may come back out of order; `index` says which input each belongs to.
            const rows = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)) : [];
            if (rows.length !== text.length) throw new BatchUnsupported();
            return rows.map(row => validEmbedding(row?.embedding));
        }
        return validEmbedding(data?.data?.[0]?.embedding);
    }

    function validEmbedding(embedding) {
        if (!Array.isArray(embedding) || !embedding.length || embedding.length > 16384 || !embedding.some(value => value !== 0) || !embedding.every(value => typeof value === 'number' && Number.isFinite(value))) {
            throw new Error('嵌入向量接口没有返回有效数值向量，请确认模型支持 embeddings。');
        }
        return embedding.map(Number);
    }

    function normalizeRerankScore(raw) {
        const value = Number(raw);
        if (!Number.isFinite(value)) return null;
        if (value >= 0 && value <= 1) return value;
        return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, value))));
    }

    async function fetchCustomRerank(queryText, documents, state = ensureState(), options = {}) {
        const rerankConfig = state.vectorMemory.rerankCustomApi || {};
        const embedConfig = state.vectorMemory.customApi || {};
        const queryConfig = state.vectorMemory.queryCustomApi || {};
        const baseUrl = normalizeCustomApiBaseUrl(rerankConfig.baseUrl || embedConfig.baseUrl || queryConfig.baseUrl || '');
        const apiKey = String(rerankConfig.apiKey || embedConfig.apiKey || queryConfig.apiKey || '').trim();
        const model = String(rerankConfig.model || '').trim();
        if (!baseUrl || !model) {
            throw new Error('重排接口需要填写精排模型；接口地址和密钥可留空复用嵌入接口。');
        }
        const docs = (Array.isArray(documents) ? documents : []).map(doc => String(doc || ''));
        if (!docs.length) return new Map();
        const data = await runApiRequest({
            url: getCustomRerankUrl(baseUrl),
            fetchImpl,
            onDispatch: () => recordRequest(state, 'rerank'),
            signal: options.signal,
            timeoutMs: 25000,
            formatError: response => formatApiFailure(response, '向量精排接口请求失败'),
            init: {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                },
                body: JSON.stringify({ model, query: String(queryText || ''), documents: docs, top_n: docs.length }),
            },
        });
        const rows = Array.isArray(data?.results) ? data.results : Array.isArray(data?.data) ? data.data : null;
        if (!rows || !rows.length) {
            throw new Error('向量精排接口没有返回有效的 results 列表，请确认模型支持 /v1/rerank。');
        }
        const scores = new Map();
        for (const row of rows) {
            const idx = Number(row?.index);
            const norm = normalizeRerankScore(row?.relevance_score ?? row?.score);
            if (Number.isInteger(idx) && idx >= 0 && idx < docs.length && norm !== null) {
                scores.set(idx, norm);
            }
        }
        if (!scores.size) {
            throw new Error('向量精排接口返回中没有可读取的相关度分数。');
        }
        return scores;
    }

    // Building an index used to send one request per text, one after another: thousands of floors took most of
    // an hour. Texts now go EMBED_BATCH at a time (the OpenAI embeddings API takes a list). An endpoint that
    // answers a list with the wrong number of rows, or refuses it, gets single texts for the rest of the session.
    const EMBED_BATCH = 16, EMBED_BATCH_CHARS = 24000;
    const singleOnlyEndpoints = new Set(), noDimensionsParameter = new Set();
    async function embedMissing(items, state, { signal, onBatch, check }) {
        const config = state.vectorMemory;
        const endpoint = String(config.customApi?.baseUrl || '') + '|' + (config.customApi?.model || '');
        const dimensions = Math.max(32, Number(config.embeddingDimensions || defaultVectorMemory.embeddingDimensions));
        for (let start = 0; start < items.length;) {
            let end = start + 1, chars = items[start].text.length;
            while (end < items.length && end - start < EMBED_BATCH && chars + items[end].text.length <= EMBED_BATCH_CHARS) chars += items[end++].text.length;
            const batch = items.slice(start, end);
            let vectors = null;
            if (batch.length > 1 && !singleOnlyEndpoints.has(endpoint)) {
                try { vectors = await fetchCustomEmbedding(batch.map(item => item.text), state, { signal }); }
                catch (error) { if (signal?.aborted) throw error; singleOnlyEndpoints.add(endpoint); }
            }
            if (!vectors) {
                vectors = [];
                for (const item of batch) vectors.push(await fetchCustomEmbedding(item.text, state, { signal }));
            }
            // A reply for a model or chat that is no longer current must not reach the cache.
            check();
            for (let i = 0; i < batch.length; i++) {
                batch[i].embedding = compactEmbedding(capDimensions(vectors[i], config), dimensions);
                try { await embeddingCache.put(batch[i].key, batch[i].embedding); } catch {}
            }
            start = end;
            await onBatch(batch.length);
        }
    }
    
    async function buildVectorMemoryIndex({ silent = false } = {}) {
        const state = ensureState();
        if (waitsForSidecar(state)) {
            await whenRecordsReady(state);
            if (ensureState() !== state) return state.vectorMemory.records || [];
        }
        removeRpVectorCache(state.vectorMemory);
        if (silent && (pausedIndexStates.has(state) || state.vectorMemory.lastIndexError)) return state.vectorMemory.records || [];
        if (!silent) {
            pausedIndexStates.delete(state);
            state.vectorMemory.lastIndexError = '';
        }
        if (indexRun && indexRun.state !== state) {
            indexRun.controller.abort();
            indexRun = null;
        }
        if (indexRun) return indexRun.promise;
        const controller = new AbortController();
        const run = { controller, state };
        const configuration = indexConfigurationKey(state);
        indexRun = run;
        run.promise = (async () => {
            // Keep this build's completed embeddings across source-only retries.
            const reusable = new Map();
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    if (configuration !== indexConfigurationKey(state)) throw new Error('向量配置已变化，本次索引未覆盖原索引。');
                    return await performIndexBuild({ silent, signal: controller.signal, reusable, configuration });
                }
                catch (error) {
                    if (!(error instanceof VectorSourceChanged) || ensureState() !== state || controller.signal.aborted) throw error;
                    if (attempt < 2) {
                        await waitForSourceSettle();
                        if (ensureState() !== state || controller.signal.aborted) throw new Error('索引已暂停或聊天已切换。');
                        continue;
                    }
                    deferSourceUpdate(state);
                    return false;
                }
            }
        })().catch(error => {
            if (controller.signal.aborted && pausedIndexStates.has(state) && ensureState() === state) return false;
            if (ensureState() === state && configuration === indexConfigurationKey(state) && !controller.signal.aborted) {
                state.vectorMemory.lastIndexError = '自动索引已暂停：上次请求未完成。请检查已保存配置后，点击“建立 / 刷新索引”重试。';
                saveState();
            }
            throw error;
        }).finally(() => {
            if (indexRun === run) indexRun = null;
        });
        return run.promise;
    }

    function pauseVectorIndex() {
        const state = ensureState();
        pausedIndexStates.add(state);
        clearTimer(vectorIndexTimer);
        indexRun?.controller.abort();
        renderWorkbenchScope(workbenchRenderScopes.VECTOR, '索引已暂停；点击建立 / 刷新索引继续。已完成片段会尽可能复用。');
    }

    function indexConfigurationKey(state) {
        return JSON.stringify([getEmbeddingSpaceKey(state), state.scanRules?.excludeTags,
            ...['enabled', 'summaryMaxChars', 'maxIndexedMessages', 'includeHidden', 'includeUser', 'excludeTags', 'summaryTags']
                .map(key => state.vectorMemory[key] ?? defaultVectorMemory[key])]);
    }

    async function performIndexBuild({ silent = false, signal, reusable = new Map(), configuration } = {}) {
        const state = ensureState();
        const signature = getVectorSourceSignature(state);
        const space = getEmbeddingSpaceKey(state);
        if (silent && !state.vectorMemory.dirty && state.vectorMemory.lastIndexedSignature === signature) {
            return state.vectorMemory.records || [];
        }
        const records = [];
        for (const [key, embedding] of (state.vectorMemory.records || [])
            .filter(record => record.embeddingFormat === 'native-v1' && record.embeddingKey && Array.isArray(record.embedding) && record.embedding.length)
            .map(record => [record.embeddingKey, record.embedding])) reusable.set(key, embedding);
        let reused = 0;
        const progress = { done: 0, total: 0 };
        if (indexRun?.state === state) indexRun.progress = progress;
        const current = message => { if (signal.aborted || ensureState() !== state || space !== getEmbeddingSpaceKey(state)) throw new Error(message); };
        const report = async count => {
            progress.done += count;
            renderWorkbenchScope(workbenchRenderScopes.VECTOR, `索引处理中：${progress.done} / ${progress.total} 段，复用 ${reused} 段。`);
            await yieldToUi();
        };
        // Every record names its text first; the embeddings are filled in together below.
        const embeddingForRecord = text => ({ embedText: String(text || '') });

        for (const { message, messageId, cleanedText, summaryText } of getVectorSourceMessages(state)) {
            const fullText = String(cleanedText || '').trim();
            const summaryContent = String(summaryText || '').trim();
            if (!fullText && !summaryContent) {
                continue;
            }
            const role = message.is_user ? 'user' : message.is_system ? 'hidden' : 'assistant';
            const variantKey = getMessageVariantKey(message);
            if (summaryContent) {
                // The whole summary is what gets injected; only the embedding input is bounded.
                const embedText = getClippedVectorText(summaryContent, Math.max(120, Number(state.vectorMemory.summaryMaxChars || defaultVectorMemory.summaryMaxChars)));
                records.push({
                    id: `vec-${getHash(`${messageId}|${variantKey}|summary|${summaryContent}`)}`,
                    kind: 'summary',
                    messageId,
                    chunkIndex: 0,
                    role,
                    isHidden: !!message.is_system,
                    title: `${message.is_user ? '用户摘要' : message.is_system ? '隐藏摘要' : '助手摘要'} #${messageId}`,
                    text: summaryContent,
                    summary: summaryContent,
                    preview: toPlainPreview(summaryContent, 180),
                    ...await embeddingForRecord(embedText),
                    createdAt: new Date().toISOString(),
                });
            }
            if (fullText) records.push({
                id: `vec-${getHash(`${messageId}|${variantKey}|message|${fullText}`)}`,
                kind: 'message',
                messageId,
                chunkIndex: 0,
                role,
                isHidden: !!message.is_system,
                title: `${message.is_user ? '用户' : message.is_system ? '隐藏楼层' : '助手'} #${messageId}`,
                text: fullText,
                summary: '',
                preview: toPlainPreview(fullText, 180),
                ...await embeddingForRecord(fullText),
                createdAt: new Date().toISOString(),
            });
        }
    
        for (const source of getVectorSavedSummarySources(state)) {
            records.push({
                id: source.id,
                kind: 'summary',
                messageId: source.messageId,
                memoryHash: source.hash,
                chunkIndex: 0,
                role: 'memory',
                isHidden: false,
                isSavedSummary: true,
                summaryType: source.type,
                sourceStart: source.sourceStart,
                sourceEnd: source.sourceEnd,
                sourceMessageIds: source.sourceMessageIds,
                title: source.title,
                text: source.text,
                summary: source.text,
                preview: source.preview,
                ...await embeddingForRecord(source.embedText),
                createdAt: source.createdAt || new Date().toISOString(),
            });
        }
    
        current('索引已暂停或聊天配置已切换，已完成片段会在继续时复用。');
        const keys = new Map();
        for (const record of records) {
            if (!keys.has(record.embedText)) keys.set(record.embedText, await getEmbeddingCacheKey(space, record.embedText));
            current('聊天或向量配置已变化，本次索引未替换原数据。');
        }
        const found = new Map(), missing = [];
        for (const [text, key] of keys) {
            let embedding = reusable.get(key);
            if (embedding) { reused++; found.set(key, embedding); continue; }
            embedding = vectorEmbeddingRuntimeCache.get(key);
            if (!Array.isArray(embedding) && state.vectorMemory.embeddingProvider === 'custom-openai') { try { embedding = await embeddingCache.get(key); } catch {} }
            if (Array.isArray(embedding)) found.set(key, embedding);
            else if (state.vectorMemory.embeddingProvider === 'custom-openai') missing.push({ key, text });
            else found.set(key, await getEmbeddingForText(text, state, { key, signal, space }));
        }
        progress.total = keys.size;
        progress.done = keys.size - missing.length;
        await embedMissing(missing, state, { signal, onBatch: report,
            check: () => current('聊天或向量配置已变化，本次索引未替换原数据。') });
        for (const item of missing) found.set(item.key, item.embedding);
        let dimensions = 0;
        for (const record of records) {
            const key = keys.get(record.embedText), embedding = found.get(key);
            if (dimensions && dimensions !== embedding.length) throw new Error('接口返回的向量维度发生变化，本次未替换原索引。');
            dimensions = embedding.length;
            reusable.set(key, embedding);
            vectorEmbeddingRuntimeCache.set(key, embedding);
            delete record.embedText;
            Object.assign(record, { embedding, embeddingKey: key, embeddingFormat: 'native-v1' });
        }
        pruneVectorRuntimeCache();

        if (signal.aborted || ensureState() !== state || configuration !== indexConfigurationKey(state)) {
            throw new Error('聊天或向量配置已变化，本次索引未覆盖原索引。');
        }
        if (signature !== getVectorSourceSignature(state)) throw new VectorSourceChanged('正文或索引参数已变化');
        state.vectorMemory.records = records;
        if (indexRun?.state === state) indexRun.finished = true;
        state.vectorMemory.embeddingCache = {};
        state.vectorMemory.lastIndexAt = new Date().toISOString();
        state.vectorMemory.lastIndexedSignature = signature;
        state.vectorMemory.dirty = false;
        state.vectorMemory.dirtyReason = '';
        if (String(state.vectorMemory.lastRecallSkippedReason || '').startsWith('索引待刷新：')
            || state.vectorMemory.lastRecallSkippedReason === sourceUpdatingMessage) state.vectorMemory.lastRecallSkippedReason = '';
        saveState();
        scheduleSidecarSave(state);
        syncInjection();
        renderWorkbenchScope(workbenchRenderScopes.VECTOR, silent ? '' : `向量索引完成：${records.length} 个片段，复用 ${reused} 个。`);
        if (!silent) {
            toastr.success(`已建立 ${records.length} 个向量片段。`);
        }
        return records;
    }
    
    async function retrieveVectorMemoryHits(explicitQuery = '', state = ensureState(), options = {}) {
        if (waitsForSidecar(state)) await whenRecordsReady(state);
        removeRpVectorCache(state.vectorMemory);
        cancelVectorRecall();
        const requestRevision = recallRevision, configKey = recallConfigKey(state);
        const controller = new AbortController();
        recallController = controller;
        const abort = () => controller.abort();
        if (options.signal?.aborted) abort();
        options.signal?.addEventListener('abort', abort, { once: true });
        const ownsRequest = () => requestRevision === recallRevision && ensureState() === state && configKey === recallConfigKey(state);
        const isCurrent = () => ownsRequest() && !controller.signal.aborted;
        options.onStart?.(ownsRequest);
        try {
        if (!isCurrent()) return [];
        if (!state.vectorMemory?.enabled) {
            return clearVectorRecall('', state);
        }
        if (state.vectorMemory.lastIndexedSignature !== getVectorSourceSignature(state)
            && state.vectorMemory.autoIndex !== false && !pausedIndexStates.has(state)) {
            clearTimer(vectorIndexTimer);
            try {
                await buildVectorMemoryIndex({ silent: true });
                if (!isCurrent()) return [];
            } catch (error) {
                if (!isCurrent()) return [];
                return clearVectorRecall(`召回前刷新索引失败：${error?.message || error}`, state);
            }
        }
        const signature = getVectorSourceSignature(state);
        if (state.vectorMemory.lastIndexedSignature !== signature) {
            if (state.vectorMemory.lastRecallSkippedReason === sourceUpdatingMessage) return [];
            return clearVectorRecall('正文或向量配置已变化，请先建立/刷新索引，避免混用旧向量。', state);
        }
        // The index matches what is there: a mark left over from before says nothing any more.
        if (state.vectorMemory.dirty) {
            state.vectorMemory.dirty = false;
            state.vectorMemory.dirtyReason = '';
        }
        const configuration = indexConfigurationKey(state);
        const minAiMessages = Math.max(0, Number(state.vectorMemory.startAfterAiMessages || 0));
        if (minAiMessages > 0 && getAssistantMessageCount() < minAiMessages) {
            return clearVectorRecall(`当前 AI 楼数少于 ${minAiMessages}，已跳过召回。`, state);
        }
        if (!explicitQuery && shouldSkipVectorRecallForRecentWindow(state)) {
            const contextWindowMessages = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
            return clearVectorRecall(`已索引内容都还在可见最近 ${contextWindowMessages} 楼内，已跳过向量召回。`, state);
        }
        const recallRecords = getVectorRecallSourceRecords(state);
        if (!recallRecords.length) {
            const contextWindowMessages = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
            return clearVectorRecall(`可召回内容都还在可见最近 ${contextWindowMessages} 楼内，已跳过向量召回。`, state);
        }
        // 剧情事实 hints & on-demand recall gate run locally before any query-rewrite / embedding / rerank API request.
        let factsKeywords = [], factsFloors = [], factsCausalFloors = [], factsCausalLinks = [], factsNamed = [];
        let recentUserLines = [];
        try {
            const recent = getVectorQueryText(state, explicitQuery).split(/\n\n关键词提示：/)[0];
            const visibleCount = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
            const { lines, before } = latestUserLines(getRecentRecallMessages(state, visibleCount + 3));
            recentUserLines = lines;
            const hints = getFactsHints
                ? getFactsHints(state, recent, { line: String(explicitQuery || '').trim() || lines.join('\n'), visible: (explicitQuery ? [...lines, ...before] : before).join('\n') }) || {}
                : { keywords: getFactsKeywords(state, recent) };
            factsKeywords = unique(hints.keywords || []);
            factsFloors = [...new Set((hints.floors || []).filter(Number.isInteger))];
            factsCausalFloors = [...new Set((hints.causalFloors || []).filter(Number.isInteger))];
            factsCausalLinks = Array.isArray(hints.causalLinks) ? hints.causalLinks : [];
            factsNamed = Array.isArray(hints.named) ? hints.named : [];
        } catch (error) { console.warn('[BakemonoMemory] facts keywords failed', error); }

        const configuredTriggers = parseList(state.vectorMemory.keywordTriggers);
        const gate = shouldSkipRoutineRecall({
            explicitQuery,
            gateEnabled: state.vectorMemory.recallGateEnabled !== false,
            userLines: recentUserLines,
            factsHints: { keywords: factsKeywords, floors: factsFloors, causalFloors: factsCausalFloors, named: factsNamed },
            keywordTriggers: configuredTriggers,
        });
        if (gate.skip) {
            return clearVectorRecall(gate.reason, state);
        }

        let weighted = [];
        // Query preparation writes its diagnostics only into this request's draft.
        const requestState = { ...state, vectorMemory: JSON.parse(configKey) };
        try {
            weighted = await prepareWeightedQueries(explicitQuery, requestState, { signal: controller.signal });
        } catch (error) {
            if (!isCurrent()) return [];
            console.warn('[BakemonoMemory] vector query rewrite failed', error);
            return clearVectorRecall(`查询重写失败，本轮不召回：${error?.message || error}`, state);
        }
        if (!isCurrent()) return [];
        const queries = weighted.map(query => query.text);
        if (!queries.length) {
            return clearVectorRecall('查询重写没有生成有效检索句，本轮不召回。', state);
        }

        let queryEmbeddings = [];
        try {
            queryEmbeddings = await getQueryEmbeddings(queries, state, { signal: controller.signal });
        } catch (error) {
            if (!isCurrent()) return [];
            return clearVectorRecall(`嵌入请求失败，本轮未使用旧召回：${error?.message || error}`, state);
        }
        if (!isCurrent()) return [];
        if (signature !== getVectorSourceSignature(state)) {
            if (configuration === indexConfigurationKey(state)) return deferSourceUpdate(state);
            return clearVectorRecall('召回期间正文或配置发生变化，请刷新索引后重试。', state);
        }
        if (recallRecords.some(record => !Array.isArray(record.embedding) || queryEmbeddings.some(vector => vector.length !== record.embedding.length))) {
            return clearVectorRecall('向量维度不一致，请刷新索引；本次未混用不同维度。', state);
        }
        const inferredKeywords = requestState.vectorMemory.lastInferredKeywords || [];
        const keywords = unique([...configuredTriggers, ...inferredKeywords, ...factsKeywords]);
        let sceneEntities = [];
        try { sceneEntities = unique((getSceneEntities?.(state) || []).filter(name => String(name || '').trim().length >= 2)); } catch { sceneEntities = []; }
        const embeddingThreshold = Math.max(0, Number(state.vectorMemory.embeddingThreshold ?? state.vectorMemory.minScore ?? defaultVectorMemory.embeddingThreshold));
        const limits = recallLimits({ ...defaultVectorMemory, ...state.vectorMemory });
        const rerankCandidateCount = Math.max(1, Number(state.vectorMemory.rerankCandidateCount || state.vectorMemory.topK || defaultVectorMemory.rerankCandidateCount),
            (limits.maxSummary + limits.maxFull) * 3);
        const scored = recallRecords.map(record => {
            const similarities = queryEmbeddings.map((embedding, index) => cosineSimilarity(embedding, record.embedding || []) * weighted[index].weight);
            const similarity = similarities.length ? Math.max(...similarities) : 0;
            const recordFloors = [record.messageId, ...(record.sourceMessageIds || [])].map(Number).filter(Number.isInteger);
            // A floor 剧情事实 points at (where a promise the line reaches for was told) counts as one keyword match.
            const factsHint = !!factsFloors.length && recordFloors.some(floor => factsFloors.includes(floor));
            const causalHit = !!factsCausalFloors.length && recordFloors.some(floor => factsCausalFloors.includes(floor));
            const docText = `${record.title}\n${record.summary || ''}\n${record.text}`;
            const keywordHits = countKeywordHits(docText, keywords);
            const sceneEntityHits = sceneEntities.length ? countKeywordHits(docText, sceneEntities) : 0;
            return {
                ...record,
                embeddingScore: similarity,
                score: similarity,
                similarity,
                keywordHits,
                ...(factsHint ? { factsHint } : {}),
                ...(causalHit ? { causalHit } : {}),
                ...(sceneEntityHits ? { sceneEntityHits } : {}),
            };
        });

        markNamedRecords(scored, factsNamed);
        const preparedLexicalIndex = getLexicalIndex(state);
        const prepared = await preparedLexicalIndex.prepare(scored, {
            yieldToUi, isCurrent: () => isCurrent() && lexicalState === state,
        });
        if (!prepared || !isCurrent()) return [];
        if (signature !== getVectorSourceSignature(state)) {
            if (configuration === indexConfigurationKey(state)) return deferSourceUpdate(state);
            return clearVectorRecall('词索引准备期间正文或配置发生变化，请刷新后重试。', state);
        }
        let embeddingCandidates = selectHybridCandidates(scored, queries, keywords, {
            lexicalIndex: preparedLexicalIndex,
            embeddingThreshold,
            candidateCount: rerankCandidateCount,
            keywordBoost: state.vectorMemory.keywordBoost ?? defaultVectorMemory.keywordBoost,
        });
        if (!embeddingCandidates.length) {
            const contextWindowMessages = Math.max(0, Number(state.vectorMemory.contextWindowMessages ?? defaultVectorMemory.contextWindowMessages));
            const recentVisibleIds = getRecentVisibleConversationMessageIds(contextWindowMessages);
            const fallbackCandidates = scored.filter(item => item.isHidden || !recentVisibleIds.has(Number(item.messageId)));
            if (fallbackCandidates.length) {
                embeddingCandidates = selectHybridCandidates(fallbackCandidates, queries, keywords, {
                    lexicalIndex: getLexicalIndex(state),
                    embeddingThreshold: 0,
                    candidateCount: rerankCandidateCount,
                    keywordBoost: state.vectorMemory.keywordBoost ?? defaultVectorMemory.keywordBoost,
                });
            }
        }
        state.vectorMemory.lastEmbeddingCandidates = embeddingCandidates
            .slice(0, rerankCandidateCount)
            .map(item => serializeVectorRecallItem(item, { previewLimit: 240, textLimit: 480 }));
        const bodies = new Map(getVectorSourceMessages(state).map(item => [Number(item.messageId), item.cleanedText]));
        let groups = groupRecallCandidates(embeddingCandidates, recallRecords, bodies, rerankCandidateCount, state.vectorMemory, queries);

        // Stage B (optional): Cross-encoder /v1/rerank API over top grouped candidates; falls back to Stage A on failure/timeout.
        if (state.vectorMemory.rerankMode === 'api' && groups.length > 0) {
            const topN = Math.min(16, groups.length);
            const rerankQuery = String(explicitQuery || '').trim() || recentUserLines.join('\n').trim() || queries[0] || '';
            const docs = groups.slice(0, topN).map(group => getClippedVectorText(group.summaryText || group.bodyText || group.matchedText || group.text || '', 1200));
            try {
                const apiScores = await fetchCustomRerank(rerankQuery, docs, state, { signal: controller.signal });
                if (!isCurrent()) return [];
                if (signature !== getVectorSourceSignature(state)) {
                    if (configuration === indexConfigurationKey(state)) return deferSourceUpdate(state);
                    return clearVectorRecall('精排期间正文或配置发生变化，请刷新索引后重试。', state);
                }
                if (apiScores.size > 0) {
                    const blend = 0.72;
                    groups = groups.map((group, index) => {
                        if (!apiScores.has(index)) return group;
                        const apiScore = apiScores.get(index);
                        const localScore = Number(group.rerankScore ?? group.score ?? 0);
                        const combined = Math.max(0, Math.min(1, apiScore * blend + localScore * (1 - blend)));
                        return { ...group, localRerankScore: Number(localScore.toFixed(4)), apiRerankScore: Number(apiScore.toFixed(4)), rerankScore: combined, score: combined, hybridScore: combined };
                    }).sort((a, b) => Number(!!b.guaranteed) - Number(!!a.guaranteed)
                        || Number(b.rerankScore || 0) - Number(a.rerankScore || 0)
                        || Number(b.embeddingScore ?? b.similarity ?? 0) - Number(a.embeddingScore ?? a.similarity ?? 0)
                        || Number(b.messageId || 0) - Number(a.messageId || 0));
                }
            } catch (error) {
                if (!isCurrent()) return [];
                console.warn('[BakemonoMemory] /v1/rerank failed, falling back to local hybrid rerank', error);
            }
        }

        // Build causal floor lookup pool from recallable records so 2-hop causal expansion can pull origin floors (#12 ← #58).
        const causalPool = new Map();
        if (factsCausalLinks.length) {
            for (const record of scored) {
                if (record.isSavedSummary || record.memoryHash) continue;
                const floorNo = Number(record.messageId);
                if (!Number.isInteger(floorNo)) continue;
                const existing = causalPool.get(floorNo) || {
                    id: record.id,
                    messageId: floorNo,
                    role: record.role,
                    isHidden: !!record.isHidden,
                    sourceGroup: `floor:${floorNo}`,
                    summaryText: '',
                    summaryTitle: `${record.role === 'user' ? '用户摘要' : record.isHidden ? '隐藏摘要' : '助手摘要'} #${floorNo}`,
                    bodyText: String(bodies.get(floorNo) || '').trim(),
                    bodyTitle: `${record.role === 'user' ? '用户' : record.isHidden ? '隐藏楼层' : '助手'} #${floorNo}`,
                    rerankScore: Number(record.score || 0),
                    score: Number(record.score || 0),
                    embeddingScore: Number(record.embeddingScore || 0),
                    similarity: Number(record.similarity || 0),
                    matchedText: record.text || '',
                };
                if (record.kind === 'summary' && record.text) {
                    existing.summaryText = String(record.text).trim();
                    existing.id = record.id;
                }
                existing.rerankScore = Math.max(existing.rerankScore, Number(record.score || 0));
                existing.score = existing.rerankScore;
                existing.embeddingScore = Math.max(existing.embeddingScore, Number(record.embeddingScore || 0));
                existing.similarity = existing.embeddingScore;
                causalPool.set(floorNo, existing);
            }
        }

        state.vectorMemory.lastQuery = queries.join('\n');
        state.vectorMemory.lastQueries = queries;
        state.vectorMemory.lastRewriteIntent = requestState.vectorMemory.lastRewriteIntent || '';
        state.vectorMemory.lastInferredKeywords = inferredKeywords;
        state.vectorMemory.lastFactsKeywords = factsKeywords;
        state.vectorMemory.lastFactsFloors = factsFloors;
        const plan = { groups, signature, causalLinks: factsCausalLinks, causalPool, lastHits: null };
        recallPlans.set(state, plan);
        applyRecallPlan(state, plan);
        state.vectorMemory.lastRecallSkippedReason = state.vectorMemory.lastHits.length ? '' : '没有找到够像的内容。';
        return state.vectorMemory.lastHits;
        } finally {
            if (isCurrent()) {
                state.vectorMemory.lastRecallAt = new Date().toISOString();
                state.vectorMemory.lastRecallQuery = String(explicitQuery || '').trim();
            }
            options.signal?.removeEventListener('abort', abort);
            if (recallController === controller) recallController = null;
        }
    }

    function isRecallMemoryCurrent(hit, state) {
        if (isRpVectorRecord(hit)) return false;
        const memoryHash = hit.memoryHash || (hit.isSavedSummary ? summaryItems(state).find(item => String(hit.id || '').endsWith(`-${item.hash}`))?.hash : '');
        if (memoryHash && !isMemoryCurrent(state, { hash: memoryHash })) return false;
        return !(hit.isSavedSummary && !memoryHash && state.chronicle);
    }

    function applyRecallPlan(state, plan) {
        const result = selectRecallPlan(plan.groups, { ...defaultVectorMemory, ...state.vectorMemory }, {
            isCurrent: hit => isRecallMemoryCurrent(hit, state),
            events: getVectorSavedSummarySources(state).filter(source => source.type === blockTypes.STAGE),
            causalLinks: plan.causalLinks || [],
            causalPool: plan.causalPool || null,
        });
        state.vectorMemory.lastRerankCandidates = result.decisions.map(item => serializeVectorRecallItem(item, {
            recallTier: item.recallTier, previewLimit: 260, textLimit: 520,
        }));
        state.vectorMemory.lastHits = result.hits.map(hit => ({
            ...serializeVectorRecallItem(hit),
            memoryHash: hit.memoryHash || '',
            sourceMessageIds: hit.sourceMessageIds,
            sourceGroup: hit.sourceGroup,
            text: hit.text, preview: hit.preview,
            matchedText: getClippedVectorText(hit.matchedText || '', 480),
        }));
        state.vectorMemory.estimatedChars = result.text.length;
        state.vectorMemory.trimmedHitCount = result.decisions.filter(item => item.recallTier === 'dropped').length;
        plan.outputKey = recallOutputKey(state.vectorMemory.lastHits);
        return result.text;
    }

    // Whether recall can stand in this round for the chapters it replaces. Finding nothing similar, gating a pure filler
    // line, or everything still being in view is recall working; anything else that stopped it is not.
    function isRecallReady(state = ensureState()) {
        const vector = state.vectorMemory;
        if (!vector?.enabled || !vector.records?.length || vector.dirty) return false;
        const reason = String(vector.lastRecallSkippedReason || '');
        return !reason || /没有找到够像|还在可见最近|无需翻找旧记忆|不含可检索词句/.test(reason);
    }

    function renderVectorMemorySection(state = ensureState()) {
        removeRpVectorCache(state.vectorMemory);
        if (!state.vectorMemory?.enabled) return '';
        const hits = state.vectorMemory.lastHits || [];
        let plan = recallPlans.get(state);
        // Explicit clearing, chat cleanup or imported state must not resurrect a cached plan.
        if (plan && plan.outputKey !== recallOutputKey(hits)) { recallPlans.delete(state); plan = null; }
        if (!hits.length && !plan) return '';
        if (!state.vectorMemory.records?.length) { clearVectorRecall('', state); return ''; }
        const signature = getVectorSourceSignature(state);
        if ((plan?.signature || state.vectorMemory.lastIndexedSignature) !== signature) {
            clearVectorRecall('召回来源已变化，请刷新后重新召回。', state);
            return '';
        }
        if (!plan) {
            // Rebuild the saved selection against verified current sources, not
            // a previously truncated preview. No new candidates are retrieved.
            const byId = new Map(state.vectorMemory.records.map(record => [record.id, record]));
            // A chapter brought by a floor comes again from that floor; it did not match on its own.
            const candidates = hits.filter(hit => hit.recallTier !== 'event' && byId.has(hit.id)).map(hit => ({ ...byId.get(hit.id), ...hit,
                kind: byId.get(hit.id).kind, text: byId.get(hit.id).text, summary: byId.get(hit.id).summary,
            }));
            const bodies = new Map(getVectorSourceMessages(state).map(item => [Number(item.messageId), item.cleanedText]));
            plan = { signature, groups: groupRecallCandidates(candidates, state.vectorMemory.records, bodies, hits.length, state.vectorMemory, state.vectorMemory.lastQueries || []) };
            recallPlans.set(state, plan);
        }
        return applyRecallPlan(state, plan);
    }

    return {
        whenRecordsReady,
        scheduleSidecarSave,
        cancelVectorRecall,
        pruneVectorRuntimeCache,
        splitTextIntoChunks,
        getVectorSummaryTags,
        extractVectorSummaryText,
        getVectorBodyText,
        getVectorSourceMessages,
        getVectorCleanedMessageText,
        getRecentConversationQuery,
        getVectorQueryText,
        getVectorRewriteIntentText,
        callVectorQueryRewriteModel,
        prepareVectorQueries,
        getAssistantMessageCount,
        getVisibleConversationMessageCount,
        getRecentVisibleConversationMessageIds,
        getVectorRecallSourceRecords,
        shouldSkipVectorRecallForRecentWindow,
        makeVectorRecordSummary,
        computeVectorRerankScore,
        clearVectorRecall,
        serializeVectorRecallItem,
        getVectorSourceSignature,
        getInjectedSummaryHashesForVector,
        getVectorSavedSummarySources,
        markVectorIndexDirty,
        scheduleVectorAutoIndex,
        getEmbeddingForText,
        fetchCustomEmbedding,
        fetchCustomRerank,
        buildVectorMemoryIndex,
        pauseVectorIndex,
        isVectorIndexing: () => !!indexRun && !indexRun.finished && indexRun.state === ensureState(),
        getVectorIndexProgress: () => (indexRun && !indexRun.finished && indexRun.state === ensureState() ? indexRun.progress : null) || null,
        retrieveVectorMemoryHits,
        renderVectorMemorySection,
        isRecallReady,
    };
}

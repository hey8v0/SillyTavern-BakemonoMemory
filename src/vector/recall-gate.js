/**
 * On-demand active recall gate (按需主动回忆门控). Pure.
 * Skips vector recall (and avoids query-rewrite / embedding / rerank API calls) on ultra-short routine
 * acknowledgements or filler turns that carry no question, no memory/callback cue, no named/triggered
 * semantic card, and no configured keyword trigger.
 */

const meaningfulText = value => String(value || '').replace(/[\s\p{P}\p{S}]/gu, '');

const recallIntentCue = /[?？]|吗|呢|吧\?|谁|哪(?:里|儿|个|些|边)|什么|怎么|为何|为什么|几时|何时|多少|还记得|记不记得|记得|想起|提起|说起|当初|当年|那天|那晚|那夜|那次|以前|上次|上回|从前|过去|曾经|约定|答应|承诺|发誓|秘密|真相|来历|下落|线索|原因|起因|后果/;

const routineFillerPattern = /^(?:嗯+|哦+|噢+|啊+|好(?:的|呀|吧|嘞|啊)?|行(?:吧|啊)?|可以|没问题|知道了|明白|收到|原来如此|这样啊|是吗|哈哈+|嘿嘿+|呵呵+|晚安|早安|早上好|下午好|晚上好|再见|拜拜|谢谢|多谢|辛苦了|继续|往下写|接着写|点点头|点了点头|摇摇头|摇了摇头|笑了笑|叹了口气|沉默不语|没有说话|看着你|看着他|看着她|抱住你|握住你的手)$/;

export function shouldSkipRoutineRecall({
    explicitQuery = '',
    gateEnabled = true,
    userLines = [],
    factsHints = null,
    keywordTriggers = [],
} = {}) {
    if (!gateEnabled) return { skip: false, reason: '' };
    if (String(explicitQuery || '').trim()) return { skip: false, reason: '' };

    const lines = (Array.isArray(userLines) ? userLines : []).map(line => String(line || '').trim()).filter(Boolean);
    if (!lines.length) return { skip: false, reason: '' };

    const joined = lines.join('\n');
    if (recallIntentCue.test(joined)) return { skip: false, reason: '' };

    if (factsHints) {
        if ((factsHints.keywords?.length || 0) > 0 || (factsHints.floors?.length || 0) > 0 || (factsHints.named?.length || 0) > 0 || (factsHints.causalFloors?.length || 0) > 0) {
            return { skip: false, reason: '' };
        }
    }

    const triggers = (Array.isArray(keywordTriggers) ? keywordTriggers : []).map(w => String(w || '').trim().toLowerCase()).filter(Boolean);
    if (triggers.length) {
        const lower = joined.toLowerCase();
        if (triggers.some(word => lower.includes(word))) return { skip: false, reason: '' };
    }

    const compact = meaningfulText(joined);
    if (!compact) {
        return { skip: true, reason: '本轮发言不含可检索词句，已跳过旧记忆召回。' };
    }
    if (routineFillerPattern.test(compact) || compact.length <= 4) {
        return { skip: true, reason: '本轮为简短寒暄或动作承接，无需翻找旧记忆。' };
    }
    return { skip: false, reason: '' };
}

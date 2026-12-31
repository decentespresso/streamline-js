// Pure helpers for the Derek chat: SSE framing and query building.

// Split a growing SSE buffer into complete events. Returns the parsed events
// and the unconsumed tail to prepend to the next chunk.
export function parseSse(buffer) {
    const events = [];
    const blocks = buffer.replace(/\r\n/g, '\n').split('\n\n');
    const rest = blocks.pop();
    for (const block of blocks) {
        let event = 'message';
        const data = [];
        for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        try { events.push({ event, data: JSON.parse(data.join('\n')) }); } catch { /* skip malformed frame */ }
    }
    return { events, rest };
}

const SHOT_PREFIX = 'Here is the summary of my latest espresso shot. Please review it and suggest what to adjust.\n\n';

export function buildShotQuery(summaryMd) {
    return SHOT_PREFIX + summaryMd;
}

// Derek's endpoint is stateless, so follow-ups re-send the shot as context.
export function buildFollowUpQuery(summaryMd, question) {
    return `Context: my espresso shot summary.\n\n${summaryMd}\n\nQuestion: ${question}`;
}

// "a **b** c" -> [{text:'a '},{text:'b',bold:true},{text:' c'}]. Text only —
// callers set textContent, so nothing here is ever treated as HTML.
export function splitBold(line) {
    return line.split(/\*\*(.+?)\*\*/g).map((text, i) => ({ text, bold: i % 2 === 1 })).filter((p) => p.text);
}

// Flatten the chat into markdown for the clipboard. Entries are
// { label, text }; empty ones (a status placeholder that never got an answer)
// are dropped so a copy mid-request is still clean.
export function buildTranscript(entries) {
    return entries
        .filter((e) => e && e.text && e.text.trim())
        .map((e) => `**${e.label}**\n\n${e.text.trim()}`)
        .join('\n\n---\n\n');
}

export const DEREK_STALL_MS = 45000;

export function createStallWatchdog(onStall, stallMs = DEREK_STALL_MS) {
    let timer;
    const stop = () => clearTimeout(timer);
    const touch = () => {
        stop();
        timer = setTimeout(onStall, stallMs);
    };
    touch();
    return { touch, stop };
}

export const CONVERSATION_PAGE = 'src/derek-conversation.html';

export function conversationPageBase({ host, port, skinId }) {
    if (host) return `http://${port ? `${host}:${port}` : host}/${CONVERSATION_PAGE}`;
    return `http://localhost:8080/api/v1/webui/skin-assets/${encodeURIComponent(skinId)}/${CONVERSATION_PAGE}`;
}

export function buildConversationUrl(base, conversation) {
    return base + '#' + encodeURIComponent(JSON.stringify(conversation));
}

export function readConversation(hash) {
    try {
        const conversation = JSON.parse(decodeURIComponent(String(hash).replace(/^#/, '')));
        return conversation && typeof conversation === 'object' ? conversation : null;
    } catch {
        return null;
    }
}

const twoDecimals = (value) => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;

export function thinPoints(points, max = 200) {
    const every = Math.max(1, Math.ceil(points.length / max));
    const kept = points.filter((_, i) => i % every === 0 || i === points.length - 1);
    return kept.map((p) => [twoDecimals(p.t), twoDecimals(p.pressure), twoDecimals(p.flow)]);
}

export function readListItem(line) {
    const [, number, text] = line.match(/^(?:[-*]|(\d{1,2})[.)])\s+(.*)/) || [];
    return text === undefined ? null : { tag: number ? 'ol' : 'ul', number: Number(number) || null, text };
}

export function renderMarkdown(el, text) {
    el.textContent = '';
    let list = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        const item = readListItem(line);
        if (!line) { list = null; continue; }
        let target;
        if (item) {
            if (list?.localName !== item.tag) list = el.appendChild(document.createElement(item.tag));
            target = list.appendChild(document.createElement('li'));
            if (item.number) target.value = item.number;
        } else {
            list = null;
            target = el.appendChild(document.createElement('p'));
        }
        for (const part of splitBold((item ? item.text : line).replace(/^#+\s*/, ''))) {
            const node = document.createElement(part.bold ? 'strong' : 'span');
            node.textContent = part.text;
            target.appendChild(node);
        }
    }
}

export const CONVERSATION_NAMESPACE = 'derek-conversations';
export const CONVERSATIONS_KEPT = 10;
const CONVERSATION_ID = /^[0-9a-z]{9}-[0-9a-f]{8}$/;

export function newConversationId(now = Date.now()) {
    const random = globalThis.crypto.getRandomValues(new Uint8Array(4));
    return now.toString(36).padStart(9, '0') + '-' + Array.from(random, b => b.toString(16).padStart(2, '0')).join('');
}

export const isConversationId = (id) => typeof id === 'string' && CONVERSATION_ID.test(id);

export function conversationsToDrop(keys, kept = CONVERSATIONS_KEPT) {
    const ids = keys.filter(isConversationId).sort();
    return ids.slice(0, Math.max(0, ids.length - kept));
}

export const shortConversationUrl = (base, id) => `${base}?id=${id}`;

export function conversationStoreUrl(host, id) {
    return `http://${host}:8080/api/v1/store/${CONVERSATION_NAMESPACE}/${id}`;
}

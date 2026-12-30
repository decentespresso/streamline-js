import { streamDerekAnswer, API_BASE_URL, setKVValue, getKVKeys, deleteKVValue, decodeKVKey } from './api.js';
import { getTranslation, getCurrentLanguage } from './i18n.js';
import { languageTag } from './i18n-parser.js';
import { loadStyle } from './vendor-loader.js';
import { buildShotQuery, buildFollowUpQuery, buildTranscript, createStallWatchdog, DEREK_STALL_MS, renderMarkdown, conversationPageBase, buildConversationUrl,
    CONVERSATION_NAMESPACE, newConversationId, conversationsToDrop, shortConversationUrl } from './derek-stream.js';
import { SKIN_ID } from '../version.js';
import { buildShotReview, coachRequest, createCoachSession, isCoachAnswer, stepNotesFormat, parseStepNotes, COACH_STALL_MS } from './shot-coach.js';
import { generateShotSummary } from './shotSummary.js';
import { mountShotCoach, sourceLinks } from './shot-coach-view.js';
import { logger } from './logger.js';

let overlayEl = null;
let abortCtl = null;
let coachView = null;

async function forgetOldConversations() {
    const keys = (await getKVKeys(CONVERSATION_NAMESPACE)).map(decodeKVKey);
    for (const id of conversationsToDrop(keys)) await deleteKVValue(CONVERSATION_NAMESPACE, id);
}

function closeDerekModal() {
    abortCtl?.abort();
    abortCtl = null;
    coachView?.dispose();
    coachView = null;
    overlayEl?.remove();
    overlayEl = null;
}

export function openDerekModal(shot, { onCopyText } = {}) {
    closeDerekModal();
    loadStyle('src/css/derek-modal.css').catch(() => {});
    loadStyle('src/css/shot-coach.css').catch(() => {});

    overlayEl = document.createElement('div');
    overlayEl.className = 'derek-modal-overlay';
    overlayEl.innerHTML = `
        <div class="derek-modal-container">
            <div class="derek-modal-header">
                <span class="derek-modal-title"><img class="derek-avatar" src="src/ui/derek.webp" alt=""><span></span></span>
                <div class="derek-modal-actions">
                    <button type="button" class="derek-modal-copy"></button>
                    <a class="derek-modal-external" href="https://derek.decentespresso.com/" rel="noopener"></a>
                    <button type="button" class="derek-modal-close"></button>
                </div>
            </div>
            <div class="derek-modal-log"></div>
            <form class="derek-modal-form">
                <input type="text" class="derek-modal-input" autocomplete="off">
                <button type="submit" class="derek-modal-send"></button>
            </form>
        </div>`;
    const modal = overlayEl;
    const q = (s) => modal.querySelector(s);
    q('.derek-modal-title span').textContent = 'Derek';
    q('.derek-modal-close').textContent = getTranslation('Close');
    q('.derek-modal-external').textContent = getTranslation('Open in browser');
    q('.derek-modal-external').addEventListener('click', (e) => {
        e.preventDefault();
        openInBrowser();
    });
    q('.derek-modal-copy').textContent = getTranslation('Copy conversation');
    q('.derek-modal-copy').addEventListener('click', () => copyConversation());
    q('.derek-modal-send').textContent = getTranslation('Send');
    q('.derek-modal-input').placeholder = getTranslation('Ask a follow-up question');
    q('.derek-modal-close').addEventListener('click', closeDerekModal);
    (document.getElementById('scaled-content') || document.body).appendChild(overlayEl);

    const log = q('.derek-modal-log');
    const input = q('.derek-modal-input');
    const send = q('.derek-modal-send');
    const review = buildShotReview(shot);
    const session = createCoachSession();
    let conversationId = 'new';
    let coaching = Boolean(review);

    const transcript = [];
    const copyConversation = () => onCopyText?.(buildTranscript(transcript));

    let opening = false;
    async function openInBrowser() {
        if (opening) return;
        opening = true;
        let host = '';
        try {
            const response = await fetch(`${API_BASE_URL}/info`);
            if (response.ok) host = ((await response.json())?.localIp || '').trim();
        } catch (e) {
            logger.warn?.('Derek page: no wifi address', e);
        }
        if (!modal.isConnected) {
            opening = false;
            return;
        }
        const conversation = {
            title: 'Derek',
            ...coachView?.snapshot(),
            messages: transcript.map((e) => ({ ...e, text: e.bubbleText ?? e.text })).filter((e) => e.text.trim())
                .map(({ from, text, citations }) => ({ from, text, sources: sourceLinks(citations) })),
            download: getTranslation('Download'),
            phone: {
                button: getTranslation('Open on your phone'),
                hint: getTranslation("Scan with your phone's camera. It must be on the same wifi as this tablet."),
            },
        };
        const base = conversationPageBase({ host, port: window.location.port, skinId: SKIN_ID });
        let url;
        try {
            const id = newConversationId();
            await setKVValue(CONVERSATION_NAMESPACE, id, conversation);
            url = shortConversationUrl(base, id);
            forgetOldConversations().catch((e) => logger.warn?.('Derek page: old conversations not removed', e));
        } catch (e) {
            logger.warn?.('Derek page: conversation not saved, sending it in the link', e);
            url = buildConversationUrl(base, conversation);
        }
        opening = false;
        if (modal.isConnected) window.location.assign(url);
    }

    function addMsg(cls, text) {
        const el = document.createElement('div');
        el.className = `derek-msg ${cls}`;
        el.textContent = text;
        if (cls.includes('derek-msg-derek')) {
            const row = document.createElement('div');
            row.className = 'derek-row';
            const img = document.createElement('img');
            img.className = 'derek-avatar';
            img.src = 'src/ui/derek.webp';
            img.alt = '';
            row.append(img, el);
            log.appendChild(row);
        } else {
            log.appendChild(el);
        }
        log.scrollTop = log.scrollHeight;
        return el;
    }

    async function requestAnswer({ question, reply, entry, ctl }) {
        const initial = question === undefined;
        const coached = coaching;
        const fillsSteps = initial && Boolean(coachView);
        let lastStage = 'request';
        let answered = false;
        let failed = false;
        const attempt = new AbortController();
        const cancel = () => attempt.abort();
        ctl.signal.addEventListener('abort', cancel);
        const giveUp = (reason) => {
            if (attempt.signal.aborted) return;
            failed = true;
            logger.warn?.(`Derek ${reason} during ${lastStage}`);
            attempt.abort();
        };
        const show = (text) => {
            entry.text = text;
            reply.classList.remove('derek-msg-status');
            renderMarkdown(reply, text);
            if (!initial) log.scrollTop = log.scrollHeight;
        };
        const showBelowSteps = (text) => {
            const { review: notes, rest } = parseStepNotes(text, review.shot.steps);
            if (notes) coachView.present(notes, entry.citations);
            if (rest) {
                log.appendChild(reply.parentElement);
                show(rest);
                if (!notes) log.scrollTop = reply.parentElement.offsetTop - log.offsetTop;
            } else {
                reply.parentElement.remove();
            }
            entry.text = text;
            entry.bubbleText = rest;
        };
        const watchdog = createStallWatchdog(() => giveUp('stream stalled'), coached ? COACH_STALL_MS : DEREK_STALL_MS);
        let streamed = '';
        try {
            let request;
            if (coached) request = coachRequest(review.shot, session, conversationId, question);
            else {
                const summary = generateShotSummary(shot);
                request = { query: initial ? buildShotQuery(summary) + (fillsSteps ? stepNotesFormat(review.shot.steps) : '') : buildFollowUpQuery(summary, question) };
            }
            request.ui_language = languageTag(getCurrentLanguage());
            await streamDerekAnswer(request, ({ event, data }) => {
                if (attempt.signal.aborted) return;
                watchdog.touch();
                if (event === 'error') {
                    giveUp('reported an error');
                    return;
                }
                lastStage = data?.phase || event;
                if (event === 'delta' && data.text && !(coached && initial)) {
                    streamed += data.text;
                    if (!fillsSteps) show(streamed);
                } else if (event === 'result') {
                    if (coached && !isCoachAnswer(data, initial)) {
                        giveUp('returned no review');
                        return;
                    }
                    if (coached && initial) {
                        coachView.present(data.shot_review, data.citations);
                        entry.text = data.answer_text;
                        entry.bubbleText = '';
                        reply.parentElement.remove();
                    } else if (fillsSteps) {
                        streamed = data.answer_text || streamed;
                    } else if (data.answer_text) {
                        show(data.answer_text);
                    }
                    entry.citations = data.citations;
                    if (coached) {
                        conversationId = data.conversation_id || 'new';
                        coaching = conversationId !== 'new';
                    }
                    answered = Boolean(fillsSteps && !coached ? streamed : entry.text);
                }
            }, attempt.signal);
        } catch {
            giveUp('request failed');
        } finally {
            watchdog.stop();
            ctl.signal.removeEventListener('abort', cancel);
        }
        if (fillsSteps && !coached && streamed && !ctl.signal.aborted) showBelowSteps(streamed);
        if (answered) return 'answered';
        return failed ? 'failed' : 'empty';
    }

    function showRetry(reply) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'coach-retry';
        retry.textContent = getTranslation('Retry');
        retry.addEventListener('click', () => openDerekModal(shot, { onCopyText }));
        reply.appendChild(retry);
    }

    async function ask(question) {
        abortCtl?.abort();
        const ctl = abortCtl = new AbortController();
        send.disabled = true;
        const initial = question === undefined;
        if (!initial) {
            addMsg('derek-msg-user', question);
            transcript.push({ from: 'you', label: getTranslation('You'), text: question });
        }
        const thinking = getTranslation('Derek is thinking…');
        const reply = addMsg('derek-msg-derek derek-msg-status', thinking);
        if (initial) {
            log.prepend(reply.parentElement);
            log.scrollTop = 0;
        }
        const entry = { from: 'derek', label: 'Derek', text: '' };
        transcript.push(entry);

        const coached = coaching;
        let outcome = await requestAnswer({ question, reply, entry, ctl });
        if (coached && outcome !== 'answered' && !ctl.signal.aborted) {
            coaching = false;
            entry.text = '';
            reply.classList.add('derek-msg-status');
            reply.textContent = thinking;
            outcome = await requestAnswer({ question, reply, entry, ctl });
        }
        if (ctl.signal.aborted) return;
        abortCtl = null;
        send.disabled = false;
        if (outcome === 'answered' || (outcome === 'empty' && entry.text)) return;
        const message = getTranslation(outcome === 'empty' ? 'No answer received' : 'Could not reach Derek');
        if (entry.text) {
            addMsg('derek-msg-derek derek-msg-status', message);
            return;
        }
        reply.textContent = message;
        if (initial) showRetry(reply);
    }

    q('.derek-modal-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const question = input.value.trim();
        if (!question || send.disabled) return;
        input.value = '';
        ask(question);
    });

    if (review) coachView = mountShotCoach(log, review);
    ask();
}

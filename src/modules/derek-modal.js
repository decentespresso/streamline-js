import { streamDerekAnswer, shareDerekAnswer } from './api.js';
import { getTranslation, getCurrentLanguage } from './i18n.js';
import { loadStyle } from './vendor-loader.js';
import { buildShotQuery, buildFollowUpQuery, splitBold, buildTranscript, buildShareUrl, createStallWatchdog, DEREK_STALL_MS, DEREK_WEB_ORIGIN } from './derek-stream.js';
import { buildShotReview, coachRequest, createCoachSession, isCoachAnswer, COACH_STALL_MS } from './shot-coach.js';
import { generateShotSummary } from './shotSummary.js';
import { mountShotCoach } from './shot-coach-view.js';
import { logger } from './logger.js';

let overlayEl = null;
let abortCtl = null;
let coachView = null;

function renderMarkdown(el, text) {
    el.textContent = '';
    let list = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        const bullet = line.match(/^[-*]\s+(.*)/);
        if (!line) { list = null; continue; }
        let target;
        if (bullet) {
            if (!list) list = el.appendChild(document.createElement('ul'));
            target = list.appendChild(document.createElement('li'));
        } else {
            list = null;
            target = el.appendChild(document.createElement('p'));
        }
        for (const part of splitBold((bullet ? bullet[1] : line).replace(/^#+\s*/, ''))) {
            const node = part.bold ? document.createElement('strong') : document.createElement('span');
            node.textContent = part.text;
            target.appendChild(node);
        }
    }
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
    // Plain same-frame anchor: the host opens the OS browser (no target=_blank,
    // it dies in the webview). app.js's external-link interceptor checks
    // defaultPrevented, so preventing here leaves the navigation to us -- we
    // need it after an await anyway.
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

    // Mirrors the chat as plain text so it can leave the webview: the clipboard
    // is the only route out when sharing is unavailable (no share sheet, no print).
    const transcript = [];
    const copyConversation = () => onCopyText?.(buildTranscript(transcript));

    // "Open in browser" hands the shot over instead of making you paste it:
    // Derek mints a read-only /share/<id> page from the answer it just gave, so
    // the browser lands on this conversation, ready to print or save. Needs
    // Decaid's relay (Derek's server sends no CORS headers); without it -- old
    // Decaid, no network, no answer yet -- fall back to the clipboard and the
    // plain Derek page. One tap makes one share, never an answer on its own.
    let lastAnswerId = '';
    let sharing = false;
    async function openInBrowser() {
        if (sharing) return;
        let url = '';
        if (lastAnswerId) {
            const external = q('.derek-modal-external');
            const label = external.textContent;
            sharing = true;
            external.textContent = getTranslation('Preparing…');
            try {
                url = buildShareUrl(await shareDerekAnswer(lastAnswerId, getCurrentLanguage()));
            } catch (e) {
                logger.warn?.('Derek share failed', e);
            } finally {
                sharing = false;
                if (overlayEl?.isConnected) external.textContent = label;
            }
        }
        if (!modal.isConnected) return;
        if (!url) copyConversation();
        window.location.assign(url || `${DEREK_WEB_ORIGIN}/`);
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
        const watchdog = createStallWatchdog(() => giveUp('stream stalled'), coached ? COACH_STALL_MS : DEREK_STALL_MS);
        let streamed = '';
        try {
            let request;
            if (coached) request = coachRequest(review.shot, session, conversationId, question);
            else {
                const summary = generateShotSummary(shot);
                request = initial ? buildShotQuery(summary) : buildFollowUpQuery(summary, question);
            }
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
                    show(streamed);
                } else if (event === 'result') {
                    if (coached && !isCoachAnswer(data, initial)) {
                        giveUp('returned no review');
                        return;
                    }
                    if (coached && initial) {
                        coachView.present(data.shot_review, data.citations);
                        entry.text = data.answer_text;
                        reply.parentElement.remove();
                    } else if (data.answer_text) {
                        show(data.answer_text);
                    }
                    if (coached) {
                        conversationId = data.conversation_id || 'new';
                        coaching = conversationId !== 'new';
                    }
                    answered = Boolean(entry.text);
                    if (data.answer_id) lastAnswerId = data.answer_id;
                }
            }, attempt.signal);
        } catch {
            giveUp('request failed');
        } finally {
            watchdog.stop();
            ctl.signal.removeEventListener('abort', cancel);
        }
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
            transcript.push({ label: getTranslation('You'), text: question });
        }
        const thinking = getTranslation('Derek is thinking…');
        const reply = addMsg('derek-msg-derek derek-msg-status', thinking);
        if (initial) {
            log.prepend(reply.parentElement);
            log.scrollTop = 0;
        }
        const entry = { label: 'Derek', text: '' };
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSse, readListItem, buildFollowUpQuery, splitBold, buildTranscript, createStallWatchdog, conversationPageBase, buildConversationUrl, readConversation, thinPoints, newConversationId, isConversationId, conversationsToDrop, shortConversationUrl, conversationStoreUrl } from '../src/modules/derek-stream.js';

test('stall watchdog fires only after a full quiet period and never once stopped', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let stalls = 0;
    const watchdog = createStallWatchdog(() => { stalls += 1; }, 100);
    t.mock.timers.tick(99);
    watchdog.touch();
    t.mock.timers.tick(99);
    assert.equal(stalls, 0);
    t.mock.timers.tick(1);
    assert.equal(stalls, 1);

    watchdog.touch();
    watchdog.stop();
    t.mock.timers.tick(1000);
    assert.equal(stalls, 1);
});

test('parseSse yields complete events and keeps the partial tail', () => {
    const { events, rest } = parseSse('event: delta\ndata: {"text":"Hi"}\n\nevent: delta\ndata: {"te');
    assert.deepEqual(events, [{ event: 'delta', data: { text: 'Hi' } }]);
    assert.equal(rest, 'event: delta\ndata: {"te');
});

test('parseSse handles CRLF and skips malformed frames', () => {
    const { events } = parseSse('event: x\r\ndata: nope\r\n\r\nevent: result\r\ndata: {"a":1}\r\n\r\n');
    assert.deepEqual(events, [{ event: 'result', data: { a: 1 } }]);
});

test('follow-up query carries shot context and the question', () => {
    const q = buildFollowUpQuery('SUMMARY', 'why sour?');
    assert.match(q, /SUMMARY/);
    assert.match(q, /Question: why sour\?/);
});

test('splitBold marks bold runs and leaves markup as plain text', () => {
    assert.deepEqual(splitBold('a **b** <i>c</i>'), [
        { text: 'a ', bold: false }, { text: 'b', bold: true }, { text: ' <i>c</i>', bold: false },
    ]);
});

test('buildTranscript joins labelled turns and drops empty ones', () => {
    const md = buildTranscript([
        { label: 'You', text: 'Shot summary sent to Derek' },
        { label: 'Derek', text: 'Grind finer.\n' },
        { label: 'Derek', text: '   ' },
        null,
    ]);
    assert.equal(md, '**You**\n\nShot summary sent to Derek\n\n---\n\n**Derek**\n\nGrind finer.');
    assert.equal(buildTranscript([]), '');
});

test('conversation page link uses the wifi address, else the local skin assets route', () => {
    assert.equal(conversationPageBase({ host: '192.168.3.103', port: '25409', skinId: 'streamline.js' }),
        'http://192.168.3.103:25409/src/derek-conversation.html');
    assert.equal(conversationPageBase({ host: '', port: '25409', skinId: 'streamline.js' }),
        'http://localhost:8080/api/v1/webui/skin-assets/streamline.js/src/derek-conversation.html');
});

test('conversation survives the link fragment, and a broken fragment reads as none', () => {
    const conversation = { title: 'Derek', messages: [{ from: 'you', text: 'Bitter? 100% #1 & <b>' }] };
    const url = buildConversationUrl('http://h/p.html', conversation);
    assert.deepEqual(readConversation(new URL(url).hash), conversation);
    for (const bad of ['', '#', '#%E0%A4%A', '#null', '#42']) assert.equal(readConversation(bad), null, bad);
});

test('thinPoints keeps the last point, rounds, and caps the count', () => {
    const points = Array.from({ length: 1001 }, (_, i) => ({ t: i / 10, pressure: i / 3, flow: null }));
    const thin = thinPoints(points, 200);
    assert.ok(thin.length <= 201);
    assert.deepEqual(thin.at(-1), [100, 333.33, null]);
    assert.deepEqual(thinPoints(points.slice(0, 3)), [[0, 0, null], [0.1, 0.33, null], [0.2, 0.67, null]]);
});

test('saved conversations get sortable ids and only the newest are kept', () => {
    const older = newConversationId(1_700_000_000_000);
    const newer = newConversationId(1_800_000_000_000);
    assert.ok(isConversationId(older) && isConversationId(newer));
    assert.ok(older < newer);
    for (const bad of ['', '../x', 'abc', older + 'x', null]) assert.equal(isConversationId(bad), false, String(bad));
    const ids = Array.from({ length: 12 }, (_, i) => newConversationId(1_700_000_000_000 + i * 1000));
    assert.deepEqual(conversationsToDrop([...ids].reverse().concat('other-key'), 10), ids.slice(0, 2));
    assert.deepEqual(conversationsToDrop(ids.slice(0, 3), 10), []);
    assert.equal(shortConversationUrl('http://h:1/p.html', older), `http://h:1/p.html?id=${older}`);
    assert.equal(conversationStoreUrl('10.0.0.5', older), `http://10.0.0.5:8080/api/v1/store/derek-conversations/${older}`);
});

test('numbered and dashed lines are list items; bold and decimal openings are not', () => {
    assert.deepEqual(readListItem('2. **Grind finer**'), { tag: 'ol', number: 2, text: '**Grind finer**' });
    assert.deepEqual(readListItem('- Taste'), { tag: 'ul', number: null, text: 'Taste' });
    for (const line of ['**Bold** text', '4.5 bar at the end', '2026. A year']) assert.equal(readListItem(line), null, line);
});

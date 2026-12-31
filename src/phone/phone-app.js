import { getTranslation as t, initI18n, setLanguage } from '../modules/i18n.js';
import { logger } from '../modules/logger.js';
import { isBengleMachine } from '../modules/machine.js';
import { NEW_PROFILE_PARAM } from '../modules/phone-edit-link.js';
import {
    applyPumpCycleState, BEVERAGE_TYPE_TILES, clamp, deepCopy, insertStepAfter, limitedSteps, limiterRangeOf, moveStep,
    newLimiterRange, newProfileTemplate, normalizeLegacySteps, readExitDef, recallExitValue, rememberExitValue,
    removeStepAt, snapToStep,
} from '../modules/profile-edit-rules.js';
import {
    EXIT_MAX_MAP, EXIT_STEP_MAP, EXIT_UNIT_MAP, FIELD_LIMITS, pumpFlowLimit, valueGrid,
} from '../modules/profile-field-limits.js';
import { canSaveAsNew } from '../modules/profile-save.js';
import { translateProfileTitle } from '../modules/profileManager.js';
import { initQrShareModal, showProfileQrModal } from '../modules/qrShare.js';
import { showToast } from '../modules/ui.js';
import { choice, el, icon, iconButton, numberField, selectField, sentenceCase, streamGlyph, textField } from './controls.js';
import {
    findProfile, hasQueuedLoad, loadedProfileId, loadLibrary, loadOntoMachine, loadVersions, saveProfile,
    tabletLanguage, visibleProfiles, watchQueuedLoad,
} from './phone-store.js';
import { formatValue, otherPump, pumpOf, riverScale, riverSegments, targetOf } from './shot-river.js';
import { currentEntry, versionDay, versionEntry } from './version-entry.js';

const RANGE_LIMIT = { min: 0, max: 5, step: 0.1 };
const TANK_LIMIT = { ...FIELD_LIMITS.temperature, step: 1 };
const UNIT = { pressure: 'bar', flow: 'mL/s' };
const HISTORY_VIEW = 'history';
const DRAG_SLOP_PX = 6;
const PUMP_LABEL = { pressure: 'Pressure', flow: 'Flow' };

const page = document.getElementById('page');
const sheet = document.getElementById('sheet');
const shareSheet = document.getElementById('qr-share-modal');

const editor = { source: null, profile: null, baseline: null, draftKey: null, saving: false };
let riverParts = null;
let sheetBuilder = null;
let notice = null;
let replacedEdit = null;

const urlParam = (name) => new URLSearchParams(window.location.search).get(name);
const currentParam = () => urlParam('profile');
const profileUrl = (id, view) => (id ? `?${new URLSearchParams({ profile: id, ...(view && { view }) })}` : window.location.pathname);
const shownTitle = () => translateProfileTitle(editor.profile.title) || t('Untitled');
const isDirty = () => JSON.stringify(editor.profile) !== editor.baseline;
const limiterLimit = (pump) => FIELD_LIMITS[`${otherPump(pump)}Limit`];
const targetLimit = (pump) => (pump === 'pressure' ? FIELD_LIMITS.pressure : pumpFlowLimit(isBengleMachine()));
const withUnit = (lim, value, unit) => `${formatValue(lim, value)} ${unit}`;

function go(id, { replace = false, view = null } = {}) {
    window.history[replace ? 'replaceState' : 'pushState']({ inPage: !replace }, '', profileUrl(id, view));
    renderRoute();
}

function goBackTo(id) {
    if (window.history.state?.inPage) window.history.back();
    else go(id, { replace: true });
}

function profileRow({ record, title }, loadedId) {
    const isLoaded = record.id === loadedId;
    const name = title || t('Untitled');
    return el('div', { class: 'profile-entry' },
        el('button', { type: 'button', class: `profile-row ${isLoaded ? 'is-loaded' : ''}`, onclick: () => go(record.id) },
            streamGlyph(record.profile.steps ?? []),
            el('span', { class: 'profile-row-text' },
                isLoaded && el('span', { class: 'loaded-tag' }, sentenceCase(t('CURRENT'))),
                el('span', { class: 'profile-row-title' }, name),
                record.profile.author && el('span', { class: 'profile-row-author' }, record.profile.author))),
        iconButton('share', `${t('Share')} ${name}`, event => shareProfile(record.profile, event.currentTarget)));
}

function rowGroup(label, rows, loadedId) {
    if (!rows.length) return null;
    return el('section', { class: 'row-group' }, label && el('h2', {}, t(label)), rows.map(row => profileRow(row, loadedId)));
}

async function renderLibrary() {
    document.title = t('Profiles');
    editor.profile = null;
    const loadedId = await loadedProfileId();
    if (currentParam()) return;
    const all = visibleProfiles();
    const list = el('main', { class: 'library' });

    function paint(query) {
        const wanted = query.trim().toLowerCase();
        const rows = all.filter(row => row.title.toLowerCase().includes(wanted));
        const others = rows.filter(row => row.record.id !== loadedId);
        list.replaceChildren(...[
            rowGroup(null, rows.filter(row => row.record.id === loadedId), loadedId),
            rowGroup('Your Profiles', others.filter(row => !row.record.isDefault), loadedId),
            rowGroup('Built-In Profiles', others.filter(row => row.record.isDefault), loadedId),
        ].filter(Boolean));
    }

    paint('');
    page.replaceChildren(
        el('header', { class: 'top library-top' }, el('h1', {}, t('Profiles'))),
        list,
        el('footer', { class: 'bar' },
            el('label', { class: 'search' }, icon('search'), el('input', {
                type: 'search', placeholder: t('Search'), 'aria-label': t('Search'), enterkeyhint: 'search',
                oninput: event => { paint(event.target.value); window.scrollTo(0, 0); },
            })),
            el('button', { type: 'button', class: 'primary', onclick: () => go(NEW_PROFILE_PARAM) }, icon('plus'), t('Add new'))));
    window.scrollTo(0, 0);
}

function versionList(versions, source) {
    const currentProfile = normalizeLegacySteps(deepCopy(source.profile));
    const newestOther = versions.find(version => version.id !== source.id);
    const days = new Map();
    versions.forEach(version => {
        const profile = normalizeLegacySteps(deepCopy(version.profile));
        const entry = version.id === source.id ? currentEntry(version, profile) : versionEntry({
            version, profile, source, currentProfile, open: version === newestOther,
            onRestore: () => restoreVersion(source, version),
        });
        const day = versionDay(version);
        days.set(day, [...(days.get(day) ?? []), entry]);
    });
    return [...days].map(([day, entries]) => el('section', { class: 'row-group' }, el('h2', {}, el('bdi', {}, day)), entries));
}

async function renderHistory(param) {
    const source = findProfile(param);
    const heading = sentenceCase(t('HISTORY'));
    const list = el('main', { class: 'library' }, el('p', { class: 'loading', role: 'status' }, t('Loading...')));
    editor.profile = null;
    document.title = heading;
    page.replaceChildren(
        el('header', { class: 'top' },
            iconButton('back', t('Profile settings'), () => goBackTo(param)),
            el('div', { class: 'title-button' }, el('h1', {}, heading), el('span', {}, translateProfileTitle(source.profile.title)))),
        list);
    window.scrollTo(0, 0);

    const versions = await loadVersions(source.id);
    if (!versions) {
        list.replaceChildren(el('div', { class: 'loading', role: 'alert' }, t('Could not load version history.'),
            el('button', { type: 'button', class: 'primary', onclick: renderRoute }, t('Retry'))));
        return;
    }
    list.replaceChildren(...versionList(versions, source),
        versions.length > 1 ? '' : el('p', { class: 'loading' }, t('No previous versions yet.')));
}

function restoreVersion(source, version) {
    bindEditor(source);
    replacedEdit = { draftKey: editor.draftKey, profile: isDirty() ? JSON.stringify(editor.profile) : null };
    editor.profile = normalizeLegacySteps(deepCopy(version.profile));
    if (!version.isDefault) {
        const { title, author, notes } = source.profile;
        Object.assign(editor.profile, { title, author, notes });
    }
    keepUnsaved();
    goBackTo(source.id);
    showToast(t('Restored - Save to keep this version.'), 4000, 'success');
}

function openProfile(param) {
    const source = param === NEW_PROFILE_PARAM ? null : findProfile(param);
    if (!source && param !== NEW_PROFILE_PARAM) {
        showToast(t('Error: Profile not found.'), 4000, 'error');
        go(null, { replace: true });
        return;
    }
    bindEditor(source);
    renderEditor();
}

function bindEditor(source) {
    const clean = normalizeLegacySteps(deepCopy(source?.profile ?? newProfileTemplate()));
    editor.source = source;
    editor.baseline = JSON.stringify(clean);
    editor.draftKey = `phone-edit:${source?.id ?? NEW_PROFILE_PARAM}`;
    let unsaved = null;
    try { unsaved = JSON.parse(sessionStorage.getItem(editor.draftKey)); } catch (_) {}
    editor.profile = unsaved ?? clean;
}

function keepUnsaved() {
    try {
        if (isDirty()) sessionStorage.setItem(editor.draftKey, JSON.stringify(editor.profile));
        else sessionStorage.removeItem(editor.draftKey);
    } catch (_) {}
}

function touch() {
    keepUnsaved();
    paintRiver();
    paintBar();
}

function restructure() {
    keepUnsaved();
    renderRiver();
    paintBar();
    renderSheet();
}

function renderEditor() {
    page.replaceChildren(
        el('header', { class: 'top' },
            iconButton('back', t('Profiles'), () => goBackTo(null)),
            el('button', { type: 'button', class: 'title-button', onclick: () => openSheet(settingsSheet) },
                el('h1', { id: 'editor-title' }), el('span', { id: 'editor-author' })),
            editor.source && iconButton('history', sentenceCase(t('HISTORY')), () => go(currentParam(), { view: HISTORY_VIEW })),
            iconButton('settings', t('Profile settings'), () => openSheet(settingsSheet))),
        el('main', { class: 'river', id: 'river' }),
        el('footer', { class: 'bar', id: 'editor-bar' }));
    renderRiver();
    paintBar();
    window.scrollTo(0, 0);
}

const pace = (step) => [
    step.seconds > 0 && withUnit(FIELD_LIMITS.seconds, step.seconds, t('sec')),
    withUnit(FIELD_LIMITS.temperature, step.temperature ?? 93, '°C'),
].filter(Boolean);

function limitValue(step) {
    const pump = pumpOf(step);
    const value = parseFloat(step.limiter?.value) || 0;
    return value > 0 ? [withUnit(limiterLimit(pump), value, UNIT[otherPump(pump)])] : [];
}

function endConditions(step) {
    const exit = readExitDef(step);
    return [
        exit.type !== 'off' && `${exit.condition === 'under' ? '<' : '>'} ${Number(exit.value).toFixed(1)} ${EXIT_UNIT_MAP[exit.type]}`,
        step.weight > 0 && withUnit(FIELD_LIMITS.weight, step.weight, 'g'),
        step.volume > 0 && withUnit(FIELD_LIMITS.volume, step.volume, 'ml'),
    ].filter(Boolean);
}

const spans = (texts) => texts.map(text => el('span', {}, text));
const iconNote = (name, texts) => (texts.length ? [icon(name), el('span', { class: 'band-values' }, spans(texts))] : []);

function exitText(step) {
    const exit = readExitDef(step);
    if (exit.type === 'off') return '';
    const condition = t(exit.condition === 'under' ? 'is under' : 'is over');
    const value = `${Number(exit.value).toFixed(1)} ${EXIT_UNIT_MAP[exit.type]}`;
    return `${t('Move on if')} ${t(PUMP_LABEL[exit.type])} ${condition} ${value}`;
}

function buildBand(index) {
    const area = el('path', { class: 'area' });
    const line = el('path', { class: 'line' });
    const limit = el('line', { class: 'limit', y1: 0, y2: 100 });
    const curve = el('div', { class: 'curve' },
        el('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, area, limit, line));
    const grip = el('div', { class: 'grip', role: 'slider', tabindex: 0 });
    const limitGrip = el('div', { class: 'limit-grip', role: 'slider', tabindex: 0 });
    curve.append(limitGrip, grip);

    const name = el('span', { class: 'band-name' });
    const target = el('span', { class: 'band-target' });
    const facts = el('span', { class: 'band-facts' });
    const limiter = el('span', { class: 'band-note band-limit' });
    const ending = el('span', { class: 'band-note' });
    const body = el('button', { type: 'button', class: 'band-body', onclick: () => openStep(index) },
        name, target, facts, limiter, ending);
    const node = el('section', { class: 'band' }, curve, body);
    const stepHere = () => editor.profile.steps[index];
    bindDrag(grip, curve, {
        read: () => targetOf(stepHere()),
        limits: () => targetLimit(pumpOf(stepHere())),
        write: value => {
            stepHere()[pumpOf(stepHere())] = value;
            touch();
        },
    });
    bindDrag(limitGrip, curve, {
        read: () => stepHere().limiter?.value ?? 0,
        limits: () => limiterLimit(pumpOf(stepHere())),
        write: value => setLimiter(stepHere(), value),
    });

    function paint(segment) {
        const step = editor.profile.steps[index];
        const lim = targetLimit(segment.pump);
        node.className = `band ${segment.pump} ${sheet.open && sheetBuilder?.stepIndex === index ? 'is-open' : ''}`;
        node.style.flexGrow = segment.seconds;
        area.setAttribute('d', segment.area);
        line.setAttribute('d', segment.line);
        const limitX = (segment.limit / riverScale(editor.profile.steps)) * 100;
        limit.setAttribute('x1', limitX);
        limit.setAttribute('x2', limitX);
        const limitHidden = !segment.limit && !limitGrip.classList.contains('is-dragging');
        limit.classList.toggle('is-off', limitHidden);
        limitGrip.hidden = limitHidden;
        limitGrip.style.left = `${limitX}%`;
        grip.style.left = `max(14px, ${segment.grip.x}%)`;
        grip.style.top = `${segment.grip.y}%`;
        name.textContent = step.name || `${t('Step')} ${index + 1}`;
        target.replaceChildren(formatValue(lim, targetOf(step)), el('small', {}, UNIT[segment.pump]));
        facts.replaceChildren(...spans(pace(step)));
        limiter.replaceChildren(...iconNote('limit', limitValue(step)));
        ending.replaceChildren(...iconNote('next', endConditions(step)));
        body.setAttribute('aria-label', [name.textContent, target.textContent, ...pace(step),
            ...limitValue(step).map(value => `${t('Limit to')} ${value}`), exitText(step)]
            .filter(Boolean).join(', '));
        describeSlider(grip, `${name.textContent} ${t(PUMP_LABEL[segment.pump])}`, lim, targetOf(step), UNIT[segment.pump]);
        describeSlider(limitGrip, `${name.textContent} ${t('Limit to')}`, limiterLimit(segment.pump), segment.limit,
            UNIT[otherPump(segment.pump)]);
    }

    return { node, paint };
}

function bindDrag(handle, curve, { read, write, limits }) {
    const set = (value) => {
        const lim = limits();
        const next = clamp(snapToStep(value, valueGrid(lim, value)), lim.min, lim.max);
        if (next !== read()) write(next);
    };

    handle.addEventListener('pointerdown', event => {
        const start = read();
        const perPixel = riverScale(editor.profile.steps) / curve.clientWidth;
        let originX = event.clientX;
        let moving = false;
        const move = ({ clientX }) => {
            if (!moving && Math.abs(clientX - originX) < DRAG_SLOP_PX) return;
            if (!moving) originX = clientX;
            moving = true;
            set(start + (clientX - originX) * perPixel);
        };
        const end = () => {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
            handle.classList.remove('is-dragging');
            paintRiver();
        };
        handle.setPointerCapture(event.pointerId);
        handle.classList.add('is-dragging');
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    });
    handle.addEventListener('keydown', event => {
        const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
        if (!direction) return;
        event.preventDefault();
        set(read() + direction * 0.1);
    });
}

function describeSlider(handle, label, lim, value, unit) {
    handle.setAttribute('aria-label', label);
    handle.setAttribute('aria-valuemin', lim.min);
    handle.setAttribute('aria-valuemax', lim.max);
    handle.setAttribute('aria-valuenow', value);
    handle.setAttribute('aria-valuetext', withUnit(lim, value, unit));
}

function buildCup() {
    const amount = el('span', { class: 'band-target' });
    const label = el('span', { class: 'band-name' });
    const node = el('button', { type: 'button', class: 'cup', onclick: () => openSheet(settingsSheet) },
        el('svg', { viewBox: '0 0 64 44', 'aria-hidden': 'true' },
            el('path', { class: 'cup-coffee', d: 'M9 17h36c0 13-6 21-18 21S9 30 9 17z' }),
            el('path', { class: 'cup-outline', d: 'M6 5h42v12c0 15-8 23-21 23S6 32 6 17zM48 10h4a7 7 0 0 1 0 14h-5' })),
        el('span', { class: 'cup-text' }, label, amount));

    function paint() {
        const { target_weight: weight, target_volume: volume } = editor.profile;
        const byVolume = !(weight > 0) && volume > 0;
        label.textContent = t(byVolume ? 'Stop at volume' : 'Stop at weight');
        if (byVolume) amount.replaceChildren(formatValue(FIELD_LIMITS.volume, volume), el('small', {}, 'ml'));
        else if (weight > 0) amount.replaceChildren(formatValue(FIELD_LIMITS.weight, weight), el('small', {}, 'g'));
        else amount.replaceChildren(t('Off'));
    }

    return { node, paint };
}

function renderRiver() {
    const { steps } = editor.profile;
    const bands = steps.map((_, index) => buildBand(index));
    const cup = buildCup();
    const insert = el('button', { type: 'button', class: 'insert-step', onclick: () => addStepAfter(steps.length - 1) },
        icon('plus'), t('Insert a step'));
    document.getElementById('river').replaceChildren(...bands.map(band => band.node), insert, cup.node);
    riverParts = { bands, cup };
    paintRiver();
}

function paintRiver() {
    const segments = riverSegments(editor.profile.steps);
    riverParts.bands.forEach((band, index) => band.paint(segments[index]));
    riverParts.cup.paint();
    document.getElementById('editor-title').textContent = shownTitle();
    document.getElementById('editor-author').textContent = editor.profile.author || '';
    document.title = shownTitle();
}

function paintBar() {
    const bar = document.getElementById('editor-bar');
    if (!bar) return;
    const { source, profile, saving } = editor;
    bar.replaceChildren(...[
        notice && el('p', { class: `notice ${notice.type}`, role: 'status' }, el('span', {}, notice.text),
            notice.retry && el('button', { type: 'button', onclick: notice.retry }, t('Retry'))),
        isDirty() && iconButton('undo', t('Undo changes'), undoChanges, 'bar-icon'),
        source && !isDirty() && iconButton('share', t('Share'), event => shareProfile(source.profile, event.currentTarget), 'bar-icon'),
        source && canSaveAsNew(source, profile) && el('button', {
            type: 'button', class: 'secondary', disabled: saving, onclick: () => save({ asNew: true }),
        }, t('Save As New')),
        el('button', { type: 'button', class: 'primary', disabled: saving, onclick: () => save() }, t(saving ? 'Saving' : 'Save')),
    ].filter(Boolean));
}

async function shareProfile(profile, button) {
    shareSheet.replaceChildren(
        sheetHead(t('Share')),
        el('canvas', { id: 'qr-share-canvas' }),
        el('p', { id: 'qr-share-host' }),
        el('p', { id: 'qr-share-warning' }, 'Notes were cut to fit the QR code.'),
        el('p', { id: 'qr-share-too-big' }, 'This profile is too large to fit in a QR code, even without notes.'),
        el('button', { type: 'button', class: 'secondary', id: 'qr-share-copy' }, t('Copy')));
    initQrShareModal();
    button.disabled = true;
    await showProfileQrModal(profile);
    button.disabled = false;
}

function showNotice(next) {
    notice = next;
    if (editor.profile) paintBar();
}

function undoChanges() {
    const replaced = replacedEdit?.draftKey === editor.draftKey ? replacedEdit.profile : null;
    replacedEdit = null;
    editor.profile = JSON.parse(replaced ?? editor.baseline);
    restructure();
}

function reportLoad(result, record) {
    if (result === 'queued') {
        showNotice({ type: 'is-waiting', text: t('The machine is brewing — this profile loads when the shot ends.') });
        watchQueuedLoad(outcome => reportLoad(outcome, record));
        return;
    }
    if (result === 'sent') {
        showNotice(null);
        showToast(record ? `${t('Profile Set')}: ${translateProfileTitle(record.profile.title)}` : t('Profile Set'), 3000, 'success');
        return;
    }
    if (result === 'replaced') {
        showNotice(null);
        showToast(t('Saved profile'), 3000, 'success');
        return;
    }
    showNotice({
        type: 'is-failed',
        text: `${t('Saved profile')}. ${t('Upload failed!')}`,
        retry: record && (async () => reportLoad(await loadOntoMachine(record), record)),
    });
}

async function save({ asNew = false } = {}) {
    if (editor.saving) return;
    editor.saving = true;
    page.inert = true;
    showNotice(null);
    const { source, draftKey } = editor;
    try {
        const { record, load, refusal } = await saveProfile({
            source, profile: editor.profile, asNew, untouchedTemplate: !source && !isDirty(),
        });
        if (refusal) {
            showToast(t(refusal.key), refusal.duration, refusal.type);
            return;
        }
        sessionStorage.removeItem(draftKey);
        replacedEdit = null;
        if (editor.draftKey === draftKey && editor.profile) {
            bindEditor(record);
            window.history.replaceState(window.history.state, '', profileUrl(record.id));
            renderRiver();
        }
        reportLoad(load, record);
    } catch (error) {
        logger.error('Profile save failed:', error);
        showToast(`${t('Upload failed!')} ${error.message}`, 4000, 'error');
    } finally {
        editor.saving = false;
        page.inert = false;
        if (editor.profile) paintBar();
    }
}

function openSheet(builder) {
    sheetBuilder = builder;
    renderSheet();
    if (!sheet.open) sheet.showModal();
    document.documentElement.classList.add('sheet-open');
    sheet.scrollTop = 0;
    paintRiver();
}

function renderSheet() {
    if (!sheetBuilder) return;
    const scrolled = sheet.scrollTop;
    sheet.replaceChildren(...sheetBuilder());
    sheet.scrollTop = scrolled;
}

function sheetHead(title, ...actions) {
    return el('div', { class: 'sheet-head' }, el('h2', { tabindex: -1, autofocus: true }, title), actions,
        el('button', { type: 'button', class: 'done', onclick: event => event.target.closest('dialog').close() }, t('Close')));
}

function showAboveSheet(node) {
    const headerBottom = page.firstElementChild.offsetHeight;
    const { top, height } = node.getBoundingClientRect();
    const hiddenHeight = Math.max(0, height - (sheet.offsetTop - headerBottom));
    window.scrollBy({ top: top - headerBottom + hiddenHeight / 2, behavior: 'smooth' });
}

function openStep(index) {
    const builder = () => stepSheet(index);
    builder.stepIndex = index;
    openSheet(builder);
    showAboveSheet(riverParts.bands[index].node);
}

function addStepAfter(index) {
    insertStepAfter(editor.profile, index);
    restructure();
    openStep(index + 1);
}

function changeStepOrder(index, to) {
    if (!moveStep(editor.profile, index, to)) return;
    keepUnsaved();
    renderRiver();
    paintBar();
    openStep(to);
}

function deleteStep(index) {
    removeStepAt(editor.profile, index);
    sheetBuilder = null;
    sheet.close();
    restructure();
}

function setLimiter(step, value) {
    if (step.limiter) step.limiter.value = value;
    else step.limiter = { value, range: newLimiterRange(editor.profile, step.pump) };
    touch();
}

function setExit(step, type, condition) {
    const exit = readExitDef(step);
    rememberExitValue(step, exit.type, exit.value);
    step.exit = type === 'off' ? null : { type, condition, value: exit.type === type ? exit.value : recallExitValue(step, type) };
    restructure();
}

function exitFields(step) {
    const exit = readExitDef(step);
    const typeOptions = ['off', 'pressure', 'flow'].map(type => ({ value: type, label: t(PUMP_LABEL[type] ?? 'Off') }));
    return el('fieldset', {}, el('legend', {}, t('Move on if')),
        choice({ label: t('Move on if'), options: typeOptions, value: exit.type, onChange: type => setExit(step, type, exit.condition) }),
        exit.type !== 'off' && choice({
            label: t(PUMP_LABEL[exit.type]),
            options: [{ value: 'over', label: t('is over') }, { value: 'under', label: t('is under') }],
            value: exit.condition,
            onChange: condition => setExit(step, exit.type, condition),
        }),
        exit.type !== 'off' && numberField({
            label: t(PUMP_LABEL[exit.type]), value: exit.value, unit: EXIT_UNIT_MAP[exit.type],
            lim: { min: 0, max: EXIT_MAX_MAP[exit.type], step: EXIT_STEP_MAP[exit.type] },
            onChange: value => {
                step.exit.value = value;
                rememberExitValue(step, exit.type, value);
                touch();
            },
        }));
}

function stepSheet(index) {
    const { steps } = editor.profile;
    const step = steps[index];
    const pump = pumpOf(step);
    const setField = key => value => { step[key] = value; touch(); };
    const setPump = patch => {
        applyPumpCycleState(step, { pump, transition: step.transition || 'fast', ...patch });
        restructure();
    };
    const maximum = (key, label, unit) => numberField({
        label: t(label), value: step[key], lim: FIELD_LIMITS[key], unit, offWhenZero: true, onChange: setField(key),
    });

    return [
        sheetHead(`${t('Step')} ${index + 1}`,
            index > 0 && iconButton('up', `${t('Previous')} ${t('Step')}`, () => changeStepOrder(index, index - 1)),
            index < steps.length - 1 && iconButton('down', `${t('Step')} ${index + 2}`, () => changeStepOrder(index, index + 1))),
        textField({ label: t('Name'), value: step.name ?? '', onChange: setField('name') }),
        el('fieldset', { class: pump }, el('legend', {}, t('Goal')),
            choice({
                label: t('Pump'), value: pump, onChange: value => setPump({ pump: value }),
                options: [{ value: 'flow', label: t('Flow') }, { value: 'pressure', label: t('Pressure') }],
            }),
            choice({
                label: t('transition'), value: step.transition || 'fast', onChange: value => setPump({ transition: value }),
                options: [{ value: 'fast', label: t('Quickly') }, { value: 'smooth', label: t('Slowly') }],
            }),
            numberField({
                label: t(PUMP_LABEL[pump]), value: step[pump], lim: targetLimit(pump), unit: UNIT[pump], slider: true,
                onChange: setField(pump),
            }),
            numberField({
                label: t('Limit to'), value: step.limiter?.value, lim: limiterLimit(pump), unit: UNIT[otherPump(pump)],
                offWhenZero: true, onChange: value => setLimiter(step, value),
            })),
        el('fieldset', {}, el('legend', {}, t('Temperature')),
            choice({
                label: t('Sensor'), value: step.sensor || 'coffee', onChange: value => { step.sensor = value; restructure(); },
                options: [{ value: 'coffee', label: t('Coffee') }, { value: 'water', label: t('Water') }],
            }),
            numberField({
                label: t('Temperature'), value: step.temperature ?? 93, lim: FIELD_LIMITS.temperature, unit: '°C',
                onChange: setField('temperature'),
            })),
        exitFields(step),
        el('fieldset', {}, el('legend', {}, t('Maximum')),
            maximum('seconds', 'Time', t('sec')), maximum('weight', 'Weight', 'g'), maximum('volume', 'Volume', 'ml')),
        el('div', { class: 'sheet-foot' },
            el('button', { type: 'button', class: 'danger', onclick: () => deleteStep(index) }, icon('trash'), t('Delete')),
            el('button', { type: 'button', class: 'secondary', onclick: () => addStepAfter(index) }, icon('plus'), t('Insert a step'))),
    ];
}

function rangeField(pump, label) {
    const { profile } = editor;
    return numberField({
        label: t(label), value: limiterRangeOf(profile, pump, 0), lim: RANGE_LIMIT, unit: UNIT[otherPump(pump)],
        disabled: !limitedSteps(profile, pump).length,
        onChange: value => {
            limitedSteps(profile, pump).forEach(step => { step.limiter.range = value; });
            touch();
        },
    });
}

function settingsSheet() {
    const { profile } = editor;
    const setField = key => value => { profile[key] = value; touch(); };
    const setTitle = value => {
        const typed = value.trim();
        if (typed !== translateProfileTitle(profile.title)) profile.title = typed;
        touch();
    };
    const stepOptions = [{ value: 0, label: t('None') }].concat(
        profile.steps.map((step, index) => ({ value: index + 1, label: step.name || `${t('Step')} ${index + 1}` })));

    return [
        sheetHead(t('Profile settings')),
        textField({ label: t('Name'), value: translateProfileTitle(profile.title) ?? '', onChange: setTitle }),
        textField({ label: t('Author'), value: profile.author ?? '', onChange: setField('author') }),
        numberField({
            label: t('Stop at weight'), value: profile.target_weight, lim: FIELD_LIMITS.weight, unit: 'g', offWhenZero: true,
            onChange: setField('target_weight'),
        }),
        numberField({
            label: t('Stop at volume'), value: profile.target_volume, lim: FIELD_LIMITS.volume, unit: 'ml', offWhenZero: true,
            onChange: setField('target_volume'),
        }),
        selectField({
            label: t('Preinfusion ends after'), options: stepOptions, value: profile.target_volume_count_start || 0,
            onChange: value => setField('target_volume_count_start')(Number(value)),
        }),
        selectField({
            label: t('Beverage type'), value: profile.beverage_type,
            options: BEVERAGE_TYPE_TILES.map(tile => ({ value: tile.value, label: t(tile.label) })),
            onChange: setField('beverage_type'),
        }),
        numberField({
            label: t('Preheat water tank'), value: profile.tank_temperature, lim: TANK_LIMIT, unit: '°C', offWhenZero: true,
            onChange: setField('tank_temperature'),
        }),
        el('fieldset', {}, el('legend', {}, t('Limits')),
            rangeField('pressure', 'Flow Range'), rangeField('flow', 'Pressure Range')),
        textField({ label: t('Description'), value: profile.notes ?? '', multiline: true, onChange: setField('notes') }),
    ];
}

function renderRoute() {
    if (sheet.open) sheet.close();
    shareSheet.close();
    const param = currentParam();
    if (!param) renderLibrary();
    else if (urlParam('view') === HISTORY_VIEW && findProfile(param)) renderHistory(param);
    else openProfile(param);
}

async function start() {
    const language = await tabletLanguage();
    await (language ? setLanguage(language, { chosen: false }) : initI18n());
    page.replaceChildren(el('p', { class: 'loading', role: 'status' }, t('Loading...')));
    const loadedFrom = await loadLibrary();
    if (loadedFrom === 'NONE') {
        page.replaceChildren(el('div', { class: 'loading', role: 'alert' }, t('Error: Could not load any profiles.'),
            el('button', { type: 'button', class: 'primary', onclick: start }, t('Retry'))));
        return;
    }
    if (loadedFrom === 'IDB_CACHE') showToast(t('Offline: Displaying cached profiles.'), 5000, 'info');
    renderRoute();
    if (await hasQueuedLoad()) reportLoad('queued', null);
}

for (const dialog of [sheet, shareSheet]) {
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
}
sheet.addEventListener('close', () => {
    sheetBuilder = null;
    document.documentElement.classList.remove('sheet-open');
    if (editor.profile) paintRiver();
});
window.addEventListener('popstate', renderRoute);
start();

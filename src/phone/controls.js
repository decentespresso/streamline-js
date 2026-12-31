import { clamp, snapToStep } from '../modules/profile-edit-rules.js';
import { valueGrid } from '../modules/profile-field-limits.js';
import { getTranslation as t } from '../modules/i18n.js';
import { formatValue, parseTypedNumber, riverSegments } from './shot-river.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'line', 'g']);
const HOLD_DELAY_MS = 420;
const HOLD_REPEAT_MS = 90;

const ICONS = {
    back: 'M15 5l-7 7 7 7',
    settings: 'M4 7h9M19 7h1M4 17h1M11 17h9M16 4.5v5M8 14.5v5',
    plus: 'M12 5v14M5 12h14',
    minus: 'M5 12h14',
    undo: 'M9 8H4V3M4.6 8A8.5 8.5 0 1 1 3.5 13',
    up: 'M12 19V5M6 11l6-6 6 6',
    down: 'M12 5v14M6 13l6 6 6-6',
    trash: 'M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13',
    chevron: 'M6 9l6 6 6-6',
    limit: 'M12 2.5v3.5M12 10.2v3.6M12 18v3.5',
    next: 'M12 3.5v11.5M7 10.5l5 5 5-5M5 20.5h14',
    history: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 7.5V12l3.2 2',
    share: 'M12 15V3.5M7.5 8L12 3.5 16.5 8M7.5 11.5H5v9h14v-9h-2.5',
    search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16.2 16.2L21 21',
};

export const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);
export const sentenceCase = (text) => capitalize(text.toLowerCase());

export function el(tag, props = {}, ...children) {
    const node = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (typeof value === 'function') node.addEventListener(key.slice(2), value);
        else if (key === 'value') node.value = value;
        else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return node;
}

export function icon(name) {
    return el('svg', { class: 'icon', viewBox: '0 0 24 24', 'aria-hidden': 'true' }, el('path', { d: ICONS[name] }));
}

export function streamGlyph(steps) {
    const segments = riverSegments(steps);
    const total = segments.reduce((sum, segment) => sum + segment.seconds, 0) || 1;
    let y = 0;
    return el('svg', { class: 'glyph', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
        segments.map(segment => {
            const height = (segment.seconds / total) * 100;
            const group = el('g', { transform: `translate(0 ${y}) scale(1 ${height / 100})`, class: segment.pump },
                el('path', { class: 'area', d: segment.area }), el('path', { class: 'line', d: segment.line }));
            y += height;
            return group;
        }));
}

export function iconButton(name, label, onclick, extraClass = '') {
    return el('button', { type: 'button', class: `icon-button ${extraClass}`, 'aria-label': label, title: label, onclick }, icon(name));
}

function onTapOrHold(button, action) {
    let delay = null;
    let repeat = null;
    let held = false;
    const stop = () => {
        clearTimeout(delay);
        clearInterval(repeat);
    };
    button.addEventListener('pointerdown', () => {
        held = false;
        stop();
        delay = setTimeout(() => {
            held = true;
            repeat = setInterval(() => (button.isConnected ? action() : stop()), HOLD_REPEAT_MS);
        }, HOLD_DELAY_MS);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) button.addEventListener(type, stop);
    button.addEventListener('contextmenu', event => event.preventDefault());
    button.addEventListener('click', () => {
        if (held) held = false;
        else action();
    });
}

export function numberField({ label, value, lim, unit, offWhenZero = false, slider = false, disabled = false, onChange }) {
    let current = Number(value) || 0;
    const isOff = () => offWhenZero && current === 0;

    const input = el('input', {
        type: 'text', inputmode: 'decimal', enterkeyhint: 'done', autocomplete: 'off', 'aria-label': label, disabled,
    });
    const unitLabel = el('span', { class: 'number-unit' });
    const minus = el('button', { type: 'button', class: 'step-button', 'aria-label': `${label} −`, disabled }, icon('minus'));
    const plus = el('button', { type: 'button', class: 'step-button', 'aria-label': `${label} +`, disabled }, icon('plus'));
    const range = slider && el('input', {
        type: 'range', class: 'number-range', min: lim.min, max: lim.max, step: valueGrid(lim, current), 'aria-label': label,
    });

    function paint() {
        input.value = isOff() ? t('Off') : formatValue(lim, current);
        unitLabel.textContent = isOff() ? '' : unit;
        minus.classList.toggle('at-limit', current <= lim.min);
        plus.classList.toggle('at-limit', current >= lim.max);
        if (range) {
            range.value = current;
            range.style.setProperty('--fill', `${((current - lim.min) / (lim.max - lim.min)) * 100}%`);
        }
    }

    function commit(next) {
        const snapped = clamp(snapToStep(next, valueGrid(lim, next)), lim.min, lim.max);
        const changed = snapped !== current;
        current = snapped;
        paint();
        if (changed) onChange(current);
    }

    function nudge(direction) {
        if (document.activeElement === input) input.blur();
        commit(current + direction * lim.step);
    }

    input.addEventListener('focus', () => {
        input.value = isOff() ? '' : formatValue(lim, current);
        input.select();
    });
    input.addEventListener('blur', () => {
        const typed = parseTypedNumber(input.value);
        if (typed === null) paint();
        else commit(typed);
    });
    input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
    onTapOrHold(minus, () => nudge(-1));
    onTapOrHold(plus, () => nudge(1));
    if (range) range.addEventListener('input', () => commit(Number(range.value)));
    paint();

    return el('div', { class: `field number-field ${slider ? 'has-range' : ''}`, 'data-disabled': disabled },
        el('span', { class: 'field-label' }, label),
        el('div', { class: 'number-row' }, minus, el('label', { class: 'number-value' }, input, unitLabel), plus),
        range);
}

export function choice({ label, options, value, onChange }) {
    return el('div', { class: 'choice', role: 'group', 'aria-label': label }, options.map(option => el('button', {
        type: 'button',
        class: 'choice-option',
        'aria-pressed': String(option.value === value),
        onclick: () => { if (option.value !== value) onChange(option.value); },
    }, option.label)));
}

export function selectField({ label, options, value, onChange }) {
    const select = el('select', { 'aria-label': label, onchange: event => onChange(event.target.value) },
        options.map(option => el('option', { value: option.value, selected: String(option.value) === String(value) }, option.label)));
    return el('div', { class: 'field' }, el('span', { class: 'field-label' }, label), select);
}

export function textField({ label, value, multiline = false, onChange }) {
    const input = el(multiline ? 'textarea' : 'input', {
        type: multiline ? null : 'text', rows: multiline ? 6 : null, value, 'aria-label': label,
        oninput: event => onChange(event.target.value),
    });
    return el('label', { class: 'field text-field' }, el('span', { class: 'field-label' }, label), input);
}

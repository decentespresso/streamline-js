import { getTranslation as t } from '../modules/i18n.js';
import { BEVERAGE_TYPE_TILES } from '../modules/profile-edit-rules.js';
import { EXIT_UNIT_MAP, FIELD_LIMITS } from '../modules/profile-field-limits.js';
import { translateProfileTitle } from '../modules/profileManager.js';
import { capitalize, el, icon, sentenceCase, streamGlyph } from './controls.js';
import { compareProfiles } from './profile-versions.js';
import { formatValue, otherPump, pumpOf } from './shot-river.js';

const NOTHING = '–';
const FIELDS = {
    name: { label: 'Name' },
    pressure: { label: 'Pressure', lim: FIELD_LIMITS.pressure, unit: 'bar' },
    flow: { label: 'Flow', lim: FIELD_LIMITS.flow, unit: 'mL/s' },
    seconds: { label: 'Time', lim: FIELD_LIMITS.seconds, unit: 'sec' },
    volume: { label: 'Volume', lim: FIELD_LIMITS.volume, unit: 'ml', offWhenZero: true },
    weight: { label: 'Weight', lim: FIELD_LIMITS.weight, unit: 'g', offWhenZero: true },
    temperature: { label: 'Temperature', lim: FIELD_LIMITS.temperature, unit: '°C' },
    sensor: { label: 'Sensor', options: { water: 'Water', coffee: 'Coffee' } },
    transition: { label: 'transition', options: { fast: 'Quickly', smooth: 'Slowly' } },
    exit: { label: 'Move on if' },
    limiter: { label: 'Limit to' },
    target_weight: { label: 'Stop at weight', lim: FIELD_LIMITS.weight, unit: 'g', offWhenZero: true },
    target_volume: { label: 'Stop at volume', lim: FIELD_LIMITS.volume, unit: 'ml', offWhenZero: true },
    beverage_type: {
        label: 'Beverage type',
        options: Object.fromEntries(BEVERAGE_TYPE_TILES.map(tile => [tile.value, tile.label])),
    },
    tank_temperature: { label: 'Preheat water tank', lim: FIELD_LIMITS.temperature, unit: '°C', offWhenZero: true },
    target_volume_count_start: { label: 'Preinfusion ends after' },
};
const SIGN = { added: '+ ', removed: '− ', changed: '' };

const amount = (lim, value, unit) => `${formatValue(lim, parseFloat(value) || 0)} ${unit === 'sec' ? t(unit) : unit}`;

function limiterText(limiter, other, step) {
    if (!(limiter?.value > 0)) return NOTHING;
    const limited = otherPump(pumpOf(step));
    const text = amount(FIELD_LIMITS[limited], limiter.value, FIELDS[limited].unit);
    return other?.value > 0 && other.range !== limiter.range ? `${text} ±${limiter.range}` : text;
}

function valueText(field, value, other, step, profile) {
    if (field === 'limiter') return limiterText(value, other, step);
    if (field === 'target_volume_count_start') return value > 0 ? profile.steps[value - 1]?.name || String(value) : t('Off');
    if (value === undefined || value === null || value === '') return NOTHING;
    if (field === 'exit') {
        return `${t(FIELDS[value.type].label)} ${value.condition === 'under' ? '<' : '>'} ${value.value} ${EXIT_UNIT_MAP[value.type]}`;
    }
    const { lim, unit, options, offWhenZero } = FIELDS[field];
    if (options) return t(options[value] ?? value);
    if (!lim) return String(value);
    return offWhenZero && !(value > 0) ? t('Off') : amount(lim, value, unit);
}

const groupName = ({ step, status }) => (step ? `${SIGN[status]}${step.name || t('Step')}` : t('Profile settings'));

const dateText = (record, options) => new Intl.DateTimeFormat(document.documentElement.lang, options).format(new Date(record.createdAt));
export const versionDay = (record) => dateText(record, { dateStyle: 'medium' });
const versionTime = (record) => dateText(record, { timeStyle: 'short' });

function comparisonTable(groups, version, versionProfile, source, currentProfile) {
    const columnName = versionDay(version) === versionDay(source)
        ? versionTime(version)
        : dateText(version, { month: 'short', day: 'numeric' });
    return el('table', { class: 'comparison' },
        el('thead', {}, el('tr', {}, el('td'),
            el('th', { scope: 'col' }, sentenceCase(t('CURRENT'))), el('th', { scope: 'col' }, el('bdi', {}, columnName)))),
        groups.map(group => el('tbody', {},
            el('tr', {}, el('th', { scope: 'rowgroup', colspan: 3 }, groupName(group))),
            group.changes.map(({ field, from, to }) => el('tr', {},
                el('th', { scope: 'row' }, capitalize(t(FIELDS[field].label))),
                el('td', {}, valueText(field, from, to, group.step, currentProfile)),
                el('td', {}, valueText(field, to, from, group.step, versionProfile)))))));
}

function rowContent(version, profile, summary, end) {
    return [
        streamGlyph(profile.steps ?? []),
        el('span', { class: 'profile-row-text' },
            el('span', { class: 'profile-row-title' }, el('bdi', {}, versionTime(version))),
            summary.filter(Boolean).map(line => el('span', { class: 'version-summary' }, line))),
        end,
    ];
}

export function currentEntry(version, profile) {
    return el('div', { class: 'profile-row version-row is-current' },
        rowContent(version, profile, [], el('span', { class: 'loaded-tag' }, sentenceCase(t('CURRENT')))));
}

export function versionEntry({ version, profile, source, currentProfile, open, onRestore }) {
    const groups = compareProfiles(currentProfile, profile);
    const otherTitle = version.profile.title !== source.profile.title && translateProfileTitle(version.profile.title);
    return el('details', { class: 'version', name: 'version', open },
        el('summary', { class: 'profile-row version-row' },
            rowContent(version, profile, [otherTitle, groups.map(groupName).join(', ')], icon('chevron'))),
        el('div', { class: 'version-detail' },
            groups.length > 0 && comparisonTable(groups, version, profile, source, currentProfile),
            el('button', { type: 'button', class: 'primary', onclick: onRestore }, t('Restore'))));
}

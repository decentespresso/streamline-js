import { loadECharts } from './echarts-loader.js';
import { getTranslation as t } from './i18n.js';
import { chartFocus } from './shot-coach.js';
import { thinPoints } from './derek-stream.js';

const format = value => String(Math.round(value * 100) / 100);
const time = value => format(value) + ' s';
const units = { pressure: 'bar', flow: 'ml/s' };
const color = { pressure: '#00966c', flow: '#347ed9' };
const label = key => t(key === 'pressure' ? 'Pressure' : 'Flow');

function element(parent, tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text != null) node.textContent = text;
    return parent.appendChild(node);
}

function totals(shot) {
    const parts = [time(shot.duration_s)];
    if (shot.dose_g) parts.push(t('Dose') + ' ' + format(shot.dose_g) + ' g');
    if (shot.yield_g) parts.push(t('Drink') + ' ' + format(shot.yield_g) + ' g');
    if (shot.dose_g && shot.yield_g) parts.push('1:' + (shot.yield_g / shot.dose_g).toFixed(2));
    return parts.join('   /   ');
}

function plotOptions(points, ink) {
    const traces = ['pressure', 'flow'].flatMap(key => [false, true].map(target => ({
        id: target ? key + '-target' : key,
        type: 'line', silent: true, showSymbol: false, clip: true,
        lineStyle: { color: color[key], width: target ? 2 : 4, type: target ? 'dashed' : 'solid' },
        data: points.map(p => [p.t, target ? (p.control === key ? p.target : null) : p[key]]),
    })));
    return {
        animation: false,
        grid: { left: 52, right: 34, top: 24, bottom: 60 },
        xAxis: {
            type: 'value', min: 0,
            axisLabel: { color: ink, fontSize: 20, formatter: '{value}s', margin: 14 },
            splitLine: { show: false },
        },
        yAxis: {
            type: 'value', min: 0, splitNumber: 5,
            axisLabel: { color: ink, fontSize: 20 },
            splitLine: { lineStyle: { color: 'rgba(126,126,126,.25)' } },
        },
        series: traces,
    };
}

function mark(chart, focus, ink) {
    const times = focus.series ? [focus.t] : [...new Set([focus.start, focus.end])];
    chart.setOption({
        series: ['pressure', 'flow'].map(key => ({
            id: key,
            markLine: {
                silent: true, symbol: 'none', label: { show: false },
                lineStyle: { type: 'dashed', width: 2, color: ink },
                data: key === 'pressure' ? times.map(xAxis => ({ xAxis })) : [],
            },
            markPoint: {
                silent: true, symbol: 'circle', symbolSize: 19, label: { show: false },
                itemStyle: { color: color[key], borderColor: ink, borderWidth: 3 },
                data: key === focus.series ? [{ coord: [focus.t, focus.value] }] : [],
            },
        })),
    });
}

function measurements(step) {
    const items = [['step', time(step.start_s) + ' - ' + time(step.end_s)]];
    for (const key of ['pressure', 'flow']) {
        const peak = step[key + '_peak'];
        if (!peak) continue;
        items.push([key + '_peak', t('Max') + ' ' + format(peak.value) + ' ' + units[key] + ' @ ' + time(peak.at_s)]);
    }
    const gap = step.tracking;
    if (gap) {
        const unit = units[step.control];
        const delta = gap.actual_at_gap - gap.target_at_gap;
        const change = (delta > 0 ? '+' : '') + format(delta) + ' ' + unit;
        items.push(['tracking', t('Max') + ' \u0394 ' + change + ' @ ' + time(gap.max_gap_at_s) +
            ' (' + format(gap.actual_at_gap) + ' / ' + t('Target') + ' ' + format(gap.target_at_gap) + ')']);
    }
    return items;
}

const stepTitle = step => step.id + '. ' + step.name;

function stepMode(step) {
    if (step.control === 'unknown') return '';
    const setting = step.programmed_target != null
        ? ' ' + format(step.programmed_target) + ' ' + units[step.control] : '';
    return label(step.control) + setting;
}

function noteParts(finding, review) {
    const priority = finding.step_id === review.priority_step_id;
    return {
        text: [finding.explanation, finding.possible_cause, finding.cup_effect].filter(Boolean).join(' '),
        refs: (finding.sources || []).map(n => '[' + n + ']').join(' '),
        suggestion: finding.suggestion ? (priority ? t('NEXT SHOT') + ': ' : '') + finding.suggestion : '',
        next: priority,
    };
}

const sourceLine = source => ((source.source_numbers || []).map(n => '[' + n + ']').join(' ') + ' ' +
    (source.section_title || source.citation_url)).trim();

export const sourceLinks = citations => (Array.isArray(citations) ? citations : []).map(source => ({
    text: sourceLine(source),
    url: /^https:\/\//.test(source.citation_url || '') ? source.citation_url : '',
}));

export function mountShotCoach(log, { shot, points }) {
    const root = document.createElement('div');
    root.className = 'derek-coach';
    log.before(root);
    const left = element(root, 'section', 'derek-coach-plot');
    root.appendChild(log);
    element(left, 'strong', 'derek-coach-totals', totals(shot));
    const legend = element(left, 'div', 'derek-coach-legend');
    for (const key of ['pressure', 'flow']) {
        element(legend, 'span', 'coach-' + key, label(key) + ' (' + units[key] + ')');
    }
    element(legend, 'span', 'coach-target', t('Target'));
    const graph = element(left, 'div', 'derek-coach-graph');
    const caption = element(left, 'div', 'derek-coach-caption');
    caption.setAttribute('aria-live', 'polite');
    let chart;
    let observer;
    let disposed = false;
    let selected;
    let touched = false;
    const steps = new Map();

    function select(id, key) {
        const current = steps.get(id);
        const button = current?.buttons.get(key);
        if (!button) return;
        selected?.button.setAttribute('aria-pressed', 'false');
        selected?.row.classList.remove('coach-selected');
        button.setAttribute('aria-pressed', 'true');
        current.row.classList.add('coach-selected');
        caption.textContent = current.title + ': ' + button.textContent;
        const focus = chartFocus(current.step, key);
        selected = { button, row: current.row, focus };
        if (chart) mark(chart, focus, getComputedStyle(graph).color);
    }

    const list = element(log, 'div', 'derek-coach-steps');
    for (const step of shot.steps) {
        const row = element(list, 'section', 'derek-coach-step');
        const title = stepTitle(step);
        const heading = element(row, 'div', 'coach-step-heading');
        element(heading, 'strong', '', title);
        if (stepMode(step)) element(heading, 'span', 'coach-mode', stepMode(step));
        const values = element(row, 'div', 'coach-values');
        const buttons = new Map();
        for (const [key, text] of measurements(step)) {
            const button = element(values, 'button', 'coach-reading', text);
            button.type = 'button';
            button.setAttribute('aria-pressed', 'false');
            button.addEventListener('click', () => {
                touched = true;
                select(step.id, key);
            });
            buttons.set(key, button);
        }
        steps.set(step.id, { step, row, title, buttons });
    }
    select(shot.steps[0].id, 'step');
    loadECharts().then(echarts => {
        if (disposed || !graph.isConnected) return;
        const ink = getComputedStyle(graph).color;
        chart = echarts.init(graph);
        chart.setOption(plotOptions(points, ink));
        mark(chart, selected.focus, ink);
        if (typeof ResizeObserver !== 'undefined') {
            observer = new ResizeObserver(() => { if (!disposed) chart.resize(); });
            observer.observe(graph);
        }
    }).catch(() => { graph.hidden = true; });

    let presented = null;

    function present(review, citations) {
        presented = { review, citations: citations || [] };
        for (const finding of review.findings) {
            const current = steps.get(finding.step_id);
            if (!current || !current.buttons.has(finding.focus)) continue;
            const note = element(current.row, 'button', 'coach-note');
            note.type = 'button';
            note.addEventListener('click', () => {
                touched = true;
                select(finding.step_id, finding.focus);
            });
            const avatar = element(note, 'img', 'derek-avatar coach-avatar');
            avatar.src = 'src/ui/derek.webp';
            avatar.alt = 'Derek';
            const bubble = element(note, 'span', 'coach-bubble');
            const parts = noteParts(finding, review);
            const text = element(bubble, 'span', '', parts.text);
            element(text, 'span', 'coach-ref', ' ' + parts.refs);
            if (parts.suggestion) element(bubble, 'strong', parts.next ? 'coach-next' : '', parts.suggestion);
        }
        if (citations?.length) {
            const details = element(list, 'details', 'coach-sources');
            element(details, 'summary', '', t('Source'));
            for (const source of citations) element(details, 'p', '', sourceLine(source));
        }
        if (!touched) {
            const first = review.findings.find(f => f.step_id === review.priority_step_id) || review.findings[0];
            if (first) select(first.step_id, first.focus);
            log.scrollTop = 0;
        }
    }

    function snapshot() {
        const findings = presented?.review.findings || [];
        return {
            totals: totals(shot),
            legend: { pressure: label('pressure') + ' (bar)', flow: label('flow') + ' (ml/s)' },
            points: thinPoints(points),
            steps: shot.steps.map(step => ({
                title: stepTitle(step),
                mode: stepMode(step),
                readings: measurements(step).map(([, text]) => text),
                notes: findings.filter(f => f.step_id === step.id).map(f => noteParts(f, presented.review)),
            })),
            sourcesLabel: t('Source'),
            sources: sourceLinks(presented?.citations),
        };
    }

    return {
        present,
        snapshot,
        dispose() {
            disposed = true;
            observer?.disconnect();
            chart?.dispose();
        },
    };
}

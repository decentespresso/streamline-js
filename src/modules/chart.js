import { logger } from './logger.js';
import { getTranslation } from './i18n.js';
import { hasMachineGFlow, createScaleFlowResolver, createPourPhaseTracker } from './historical-gflow.js';
import { ZOOM_Y_MAX, computeLabelShifts, rangeMaxForLabelRoom, separateLabelPositions } from './chart-autoscale.js';
import { createLatestTaskRunner } from './latest-task-runner.js';
import { loadECharts } from './echarts-loader.js';
import { createChartCadence, DEFAULT_CHART_INTERVAL_MS } from './chart-live-policy.js';
import { destroyChart, hasChart, renderChart, resizeChart } from './echarts-renderer.js';
import { measure } from './perf-probe.js';
import { carryShotLayout } from './chart-theme.js';
import { startZoomDialIn, stopZoomDialIn } from './zoom-dialin.js';

// Maps internal trace key → i18n key used for the chart label.
const LABEL_KEYS = {
    pressure: 'Pressure',
    flow: 'Flow',
    // groupTemperature intentionally omitted → falls back to trace.name '°C'
    weight: 'Weight'
};

function getLabelText(traceName, fallback) {
    const key = LABEL_KEYS[traceName];
    return key ? getTranslation(key) : fallback;
}

// Define colors for step markers
const STEP_MARKER_COLORS = {
    dark: '#7f8bbb',
    light: '#7c7c7c'
};

const LIVE_X_DATA_FRACTION = 0.93;
const renderQueues = new WeakMap();
const renderGenerations = new WeakMap();
let latestMainRender = null;
let mainRenderDirty = false;
// The painted theme, not the stored one: index.html sets data-theme before the
// first frame, and it may come from Decaid's themeMode rather than a stored
// choice (see theme-policy.js). setTheme() keeps this in step afterwards.
// Optional chaining: the node tests stub a bare `document` with no
// documentElement, and this runs at module load.
let currentTheme = document.documentElement?.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';

async function drawECharts({ element, traces, layout, mode, generation }) {
    if (!element.isConnected || renderGenerations.get(element) !== generation) return;
    const echarts = await loadECharts();
    if (!element.isConnected || renderGenerations.get(element) !== generation) return;
    renderChart(echarts, element, traces, layout, mode);
}

function renderECharts(element, traces, layout, mode = 'full') {
    let enqueue = renderQueues.get(element);
    if (!enqueue) {
        renderGenerations.set(element, (renderGenerations.get(element) || 0) + 1);
        enqueue = createLatestTaskRunner(drawECharts, (error) => {
            logger.error('Chart render failed:', error);
        });
        renderQueues.set(element, enqueue);
    }
    enqueue({ element, traces, layout, mode, generation: renderGenerations.get(element) });
}

async function disposeECharts(element) {
    const generation = (renderGenerations.get(element) || 0) + 1;
    renderGenerations.set(element, generation);
    const enqueue = renderQueues.get(element);
    renderQueues.delete(element);
    await enqueue?.dispose();
    if (renderGenerations.get(element) !== generation) return;
    try {
        destroyChart(element);
    } finally {
        renderGenerations.delete(element);
    }
}

function renderMain(traces, layout, mode = 'full') {
    latestMainRender = { traces, layout, mode };
    if (expandedOpen) {
        mainRenderDirty = true;
        return;
    }
    const element = getChartElement();
    if (!element || element.offsetParent === null) {
        mainRenderDirty = true;
        return;
    }
    renderECharts(element, traces, layout, mode);
    mainRenderDirty = false;
}

function flushMainRender() {
    if (mainRenderDirty && latestMainRender && !expandedOpen) {
        renderMain(latestMainRender.traces, latestMainRender.layout, latestMainRender.mode);
    }
}

function getChartElement() {
    const mainPage = document.getElementById('main-page');
    if (mainPage?.style.display === 'none') {
        return document.getElementById('subpage-host')?.querySelector('#plotly-chart') ?? null;
    }
    return mainPage?.querySelector('#plotly-chart') ?? null;
}

// profile_selector.html (and other subpages) carry their own #plotly-chart
// with the same id, so it stays visible (has an offsetParent) even while the
// main page's own chart is hidden behind it. Anything that repaints from the
// shared chartTraces/layout globals -- which only ever hold the main page's
// shot data -- must check THIS, not element.offsetParent, before repainting,
// or it clobbers whatever the subpage (e.g. a profile preview) just drew.
function isMainChartActive() {
    return document.getElementById('main-page')?.style.display !== 'none';
}
let currentSubstate = 'idle';
let previousSubstateForShape = 'idle'; // To track step changes for vertical lines
let lastWeight = 0;
let lastTime = 0;
const SMOOTHING_FACTOR = 0.1;
let smoothedWeightChange = 0;
// Previous target values, so at a step boundary we can anchor the old value at
// the new time and render a vertical jump (e.g. pressure→flow swap) instead of a
// diagonal — without stair-stepping smooth in-step ramps. null = no prior frame.
let lastTargetPressureY = null;
let lastTargetFlowY = null;

// Base chart data with light mode defaults
const baseChartData = {
    pressure: {
        x: [],
        y: [],
        name: 'Pressure',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#17c29a' },
        hoverinfo: 'name'
    },
    flow: {
        x: [],
        y: [],
        name: 'Flow',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#0358cf' },
        hoverinfo: 'name'
    },
    targetPressure: {
        x: [],
        y: [],
        name: 'Target Pressure',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#A0E0D1', dash: 'dot' },
        hoverinfo: 'name'
    },
    targetFlow: {
        x: [],
        y: [],
        name: 'Target Flow',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#BED9FF', dash: 'dot' },
        hoverinfo: 'name'
    },
    groupTemperature: {
        x: [],
        y: [],
        name: '°C',
        type: 'scatter',
        mode: 'lines',
        line: {color: '#ff97a1'},
        hoverinfo: 'name'
    },
    targetTemperature: {
        x: [],
        y: [],
        name: 'Target °C',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#FFD1D5', dash: 'dot' },
        hoverinfo: 'name'
    },
    weight: {
        x: [],
        y: [],
        name: 'Weight',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#E9D3C3' }, // light mode
        hoverinfo: 'name'
    }
};

// Create chartData with initial values
const chartData = JSON.parse(JSON.stringify(baseChartData));
const chartTraces = Object.values(chartData);

// ============================================================================
// Expanded (full-screen) chart -- the TCL skin's "zoomed" page.
// Tapping the main chart puts #main-page in a `chart-zoomed` layout mode (header
// stays, the dashboard and the machine-button column go, the chart grows to the
// full width and down to the bottom of the screen); tapping it again, or Escape,
// leaves it. ONE plot, one
// y axis [0, 14]: pressure / flow / weight flow in their own units, temperature
// at /10 (as on the main chart). No legend; each live line carries a label at
// its own right-hand end. Fed from the same live frames as the main chart, plus
// a rebuild from chartData when a historical shot is loaded.
// ============================================================================
let expandedOpen = false;      // zoomed layout currently active
let expandedMixTemp = { x: [], y: [] };
let expandedTargetMixTemp = { x: [], y: [] };

const baseLayout = {
    // Transparent, not a color: this layout is shared by the main page's shot
    // chart and the profile selector's preview, and those sit on different
    // grounds (--profileselectorbg vs the main page's own). The old #0d0e14
    // was neither, so the plot read as a near-black hole punched in the panel.
    plot_bgcolor: 'transparent',
    paper_bgcolor: 'transparent',
    font: { color: '#606579', size: 20 },
    shapes: [], // Initialize shapes array for vertical lines
    xaxis: {
        gridcolor: '#1E202B',
        linecolor: '#606579',
        tickcolor: '#606579',
        dtick: 1,
        fixedrange: true
    },
    yaxis: {
        gridcolor: '#1E202B',
        linecolor: '#606579',
        tickcolor: '#606579',
        range: [0, 10],
        dtick: 1,
        fixedrange: true
    },
    autosize: true,
    margin: {
        autoexpand: true,
        l: 88,
        r: 45,
        t: 38,
        b: 72,
        pad: 0
    },
    showlegend: false,
};

const lightLayout = {
    ...baseLayout,
    plot_bgcolor: 'white',
    paper_bgcolor: 'white',
    font: { color: '#959595', size: 20 },
    xaxis: {
        ...baseLayout.xaxis,
        gridcolor: '#E8E8E8',
        linecolor: '#959595',
        tickcolor: '#959595'
    },
    yaxis: {
        ...baseLayout.yaxis,
        gridcolor: '#E8E8E8',
        linecolor: '#959595',
        tickcolor: '#959595'
    }
};

const darkLayout = { ...baseLayout };

// Profile selector preview only (plotProfile); l/t/b differ from baseLayout, r is shared.
const PROFILE_PREVIEW_MARGIN = { l: 99, t: 39, b: 58 };

const LABEL_FONT_SIZE = 16;
const LABEL_FONT_CSS = `${LABEL_FONT_SIZE}px Inter, sans-serif`;
const LABEL_X_GAP = 6;     // px between line end and label text
const LABEL_X_PAD = 10;    // px breathing room past the widest label

let _measureCanvasCtx = null;
const measuredLabelWidths = new Map();
function measureTextWidth(text) {
    if (measuredLabelWidths.has(text)) return measuredLabelWidths.get(text);
    if (!_measureCanvasCtx) {
        const canvas = document.createElement('canvas');
        _measureCanvasCtx = canvas.getContext('2d');
    }
    _measureCanvasCtx.font = LABEL_FONT_CSS;
    const width = _measureCanvasCtx.measureText(text).width;
    measuredLabelWidths.set(text, width);
    return width;
}

// Plot pixel width (between left and right margin). Falls back to a sensible
// default when the chart element is hidden or hasn't been measured yet —
// returning a tiny value here would blow up `rangeMaxForLabels`.
const DEFAULT_PLOT_PX_WIDTH = 1307; // baseline 1440 chart - margin.l(88) - margin.r(45)
let observedChartSize = { width: 0, height: 0 };
function getPlotPixelWidth() {
    const usable = observedChartSize.width - 133; // baseLayout margin.l + margin.r
    return usable > 200 ? usable : DEFAULT_PLOT_PX_WIDTH;
}

const DEFAULT_PLOT_PX_HEIGHT = 533; // baseline 643 chart - margin.t(38) - margin.b(72)
function getPlotPixelHeight() {
    const usable = observedChartSize.height - 110; // baseLayout margin.t + margin.b
    return usable > 100 ? usable : DEFAULT_PLOT_PX_HEIGHT;
}

const MIN_LABEL_SEP_PX = LABEL_FONT_SIZE + 2; // minimum vertical gap between label centers
const BOTTOM_EDGE_PAD_PX = 8;

// Y-axis is fixed [0, 10]. Returns label's natural pixel offset from plot top.
function dataYToPixelY(y, plotPxHeight) {
    return (10 - y) / 10 * plotPxHeight;
}

// Push labels apart vertically when they collide. Mutates `annotations` by
// setting `yshift` (negative px = moved DOWN from the trace endpoint).
function applyLabelCollisionAvoidance(annotations) {
    if (annotations.length < 2) return;
    const plotPxH = getPlotPixelHeight();
    const maxPxY = plotPxH - BOTTOM_EDGE_PAD_PX;

    const items = annotations.map(a => ({
        annotation: a,
        naturalPxY: dataYToPixelY(a.y, plotPxH)
    }));
    items.sort((a, b) => a.naturalPxY - b.naturalPxY); // top → bottom

    const positions = separateLabelPositions(
        items.map(item => item.naturalPxY),
        MIN_LABEL_SEP_PX,
        maxPxY
    );
    for (let i = 0; i < items.length; i++) {
        const shiftPx = positions[i] - items[i].naturalPxY;
        if (shiftPx !== 0) items[i].annotation.yshift = -shiftPx;
    }
}

// Given the data's x-max, return the range max that leaves room for the widest
// (translated) label INSIDE the plot area. Solved from
//   range = dataMax + labelPx * (range - rangeMin) / plotPxWidth
function rangeMaxForLabels(dataMax, rangeMin = 0) {
    let maxLabelPx = 0;
    for (const traceName in chartData) {
        if (traceName === 'targetPressure' || traceName === 'targetFlow' || traceName === 'targetTemperature') continue;
        const trace = chartData[traceName];
        if (trace.x.length === 0) continue;
        const w = measureTextWidth(getLabelText(traceName, trace.name));
        if (w > maxLabelPx) maxLabelPx = w;
    }
    if (maxLabelPx === 0) return dataMax;
    const padPx = maxLabelPx + LABEL_X_GAP + LABEL_X_PAD;
    const plotPxWidth = getPlotPixelWidth();
    const factor = Math.max(0.05, 1 - padPx / plotPxWidth);
    return rangeMin + (dataMax - rangeMin) / factor;
}

function getAnnotations() {
    const annotations = [];

    for (const traceName in chartData) {
        if (traceName === 'targetPressure' || traceName === 'targetFlow' || traceName === 'targetTemperature') continue;
        const trace = chartData[traceName];
        if (trace.x.length === 0) continue;

        annotations.push({
            x: trace.x[trace.x.length - 1],
            y: trace.y[trace.y.length - 1],
            xref: 'x',
            yref: 'y',
            text: getLabelText(traceName, trace.name),
            showarrow: false,
            xanchor: 'left',
            yanchor: 'middle',
            xshift: LABEL_X_GAP,
            font: {
                // The line's own color, always: a per-theme override table
                // here only ever drifted from the trace it labels.
                color: trace.line.color,
                size: LABEL_FONT_SIZE
            }
        });
    }

    applyLabelCollisionAvoidance(annotations);
    return annotations;
}

// Apply current labels + restore default right margin. Use before
// No labels while a shot is live — only once
// it's done (see isLiveShot below).
function applyLabelLayout(layout) {
    layout.annotations = isLiveShot ? [] : getAnnotations();
    layout.margin = { ...(layout.margin || {}), r: 45 };
}

function applyFinalXRange(layout) {
    let dataMax = 0;
    for (const traceName in chartData) {
        if (traceName === 'targetPressure' || traceName === 'targetFlow' || traceName === 'targetTemperature') continue;
        const trace = chartData[traceName];
        const lastX = trace.x[trace.x.length - 1];
        if (lastX > dataMax) dataMax = lastX;
    }
    if (dataMax === 0) {
        const { range: _range, ...xaxis } = layout.xaxis;
        layout.xaxis = { ...xaxis, autorange: true };
        return;
    }
    layout.xaxis = { ...layout.xaxis, range: [0, rangeMaxForLabels(dataMax)], autorange: false };
}

// True from shot start until finalizeLiveChart() runs at shot end — labels
// are suppressed entirely while true so a live shot shows no trace-end text.
let isLiveShot = false;

// Call when a shot finishes to reveal the trace-end labels on the chart that
// was just live.
// `redraw: false` ends the live shot without painting: the user is reviewing a
// past shot, so chartData holds THAT shot and a render here would relabel it as
// the one that just finished.
export function finalizeLiveChart(redraw = true) {
    cancelChartFlush();
    liveRenderDirty = false;
    isLiveShot = false;
    if (!redraw) return;
    const theme = currentTheme;
    const layout = theme === 'dark' ? darkLayout : lightLayout;
    applyLabelLayout(layout);
    applyFinalXRange(layout);
    renderMain(chartTraces, layout);
}

// Re-measure labels and refresh annotations + x-range so labels stay inside
// the plot area after the chart width changes (e.g. GHC column toggling).
export function refreshLabelMargin() {
    const element = getChartElement();
    if (!element || !hasChart(element)) return;
    // Hidden behind another page (e.g. settings, profile selector) -- skip.
    // offsetParent alone doesn't catch this: a subpage's own #plotly-chart is
    // visible too, so it'd pass that check and get clobbered with the main
    // page's stale chartTraces/layout. A hidden/foreign-page layout refresh
    // is non-cheap and has zero visible effect there, and every
    // streamline:languagechange fires this unconditionally regardless of
    // which page is actually showing.
    if ((element.offsetParent === null || !isMainChartActive()) && !expandedOpen) return;

    const theme = currentTheme;
    const layout = theme === 'dark' ? darkLayout : lightLayout;
    applyLabelLayout(layout);
    applyFinalXRange(layout);
    renderMain(chartTraces, layout);
}

// Helper function to add vertical lines for substate changes and annotations
function addStepMarker(layout, time, theme, stepName = '') {
    if (!layout.shapes) {
        layout.shapes = [];
    }
    layout.shapes.push({
        type: 'line',
        x0: time,
        x1: time,
        y0: 0,
        y1: 1,
        yref: 'paper',
        line: {
            color: theme === 'dark' ? STEP_MARKER_COLORS.dark : STEP_MARKER_COLORS.light, // ::state_change_color from skin.tcl
            width: 2,
            dash: 'longdash' // ::state_change_dashes from skin.tcl is dot equivalent
        }
    });

   
}

// Global variable to store the current profile for real-time step change detection
let currentProfile = null;
let liveProfileFrame = -1; // Track current profileFrame for live data
// let currentStepIndex = 0; // No longer needed for this logic
// let stepExitDetected = false; // No longer needed for this logic

let pendingTime = 0;
let redrawTimer = 0;
let redrawFrame = 0;
let lastRedrawAt = 0;
let observeChartFrame = createChartCadence();
let chartRedrawInterval = DEFAULT_CHART_INTERVAL_MS;
let liveRenderDirty = false;

function dtickForTime(time) {
    if (time < 15) return 1;
    if (time < 60) return 5;
    if (time < 100) return 20;
    return 30;
}

function liveXRange(time) {
    return time > 0 ? [0, time / LIVE_X_DATA_FRACTION] : [-1, 1];
}

function flushChart() {
    if (!hasVisibleChart()) {
        liveRenderDirty = true;
        return;
    }
    lastRedrawAt = performance.now();

    const theme = currentTheme;
    const dtickValue = dtickForTime(pendingTime);
    const layout = theme === 'dark' ? darkLayout : lightLayout;
    isLiveShot = true;
    applyLabelLayout(layout);
    const { range: _range, ...liveXAxis } = layout.xaxis;
    layout.xaxis = {
        ...liveXAxis,
        range: liveXRange(pendingTime),
        autorange: false,
        dtick: dtickValue
    };
    measure('chartFlush', () => renderMain(chartTraces, layout, 'live'));
    if (expandedOpen) measure('chartFlushExpanded', () => renderExpandedCharts('live'));
    liveRenderDirty = false;
}

// scheduleChartFlush() asks this on EVERY frame, and one part of the answer --
// the offsetParent read -- forces a layout, on a document whose chart data was
// just mutated. Measured 2026-11-11: 0.74 ms of updateChart's 0.82 ms in Chrome,
// and updateChart is 62% of the frame on a BLE tablet.
//
// So only that part is cached. visibilityState and the main-page display are
// plain property reads that force nothing, and leaving them live is what keeps
// the subpage trap below honest even if an invalidation is ever missed.
let visibleChartCache = null;

export function invalidateVisibleChart() {
    visibleChartCache = null;
}

function hasVisibleChart() {
    if (document.visibilityState === 'hidden') return false;
    if (expandedOpen) return true;
    // Same trap as refreshLabelMargin: a subpage (profile selector, etc.) has
    // its own visible #plotly-chart, so offsetParent alone can't tell it's
    // not the main page's live chart -- without this, a live shot update
    // would paint over whatever that subpage is currently showing.
    if (!isMainChartActive()) return false;
    if (visibleChartCache === null) {
        const element = getChartElement();
        visibleChartCache = Boolean(element && element.offsetParent !== null);
    }
    return visibleChartCache;
}

function cancelChartFlush() {
    if (redrawTimer) clearTimeout(redrawTimer);
    if (redrawFrame) cancelAnimationFrame(redrawFrame);
    redrawTimer = 0;
    redrawFrame = 0;
}

function scheduleChartFlush() {
    if (!hasVisibleChart()) {
        liveRenderDirty = true;
        return;
    }
    if (redrawTimer || redrawFrame) return;
    redrawTimer = setTimeout(() => {
        redrawTimer = 0;
        redrawFrame = requestAnimationFrame(() => {
            redrawFrame = 0;
            flushChart();
        });
    }, Math.max(0, chartRedrawInterval - (performance.now() - lastRedrawAt)));
}

function flushDeferredChart() {
    if (liveRenderDirty) scheduleChartFlush();
    else flushMainRender();
}

// ---- Expanded (full-screen) charts -----------------------------------------

function resetExpandedData() {
    expandedMixTemp = { x: [], y: [] };
    expandedTargetMixTemp = { x: [], y: [] };
}

function pushExpandedFrame(time, data) {
    if (Number.isFinite(data.mixTemperature)) {
        expandedMixTemp.x.push(time);
        expandedMixTemp.y.push(data.mixTemperature / 10);
    }
    if (Number.isFinite(data.targetMixTemperature) && data.targetMixTemperature > 0) {
        expandedTargetMixTemp.x.push(time);
        expandedTargetMixTemp.y.push(data.targetMixTemperature / 10);
    }
}

function rebuildExpandedFromChartData(mixSeries = null, mixTargetSeries = null) {
    resetExpandedData();
    if (mixSeries) expandedMixTemp = { x: mixSeries.x.slice(), y: mixSeries.y.map(value => value / 10) };
    if (mixTargetSeries) expandedTargetMixTemp = { x: mixTargetSeries.x.slice(), y: mixTargetSeries.y.map(value => value / 10) };
    if (expandedOpen) renderExpandedCharts();
}

// Colours, grid and axis tokens of the TCL zoomed page (skin.tcl).
function expandedAxisColors(theme) {
    const dark = theme === 'dark';
    return {
        paper: 'transparent',
        grid: dark ? '#212227' : '#E0E0E0',
        line: dark ? '#606579' : '#959595',
        font: dark ? '#606579' : '#959595',
    };
}

// TCL dash patterns x0.75 and line widths x0.75 (skin.tcl design space is 2560 wide).
const ZOOM_GOAL_DASH = [6, 6];
const ZOOM_THIN_DASH = [12, 12];
const ZOOM_MIX_COLOR = '#d9822b';
const ZOOM_MIX_TARGET_COLOR = '#e8b480';
const ZOOM_PLOT_MARGIN = { l: 70, r: 24, t: 15, b: 52 };

function expandedShapes(theme) {
    return ((theme === 'dark' ? darkLayout : lightLayout).shapes || []).map(shape => ({
        ...shape,
        line: { ...shape.line, width: 1.5, dash: ZOOM_THIN_DASH }
    }));
}

function expandedPlotPxHeight() {
    const usable = observedChartSize.height - ZOOM_PLOT_MARGIN.t - ZOOM_PLOT_MARGIN.b;
    return usable > 100 ? usable : 700;
}

function expandedPlotPxWidth() {
    const usable = observedChartSize.width - ZOOM_PLOT_MARGIN.l - ZOOM_PLOT_MARGIN.r;
    return usable > 200 ? usable : 1500;
}

// Traces keep a stable order: top-axis lines, then temperatures; the optional
// mix-target trace is always last so appearing mid-shot only appends.
function expandedTraces() {
    const line = (key, width, dash) => ({ color: chartData[key].line.color, width, ...(dash ? { dash } : {}) });
    const traces = [
        { ...chartData.pressure, name: getTranslation('Pressure'), line: line('pressure', 4.5), hoverinfo: 'skip' },
        { ...chartData.flow, name: getTranslation('Flow'), line: line('flow', 4.5), hoverinfo: 'skip' },
        { ...chartData.weight, name: getTranslation('Weight'), line: line('weight', 4.5), hoverinfo: 'skip' },
        { ...chartData.targetPressure, name: getTranslation('Target Pressure'), line: line('targetPressure', 3, ZOOM_GOAL_DASH), hoverinfo: 'skip' },
        { ...chartData.targetFlow, name: getTranslation('Target Flow'), line: line('targetFlow', 3, ZOOM_GOAL_DASH), hoverinfo: 'skip' },
        { ...chartData.groupTemperature, name: '°C', line: line('groupTemperature', 3), hoverinfo: 'skip' },
        // Water and Mix Target have no counterpart in the style guide's graph
        // tokens, so they keep their own literals in both themes.
        { ...expandedMixTemp, name: `${getTranslation('Water')} °C`, type: 'scatter', mode: 'lines', line: { color: ZOOM_MIX_COLOR, width: 3 }, hoverinfo: 'skip' },
        { ...chartData.targetTemperature, name: `${getTranslation('Target')} °C`, line: line('targetTemperature', 1.5, ZOOM_THIN_DASH), hoverinfo: 'skip' }
    ];
    if (expandedTargetMixTemp.y.length) {
        traces.push({
            ...expandedTargetMixTemp, name: `${getTranslation('Water')} ${getTranslation('Target')} °C`, type: 'scatter', mode: 'lines',
            line: { color: ZOOM_MIX_TARGET_COLOR, width: 1.5, dash: ZOOM_THIN_DASH }, hoverinfo: 'skip'
        });
    }
    return traces;
}

// Indices (into expandedTraces()) of the lines that carry an end label; goals
// do not, as on the TCL page.
const ZOOM_LABELLED = [0, 1, 2, 5, 6];

function expandedAnnotations(traces) {
    const labelled = ZOOM_LABELLED.map(i => traces[i]).filter(trace => trace.x.length);
    const lastYs = labelled.map(trace => trace.y[trace.y.length - 1]);
    const shifts = computeLabelShifts(lastYs, ZOOM_Y_MAX, expandedPlotPxHeight(), MIN_LABEL_SEP_PX, BOTTOM_EDGE_PAD_PX);
    return labelled.map((trace, i) => ({
        series: trace.name,
        x: trace.x[trace.x.length - 1],
        y: lastYs[i],
        text: trace.name,
        yshift: shifts[i],
        xshift: LABEL_X_GAP,
        font: { color: trace.line.color, size: LABEL_FONT_SIZE }
    }));
}

function expandedLayout(theme, traces, xRange) {
    const c = expandedAxisColors(theme);
    return {
        paper_bgcolor: c.paper,
        plot_bgcolor: c.paper,
        font: { color: c.font, size: 18 },
        margin: { ...ZOOM_PLOT_MARGIN, pad: 0 },
        xaxis: {
            gridcolor: c.grid, linecolor: c.line, tickcolor: c.line,
            fixedrange: true, range: xRange, autorange: !xRange, zeroline: false,
            title: { text: 'seconds', font: { size: 15 } }
        },
        yaxis: {
            gridcolor: c.grid, linecolor: c.line, tickcolor: c.line,
            fixedrange: true, range: [0, ZOOM_Y_MAX], dtick: 1, zeroline: false
        },
        shapes: expandedShapes(theme),
        annotations: expandedAnnotations(traces),
        showlegend: false,
        autosize: true
    };
}

// Full renders (first paint, history, theme/language) get a data-fitted x range
// with room for the end labels; live frames use the same 93% fraction as the
// main chart so the range does not jump per frame.
function expandedXRange(mode, traces) {
    if (mode === 'live') return liveXRange(pendingTime);
    let dataMax = 0;
    let labelPx = 0;
    for (const i of ZOOM_LABELLED) {
        const trace = traces[i];
        if (!trace.x.length) continue;
        dataMax = Math.max(dataMax, trace.x[trace.x.length - 1]);
        labelPx = Math.max(labelPx, measureTextWidth(trace.name));
    }
    if (!dataMax) return undefined;
    return [0, rangeMaxForLabelRoom(dataMax, expandedPlotPxWidth(), labelPx + LABEL_X_GAP + LABEL_X_PAD)];
}

function renderExpandedCharts(mode = 'full') {
    if (!expandedOpen) return;
    const element = document.getElementById('expanded-chart');
    if (!element) return;
    const traces = expandedTraces();
    const layout = expandedLayout(currentTheme, traces, expandedXRange(mode, traces));
    renderECharts(element, traces, layout, mode);
}

function mainPageEl() { return document.getElementById('main-page'); }

export function isExpandedChartOpen() { return expandedOpen; }

export function openExpandedChart() {
    const page = mainPageEl();
    if (!page || expandedOpen) return;
    expandedOpen = true;
    invalidateVisibleChart();
    page.classList.add('chart-zoomed');
    // The zoomed layout hides the dial-in sidebar to win the chart's width; mirror
    // its values into the strip above the chart, as the TCL zoomed page does.
    startZoomDialIn();
    // Plot after the browser has laid the containers out at real size.
    requestAnimationFrame(() => {
        if (!expandedOpen) return;
        const element = document.getElementById('expanded-chart');
        if (!element) return;
        observeChartElement(element);
        renderExpandedCharts();
        requestAnimationFrame(() => { if (expandedOpen) resizeChart(element); });
    });
}

function leaveExpandedLayout() {
    expandedOpen = false;
    invalidateVisibleChart();
    mainPageEl()?.classList.remove('chart-zoomed');
    stopZoomDialIn();
    const element = document.getElementById('expanded-chart');
    if (element) void disposeECharts(element).catch(error => logger.error('Chart cleanup failed:', error));
}

export function closeExpandedChart() {
    if (!expandedOpen) return;
    leaveExpandedLayout();
    const mainElement = getChartElement();
    if (mainElement) observeChartElement(mainElement);
    flushMainRender();
}

// The router hid the main page (profile browser, settings...): drop the zoomed
// layout without repainting the main chart into a foreign page. The repaint
// happens on streamline:mainpagevisible via the dirty flag.
function handleMainPageHidden() {
    // Before the early return: the cached answer has to drop whether or not the
    // expanded chart was open, or a live flush would paint over the subpage that
    // just replaced the main page.
    invalidateVisibleChart();
    if (!expandedOpen) return;
    leaveExpandedLayout();
    mainRenderDirty = true;
}

export function getCurrentProfile() { return currentProfile; }

export function setCurrentProfile(profile) {
    currentProfile = profile;
    resetProfileTracking(); // Encapsulate the reset logic
}

function resetProfileTracking() {
    liveProfileFrame = -1;
    // Reset any other tracking variables if needed
}

// Helper function to handle profile frame changes
function handleProfileFrameChange(currentFrame, time, profile, theme) {
    if (!profile || !profile.steps || currentFrame === undefined || currentFrame === null) {
        return false;
    }
    
    let stepMarkerAdded = false;
    
    // Handle first step detection (when starting a new shot)
    if (liveProfileFrame === -1) {
        // If first data has profileFrame > 0, draw markers for all skipped steps at time 0
        if (currentFrame > 0) {
            for (let i = 0; i < currentFrame && i < profile.steps.length; i++) {
                const stepName = profile.steps[i].name;
                const layout = theme === 'dark' ? darkLayout : lightLayout;
                addStepMarker(layout, 0, theme, stepName);
            }
        }
        // Draw marker for the current step at time 0 (shot start)
        // This ensures the first step marker is always at x=0, even if profileFrame
        // data arrives late (e.g., first data point doesn't have profileFrame set)
        const stepName = profile.steps[currentFrame].name;
        const layout = theme === 'dark' ? darkLayout : lightLayout;
        addStepMarker(layout, 0, theme, stepName);

        liveProfileFrame = currentFrame;
        stepMarkerAdded = true;
    } else if (currentFrame !== liveProfileFrame && currentFrame >= 0 && currentFrame < profile.steps.length) {
        // Normal step change during the shot
        const stepName = profile.steps[currentFrame].name;
        const layout = theme === 'dark' ? darkLayout : lightLayout;
        addStepMarker(layout, time, theme, stepName);
        liveProfileFrame = currentFrame;
        stepMarkerAdded = true;
    }
    
    return stepMarkerAdded;
}

export function updateChart(shotStartTime, data, weight, weightFlow = null, filterToPouring = true) {
    if (data && data.state && data.state.substate) {
        currentSubstate = data.state.substate;
    }

    const time = (new Date(data.timestamp) - shotStartTime) / 1000;
    const theme = currentTheme;
    let stepMarkerAdded = false;

    // New logic: Add vertical line and annotation at the start of each step based on profileFrame
    if (currentProfile && currentProfile.steps && data.profileFrame !== undefined && data.profileFrame !== null) {
        // logger.debug(`updateChart: profileFrame=${data.profileFrame}, time=${time.toFixed(2)}s, liveProfileFrame=${liveProfileFrame}, substate=${data.state.substate}`);
        if (handleProfileFrameChange(data.profileFrame, time, currentProfile, theme)) {
            stepMarkerAdded = true;
            // logger.debug(`updateChart: step marker added at time=${time.toFixed(2)}s`);
        }
    }


    if (filterToPouring) {
        const espressoStates = ['preinfusion', 'pouring'];
        if (!espressoStates.includes(data.state.substate)) {
            return;
        }
    }
    chartRedrawInterval = observeChartFrame(performance.now());
    const pressureY = data.pressure;
    const flowY = data.flow;
    const targetPressureY = data.targetPressure;
    const targetFlowY = data.targetFlow;
    const groupTemperatureY = (data.groupTemperature / 100) * 10;

    // Prefer the server's smoothed weightFlow (g/s) from ScaleSnapshot. Fall back
    // to a local delta+EMA only when it's absent (older middleware / no scale frame).
    let weightY = 0;
    if (weightFlow !== null && weightFlow !== undefined) {
        weightY = weightFlow;
        smoothedWeightChange = weightFlow; // keep EMA seeded if we later fall back
    } else if (lastTime > 0 && time > lastTime) {
        const timeDiff = time - lastTime;
        const rawWeightChange = (weight - lastWeight) / timeDiff;
        smoothedWeightChange = (SMOOTHING_FACTOR * rawWeightChange) + (1 - SMOOTHING_FACTOR) * smoothedWeightChange;
        weightY = smoothedWeightChange;
    }
    lastWeight = weight;
    lastTime = time;

    // At a step boundary, anchor each target's PREVIOUS value at this x before the
    // new value is pushed below. That makes a pump-mode swap (pressure 8→0 / flow
    // 0→8) draw as a vertical step. Only fires on step changes, so smooth in-step
    // target ramps keep their diagonal. Step frames take the full-react flush path,
    // so writing to chartData here is enough — every flush draws from chartData.
    if (stepMarkerAdded && lastTargetPressureY !== null) {
        chartData.targetPressure.x.push(time);
        chartData.targetPressure.y.push(lastTargetPressureY);
        chartData.targetFlow.x.push(time);
        chartData.targetFlow.y.push(lastTargetFlowY);
    }

    chartData.pressure.x.push(time);
    chartData.pressure.y.push(pressureY);
    chartData.flow.x.push(time);
    chartData.flow.y.push(flowY);
    chartData.targetPressure.x.push(time);
    chartData.targetPressure.y.push(targetPressureY);
    chartData.targetFlow.x.push(time);
    chartData.targetFlow.y.push(targetFlowY);
    chartData.groupTemperature.x.push(time);
    chartData.groupTemperature.y.push(groupTemperatureY);
    if (Number.isFinite(data.targetGroupTemperature) && data.targetGroupTemperature > 0) {
        chartData.targetTemperature.x.push(time);
        chartData.targetTemperature.y.push(data.targetGroupTemperature / 10);
    }
    chartData.weight.x.push(time);
    chartData.weight.y.push(weightY);

    lastTargetPressureY = targetPressureY;
    lastTargetFlowY = targetFlowY;

    pendingTime = time;
    isLiveShot = true;
    // Mirror this frame into the expanded (full-screen) charts, in real units.
    pushExpandedFrame(time, data);
    // Its own label: scheduling reads offsetParent, which forces a layout on a
    // document whose chart was just mutated -- the cost fork#6 is about, and it
    // lands here rather than in the flush. Measured apart from the pushes above
    // so a tablet says which of the two the frame is spent in.
    measure('chSchedule', () => scheduleChartFlush());
}

// Reset all chart data/tracking/layout state without touching the renderer. Callers
// that redraw themselves right after (plotHistoricalShot) use this to avoid
// painting an empty chart just to overwrite it.
function resetChartState() {
    // Clear all chart data arrays
    for (const trace in chartData) {
        chartData[trace].x = [];
        chartData[trace].y = [];
    }

    // Reset all tracking variables
    lastWeight = 0;
    lastTime = 0;
    smoothedWeightChange = 0;
    lastTargetPressureY = null;
    lastTargetFlowY = null;
    previousSubstateForShape = 'idle';
    liveProfileFrame = -1;  // FIX: Reset profile frame tracking
    currentSubstate = 'idle';  // FIX: Reset substate

    // Cancel a queued flush so a stale draw from the previous shot can't land
    // on the freshly cleared chart.
    cancelChartFlush();
    lastRedrawAt = 0;
    observeChartFrame = createChartCadence();
    chartRedrawInterval = DEFAULT_CHART_INTERVAL_MS;
    liveRenderDirty = false;
    isLiveShot = false;
    resetExpandedData();

    // Clear shapes and annotations from BOTH layouts
    // This prevents issues when theme is switched between shots
    darkLayout.shapes = [];
    lightLayout.shapes = [];
    darkLayout.annotations = [];
    lightLayout.annotations = [];
}

export function clearChart() {
    resetChartState();

    const theme = currentTheme;
    const layout = theme === 'dark' ? darkLayout : lightLayout;

    const element = getChartElement();
    if (!element) {
        console.error('clearChart: chartElement not found in DOM');
        return;
    }
    applyLabelLayout(layout);
    layout.xaxis = { ...layout.xaxis, autorange: true };
    renderMain(chartTraces, layout);
    if (expandedOpen) renderExpandedCharts();
}

export function plotHistoricalShot(measurements, workflow = null) {
    if (!measurements || measurements.length === 0) {
        clearChart();
        return;
    }

    // Reset state only — we render once at the end, so skip clearChart's two
    // throwaway redraws of an empty chart.
    resetChartState();

    let shotStartTime = null;

    for (const dataPoint of measurements) {
        const machineData = dataPoint.machine;
        if (machineData && machineData.state && (machineData.state.substate === 'preinfusion' || machineData.state.substate === 'pouring' )) {
            shotStartTime = new Date(machineData.timestamp);
            break;
        }
    }

    if (!shotStartTime) {
        console.warn("plotHistoricalShot: Could not find a starting data point (preinfusion/pouring) to begin the chart at t=0.");
        const firstPoint = measurements.find(p => (p.machine && p.machine.timestamp) || (p.scale && p.scale.timestamp));
        if (firstPoint) {
            const machineTs = firstPoint.machine && new Date(firstPoint.machine.timestamp);
            const scaleTs = firstPoint.scale && new Date(firstPoint.scale.timestamp);
            shotStartTime = (machineTs && scaleTs) ? (machineTs < scaleTs ? machineTs : scaleTs) : (machineTs || scaleTs);
        } else {
            console.error("plotHistoricalShot: No timestamps found in any measurements.");
            return;
        }
    }

    let shotEndTime = null;
    for (let i = measurements.length - 1; i >= 0; i--) {
        const machineData = measurements[i].machine;
        if (machineData && machineData.state && (machineData.state.substate === 'preinfusion' || machineData.state.substate === 'pouring')) {
            shotEndTime = new Date(machineData.timestamp);
            break;
        }
    }

    const tempChartData = {
        pressure: { x: [], y: [] },
        flow: { x: [], y: [] },
        targetPressure: { x: [], y: [] },
        targetFlow: { x: [], y: [] },
        groupTemperature: { x: [], y: [] },
        targetTemperature: { x: [], y: [] },
        weight: { x: [], y: [] }
    };

    // A record from a machine that reports its own gravimetric flow persists it
    // on every machine frame (machine.weightFlow) -- the exact series the live
    // chart plotted. Source the GFlow trace from it so the post-shot repaint
    // matches the live trace; every other record keeps the scale-sourced chain.
    const useMachineGFlow = hasMachineGFlow(measurements);
    const resolveScaleFlow = createScaleFlowResolver(SMOOTHING_FACTOR);

    // Mix Temp + Mix Target for the EXPANDED overlay only (real °C, NOT
    // /10-scaled): the main chart deliberately has no mix traces, so these must
    // stay out of chartData/tempChartData (extendTraces index map [0..5] would
    // corrupt). Shots recorded before the field existed simply leave histMixTarget
    // empty, and the trace is then omitted.
    const histMix = { x: [], y: [] };
    const histMixTarget = { x: [], y: [] };

    let historicalCurrentProfileFrame = -1; // Track current profileFrame for historical data
    // Phase of the most recent machine frame, carried forward so SCALE frames get
    // gated the same way every other trace is. See historical-gflow.js.
    const phase = createPourPhaseTracker();
    let histLastTargetPressure = null;      // for the vertical-jump anchor at step boundaries
    let histLastTargetFlow = null;

    // If workflow is provided, use step exit conditions for vertical lines
    if (workflow && workflow.profile && workflow.profile.steps) {
        const steps = workflow.profile.steps;
        const theme = currentTheme;
        const layout = theme === 'dark' ? darkLayout : lightLayout;

        for (const dataPoint of measurements) {
            const machineData = dataPoint.machine;
            const scaleData = dataPoint.scale;

            if (machineData && machineData.state && machineData.state.substate) {
                const currentState = machineData.state.substate;
                const time = (new Date(machineData.timestamp) - shotStartTime) / 1000;

                // Only add data points during espresso phases
                if (phase.observe(currentState)) {
                    if (time >= 0) {
                        tempChartData.pressure.x.push(time);
                        tempChartData.pressure.y.push(machineData.pressure);
                        tempChartData.flow.x.push(time);
                        tempChartData.flow.y.push(machineData.flow);
                        // Step boundary: anchor previous target values at this x so a
                        // pump-mode swap renders as a vertical step (mirrors live chart).
                        if (machineData.profileFrame !== undefined && machineData.profileFrame !== null &&
                            machineData.profileFrame !== historicalCurrentProfileFrame && histLastTargetPressure !== null) {
                            tempChartData.targetPressure.x.push(time);
                            tempChartData.targetPressure.y.push(histLastTargetPressure);
                            tempChartData.targetFlow.x.push(time);
                            tempChartData.targetFlow.y.push(histLastTargetFlow);
                        }
                        tempChartData.targetPressure.x.push(time);
                        tempChartData.targetPressure.y.push(machineData.targetPressure);
                        tempChartData.targetFlow.x.push(time);
                        tempChartData.targetFlow.y.push(machineData.targetFlow);
                        histLastTargetPressure = machineData.targetPressure;
                        histLastTargetFlow = machineData.targetFlow;
                        tempChartData.groupTemperature.x.push(time);
                        tempChartData.groupTemperature.y.push((machineData.groupTemperature / 100) * 10);
                        tempChartData.targetTemperature.x.push(time);
                        tempChartData.targetTemperature.y.push((machineData.targetGroupTemperature / 100) * 10);
                        // GFlow from the machine frames: same source, same
                        // timestamps/cadence, same pouring-only gating as live.
                        if (useMachineGFlow && typeof machineData.weightFlow === 'number' && isFinite(machineData.weightFlow)) {
                            tempChartData.weight.x.push(time);
                            tempChartData.weight.y.push(machineData.weightFlow);
                        }
                        if (typeof machineData.mixTemperature === 'number' && isFinite(machineData.mixTemperature)) {
                            histMix.x.push(time); histMix.y.push(machineData.mixTemperature); // real °C
                        }
                        // >0 gate mirrors the live path: a reported 0 °C target is
                        // "no target", not a real setpoint, and would drag the band down.
                        if (typeof machineData.targetMixTemperature === 'number' && machineData.targetMixTemperature > 0) {
                            histMixTarget.x.push(time); histMixTarget.y.push(machineData.targetMixTemperature); // real °C
                        }
                    }

                    // New logic: Add vertical line and annotation at the start of each step based on profileFrame
                    if (machineData.profileFrame !== undefined && machineData.profileFrame !== null &&
                        machineData.profileFrame !== historicalCurrentProfileFrame &&
                        machineData.profileFrame >= 0 && machineData.profileFrame < steps.length) {
                        historicalCurrentProfileFrame = machineData.profileFrame;
                        const stepName = steps[machineData.profileFrame].name;
                        addStepMarker(layout, time, theme, stepName);
                    }
                }
            }


            // phase.inPour: this branch sits outside the substate check every
            // other trace obeys, so without it the scale-sourced GFlow line was
            // drawn past where pressure and flow stop — and, on a record whose
            // machine frames carry no substate at all, drawn alone across the
            // whole record (shotEndTime is null there, so the bound below never
            // applies either). The live path and the machine-sourced GFlow above
            // are both pouring-only; this was the one source that disagreed.
            if (phase.inPour && !useMachineGFlow && scaleData && scaleData.weight) {
                const scaleTimestamp = new Date(scaleData.timestamp);
                if (shotEndTime && scaleTimestamp > shotEndTime) {
                    continue;
                }
                const time = (scaleTimestamp - shotStartTime) / 1000;
                if (time >= 0) {
                    // Prefer the stored server weightFlow (g/s); fall back to a local
                    // delta+EMA for older records that don't carry it.
                    tempChartData.weight.x.push(time);
                    tempChartData.weight.y.push(resolveScaleFlow(scaleData, time));
                }
            }
        }
    } else {
        // Fallback to original behavior if no workflow is provided
        // But only add data points, no vertical lines for substate changes
        for (const dataPoint of measurements) {
            const machineData = dataPoint.machine;
            const scaleData = dataPoint.scale;

            // Process machine data
            if (machineData && machineData.state && machineData.state.substate) {
                const currentState = machineData.state.substate;

                // Only add data points during espresso phases
                if (phase.observe(currentState)) {
                    const time = (new Date(machineData.timestamp) - shotStartTime) / 1000;
                    if (time >= 0) {
                        tempChartData.pressure.x.push(time);
                        tempChartData.pressure.y.push(machineData.pressure);
                        tempChartData.flow.x.push(time);
                        tempChartData.flow.y.push(machineData.flow);
                        tempChartData.targetPressure.x.push(time);
                        tempChartData.targetPressure.y.push(machineData.targetPressure);
                        tempChartData.targetFlow.x.push(time);
                        tempChartData.targetFlow.y.push(machineData.targetFlow);
                        tempChartData.groupTemperature.x.push(time);
                        tempChartData.groupTemperature.y.push((machineData.groupTemperature / 100) * 10);
                        tempChartData.targetTemperature.x.push(time);
                        tempChartData.targetTemperature.y.push((machineData.targetGroupTemperature / 100) * 10);
                        // GFlow from the machine frames: same source, same
                        // timestamps/cadence, same pouring-only gating as live.
                        if (useMachineGFlow && typeof machineData.weightFlow === 'number' && isFinite(machineData.weightFlow)) {
                            tempChartData.weight.x.push(time);
                            tempChartData.weight.y.push(machineData.weightFlow);
                        }
                        if (typeof machineData.mixTemperature === 'number' && isFinite(machineData.mixTemperature)) {
                            histMix.x.push(time); histMix.y.push(machineData.mixTemperature); // real °C
                        }
                        // >0 gate mirrors the live path: a reported 0 °C target is
                        // "no target", not a real setpoint, and would drag the band down.
                        if (typeof machineData.targetMixTemperature === 'number' && machineData.targetMixTemperature > 0) {
                            histMixTarget.x.push(time); histMixTarget.y.push(machineData.targetMixTemperature); // real °C
                        }
                    }
                }
            }

            // Pouring-gated for the same reason as the loop above.
            if (phase.inPour && !useMachineGFlow && scaleData && scaleData.weight) {
                const scaleTimestamp = new Date(scaleData.timestamp);
                if (shotEndTime && scaleTimestamp > shotEndTime) {
                    continue;
                }
                const time = (scaleTimestamp - shotStartTime) / 1000;
                if (time >= 0) {
                    // Prefer the stored server weightFlow (g/s); fall back to a local
                    // delta+EMA for older records that don't carry it.
                    tempChartData.weight.x.push(time);
                    tempChartData.weight.y.push(resolveScaleFlow(scaleData, time));
                }
            }
        }
    }

    Object.keys(tempChartData).forEach(key => {
        if(chartData[key]) {
            chartData[key].x = tempChartData[key].x;
            chartData[key].y = tempChartData[key].y;
        }
    });
    // x arrays are built in time order, so the last element is the max — no
    // need to spread the whole array through Math.max.
    // Mirror the loaded shot into the expanded (full-screen) charts too.
    rebuildExpandedFromChartData(histMix, histMixTarget);
    let maxTime = 0;
    for (const traceName in tempChartData) {
        const x = tempChartData[traceName].x;
        if (x.length > 0 && x[x.length - 1] > maxTime) {
            maxTime = x[x.length - 1];
        }
    }
    let dtickValue;
    if (maxTime < 10) {
        dtickValue = 1;
    } else if (maxTime < 60) {
        dtickValue = 5;
    } else if (maxTime < 100) {
        dtickValue = 20;
    } else {
        dtickValue = 30;
    }

    const theme = currentTheme;
    const layout = theme === 'dark' ? darkLayout : lightLayout;
    applyLabelLayout(layout);

    const element = getChartElement();
    if (!element) {
        console.error('plotHistoricalShot: chartElement not found in DOM');
        return;
    }
    if (maxTime > 0) {
        const rangeMax = rangeMaxForLabels(maxTime);
        layout.xaxis = {
            ...layout.xaxis,
            range: [0, rangeMax],
            autorange: false,
            dtick: dtickValue
        };
    } else {
        layout.xaxis = { ...layout.xaxis, autorange: true, dtick: dtickValue };
    }
    renderMain(chartTraces, layout);
}

// Helper function to check if exit condition is met
function checkExitCondition(machineData, exitCondition) {
    if (!exitCondition || !machineData) return false;

    const { type, condition, value } = exitCondition;

    switch (type) {
        case 'pressure':
            if (condition === 'over') return machineData.pressure > value;
            if (condition === 'under') return machineData.pressure < value;
            break;
        case 'flow':
            if (condition === 'over') return machineData.flow > value;
            if (condition === 'under') return machineData.flow < value;
            break;
        case 'temperature':
            if (condition === 'over') return machineData.mixTemperature > value;
            if (condition === 'under') return machineData.mixTemperature < value;
            break;
        case 'weight':
            // Weight is in scale data, not machine data
            // This would need to be handled differently
            break;
        case 'time':
            // Time-based exits would be handled differently
            break;
        default:
            return false;
    }

    return false;
}

// The profile selector's preview. While a shot is being pulled the selector can still be
// opened, and chartData / the expanded-chart tracking / latestMainRender are the LIVE
// shot's: drawing the preview through them would replace the live points with the profile's
// target lines (and clearChart would wipe the shot), so on return the new frames would
// append to the preview. With a shot running the preview is drawn from scratch arrays and
// everything it touched is put back; otherwise the preview owns the shared state, which is
// how the dashboard chart ends up showing the profile just picked.
export function plotProfile(profile) {
    if (!isLiveShot) {
        drawProfilePreview(profile, false);
        return;
    }
    const liveArrays = {};
    for (const trace in chartData) liveArrays[trace] = { x: chartData[trace].x, y: chartData[trace].y };
    const priorRender = latestMainRender;
    const priorDirty = mainRenderDirty;
    try {
        drawProfilePreview(profile, true);
    } finally {
        for (const trace in chartData) {
            chartData[trace].x = liveArrays[trace].x;
            chartData[trace].y = liveArrays[trace].y;
        }
        latestMainRender = priorRender;
        mainRenderDirty = priorDirty;
    }
}

function drawProfilePreview(profile, isolated) {
    if (!profile || !profile.steps || profile.steps.length === 0) {
        if (!isolated) {
            clearChart();
            return;
        }
        for (const trace in chartData) {
            chartData[trace].x = [];
            chartData[trace].y = [];
        }
        const emptyLayout = JSON.parse(JSON.stringify(currentTheme === 'dark' ? darkLayout : lightLayout));
        emptyLayout.annotations = [];
        emptyLayout.shapes = [];
        emptyLayout.xaxis = { ...emptyLayout.xaxis, autorange: true };
        const element = getChartElement();
        if (element) renderMain(JSON.parse(JSON.stringify(chartTraces)), emptyLayout);
        return;
    }

    for (const trace in chartData) {
        chartData[trace].x = [];
        chartData[trace].y = [];
    }

    const tpX = chartData.targetPressure.x;
    const tpY = chartData.targetPressure.y;
    const tfX = chartData.targetFlow.x;
    const tfY = chartData.targetFlow.y;
    const tempX = chartData.groupTemperature.x;
    const tempY = chartData.groupTemperature.y;

    let currentTime = 0;
    // 'smooth' ramps from the channel's last value into the new target instead
    // of jumping there instantly; null means the channel was off (gap in the
    // line), so a ramp has nothing to ramp from and falls back to a jump.
    let prevPressure = 0;
    let prevFlow = 0;

    function rampDuration(duration) {
        return Math.min(duration, Math.min(3, Math.max(0.5, duration * 0.3)));
    }

    function pushChannelStep(xArr, yArr, isActive, target, prevVal, transition, nextTime, duration) {
        if (!isActive) {
            xArr.push(currentTime, nextTime);
            yArr.push(null, null);
            return null;
        }
        if (transition === 'smooth' && prevVal !== null && prevVal !== target) {
            const rampEnd = currentTime + rampDuration(duration);
            if (rampEnd < nextTime) {
                xArr.push(rampEnd, nextTime);
                yArr.push(target, target);
            } else {
                xArr.push(nextTime);
                yArr.push(target);
            }
        } else {
            xArr.push(currentTime, nextTime);
            yArr.push(target, target);
        }
        return target;
    }

    const initialTemp = (parseFloat(profile.steps[0].temperature || 0) / 100) * 10;
    tpX.push(0);
    tpY.push(0);
    tfX.push(0);
    tfY.push(0);
    tempX.push(0);
    tempY.push(initialTemp);

    // Where one step hands over to the next, for the vertical markers below.
    // The 0 and end-of-profile edges are the axis borders already, so only the
    // interior boundaries get a line.
    const stepBoundaries = [];

    for (const step of profile.steps) {
        const duration = parseFloat(step.seconds || 0);
        if (duration <= 0) continue;

        if (currentTime > 0) stepBoundaries.push(currentTime);
        const nextTime = currentTime + duration;
        const temp = (parseFloat(step.temperature || 0) / 100) * 10;
        const transition = step.transition || 'fast';

        const isPressure = step.pump === 'pressure';
        const isFlowStep = step.pump === 'flow';
        const pressureTarget = isPressure ? parseFloat(step.pressure || 0) : null;
        const flowTarget = isFlowStep ? parseFloat(step.flow || 0) : null;

        prevPressure = pushChannelStep(tpX, tpY, isPressure, pressureTarget, prevPressure, transition, nextTime, duration);
        prevFlow = pushChannelStep(tfX, tfY, isFlowStep, flowTarget, prevFlow, transition, nextTime, duration);

        tempX.push(currentTime, nextTime);
        tempY.push(temp, temp);

        currentTime = nextTime;
    }

    const theme = currentTheme;
    const layout = JSON.parse(JSON.stringify(theme === 'dark' ? darkLayout : lightLayout));
    layout.annotations = [];
    layout.shapes = []; // Clear shapes for profile plot
    // The selector's preview has its own margins (Figma 2662-1343 at 0.75:
    // plot 99px in from the left, 39px below the top, 58px above the bottom),
    // distinct from the live chart's baseLayout margins.
    layout.margin = { ...layout.margin, ...PROFILE_PREVIEW_MARGIN };
    // Axis text 20px in Figma at 0.75.
    layout.font = { ...layout.font, size: 15 };
    // Same dashed step markers the live chart draws (addStepMarker), so a
    // profile previewed in the selector is read the same way as one being
    // pulled.
    for (const boundary of stepBoundaries) {
        addStepMarker(layout, boundary, theme);
    }
    layout.xaxis.range = [0, currentTime];

    // Adaptive X-axis tick density based on profile duration
    let xDtick;
    if (currentTime < 60) {
        xDtick = 10;
    } else if (currentTime < 120) {
        xDtick = 15;
    } else if (currentTime < 180) {
        xDtick = 20;
    } else {
        xDtick = 30;
    }
    layout.xaxis.dtick = xDtick;

    // Sparser Y-axis ticks (0, 2, 4, 6, 8, 10) instead of every 1 unit
    layout.yaxis.dtick = 2;
    const plotData = JSON.parse(JSON.stringify(chartTraces));

    const targetPressureTrace = plotData.find(trace => trace.name === 'Target Pressure');
    if (targetPressureTrace) {
        targetPressureTrace.line.dash = 'solid';
        targetPressureTrace.line.width = 5;
        // The preview draws the target as the line itself, so it takes the
        // Ongoing token rather than the dotted Goal tint the live chart uses.
        targetPressureTrace.line.color = theme === 'dark' ? '#00B087' : '#17c29a';
    }

    const targetFlowTrace = plotData.find(trace => trace.name === 'Target Flow');
    if (targetFlowTrace) {
        targetFlowTrace.line.dash = 'solid';
        targetFlowTrace.line.width = 5;
        targetFlowTrace.line.color = '#0358cf'; // no dark Flow.Ongoing token exists
    }

    const groupTempTrace = plotData.find(trace => trace.name === '°C');
    if (groupTempTrace) {
        groupTempTrace.line.width = 5;
    }

    const element = getChartElement();
    if (!element) {
        console.error('plotProfile: chartElement not found in DOM');
        return;
    }
    if (!isolated) rebuildExpandedFromChartData();
    renderMain(plotData, layout);
}

// Swap every themed trace to its Dark Mode/Border/Graph.* token, or back to
// the Light Mode value baseChartData holds. Flow has no entry here: the style
// guide's dark frame defines Graph.Flow.Goal but no Graph.Flow.Ongoing, so the
// light #0358cf stands in until the design supplies one.
const DARK_TRACE_COLORS = {
    pressure: '#00B087',        // Graph.Pressure.Ongoing
    targetPressure: '#374D47',  // Graph.Pressure.Goal
    targetFlow: '#23416C',      // Graph.Flow.Goal
    groupTemperature: '#653F43',// Graph.Temp.Ongoing
    targetTemperature: '#3E3233',// Graph.Temp.Goal
    weight: '#695F57',          // Graph.Weight.Ongoing
};

function updateChartColors(theme) {
    const isDark = theme === 'dark';
    for (const [key, dark] of Object.entries(DARK_TRACE_COLORS)) {
        chartData[key].line.color = isDark ? dark : baseChartData[key].line.color;
    }
}

let chartWindowResizeTimeout = 0;
let chartElementResizeTimeout = 0;
let observedChartElement = null;
let chartResizeObserver = null;
let chartLifecycleBound = false;

function resizeChartElement(element) {
    if (!element || element.offsetParent === null || !element.clientHeight || !element.clientWidth) return;
    if (!resizeChart(element)) return;
    if (!expandedOpen) refreshLabelMargin();
}

function handleChartWindowResize() {
    invalidateVisibleChart();
    clearTimeout(chartWindowResizeTimeout);
    chartWindowResizeTimeout = setTimeout(() => resizeChartElement(getChartElement()), 100);
}

function handleChartElementResize(entries) {
    invalidateVisibleChart();
    const size = entries[0]?.contentRect;
    if (size) observedChartSize = { width: size.width, height: size.height };
    clearTimeout(chartElementResizeTimeout);
    chartElementResizeTimeout = setTimeout(() => resizeChartElement(observedChartElement), 100);
}

function handleChartStorage(event) {
    if (event.key === 'theme') setTheme(event.newValue || 'light');
}

function handleChartLanguageChange() {
    measuredLabelWidths.clear();
    refreshLabelMargin();
    if (expandedOpen) renderExpandedCharts();
}

// echarts-renderer.js reads the chartLineWidth setting fresh on every render,
// so an idle chart (no live updates in flight to pick it up naturally) needs
// one forced repaint to show a change made in Settings right away.
function handleChartLineWidthChange() {
    if (latestMainRender) renderMain(latestMainRender.traces, latestMainRender.layout, latestMainRender.mode);
    if (expandedOpen) renderExpandedCharts();
}

function handleChartVisibilityChange() {
    invalidateVisibleChart();
    if (document.visibilityState === 'visible') flushDeferredChart();
}

function handleMainPageVisible() {
    invalidateVisibleChart();
    const element = getChartElement();
    if (element) observeChartElement(element);
    flushDeferredChart();
}

function ensureChartLifecycle() {
    if (!chartLifecycleBound) {
        if (!window.ResizeObserver) window.addEventListener('resize', handleChartWindowResize);
        window.addEventListener('storage', handleChartStorage);
        document.addEventListener('streamline:languagechange', handleChartLanguageChange);
        document.addEventListener('streamline:chartlinewidthchange', handleChartLineWidthChange);
        document.addEventListener('streamline:mainpagevisible', handleMainPageVisible);
        document.addEventListener('streamline:mainpagehidden', handleMainPageHidden);
        document.addEventListener('visibilitychange', handleChartVisibilityChange);
        chartLifecycleBound = true;
    }
    if (!chartResizeObserver && window.ResizeObserver) {
        chartResizeObserver = new window.ResizeObserver(handleChartElementResize);
    }
}

function observeChartElement(element) {
    if (!chartResizeObserver || observedChartElement === element) return;
    if (observedChartElement) chartResizeObserver.unobserve(observedChartElement);
    observedChartElement = element;
    observedChartSize = { width: element.clientWidth, height: element.clientHeight };
    chartResizeObserver.observe(element);
}

export function initChart() {
    const element = getChartElement();
    if (!element) {
        console.error('initChart: chartElement is not found in the DOM');
        return;
    }

    currentTheme = document.documentElement?.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const theme = currentTheme;
    updateChartColors(theme); // Apply theme-specific colors

    const layout = theme === 'dark' ? darkLayout : lightLayout;
    applyLabelLayout(layout);
    ensureChartLifecycle();
    observeChartElement(element);

    // No initial render here: the CSS scaling pass (initScaling) hasn't run
    // yet at this point during boot, so drawing now would measure the
    // pre-scale container size and need a later resize to fix -- wasted
    // render at boot, and nothing currently corrects it automatically. The
    // first real draw (plotHistoricalShot / clearChart / plotProfile, all of
    // which work fine as an initial draw) happens once
    // there's actual data to show, by which point scaling has settled.

}

export async function cleanupSubpageChart(root) {
    if (!root) return;
    cancelChartFlush();
    clearTimeout(chartElementResizeTimeout);
    chartElementResizeTimeout = 0;
    if (observedChartElement && root.contains(observedChartElement)) {
        chartResizeObserver?.unobserve(observedChartElement);
        observedChartElement = null;
        observedChartSize = { width: 0, height: 0 };
    }
    await Promise.all([...root.querySelectorAll('#plotly-chart')].map(disposeECharts));
}

export function setTheme(theme) {
    const previousLayout = currentTheme === 'dark' ? darkLayout : lightLayout;
    currentTheme = theme;
    updateChartColors(theme);

    const layoutUpdate = theme === 'dark' ? darkLayout : lightLayout;
    if (previousLayout !== layoutUpdate) carryShotLayout(previousLayout, layoutUpdate, STEP_MARKER_COLORS[theme]);
    applyLabelLayout(layoutUpdate);
    const data = chartTraces;
    const element = getChartElement();
    if (!element) return;
    renderMain(data, layoutUpdate);
    if (expandedOpen) renderExpandedCharts();
}

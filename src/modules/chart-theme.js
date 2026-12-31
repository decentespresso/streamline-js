export function carryShotLayout(from, to, stepMarkerColor) {
    const { range, autorange, dtick } = from.xaxis;
    const { range: _range, ...xaxis } = to.xaxis;
    to.xaxis = { ...xaxis, autorange, dtick, ...(range ? { range: [...range] } : {}) };
    to.shapes = (from.shapes || []).map(shape => ({
        ...shape,
        line: { ...shape.line, color: stepMarkerColor }
    }));
}

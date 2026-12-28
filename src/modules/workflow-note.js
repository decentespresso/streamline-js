// The workflow note is the one description field that belongs to a single shot;
// bean, roaster, batch, grinder, barista, drinker, basket and rpm persist until the
// user changes them. DOM-free so node:test can import it.

const UNRECORDED_BEVERAGES = ['cleaning', 'calibrate'];

/** The note the shot that just stopped was pulled with, or null when none is set or Decaid keeps no record of it. */
export function finishedShotNote(workflow) {
    if (UNRECORDED_BEVERAGES.includes(workflow?.profile?.beverage_type)) return null;
    return workflow?.context?.extras?.note ?? null;
}

/** The context payload that drops the finished shot's note, or null when the live note is a different one. */
export function noteClearContext(context, finishedNote) {
    const live = context?.extras?.note;
    return live != null && live === finishedNote ? { extras: { note: null } } : null;
}

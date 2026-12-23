export const PURGE_DEFAULT_KEY = 'streamline.steamPurgeDefault';
export const TWO_TAP_STOP = 1;

export function purgeDefaultMarker(marker, helpLaunches) {
    if (marker !== null) return marker;
    return helpLaunches === null ? 'pending' : 'done';
}

export function shouldWriteTwoTapStop(marker, purgeMode) {
    return marker === 'pending' && purgeMode === 0;
}

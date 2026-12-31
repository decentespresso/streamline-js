import { changedProfileFields, changedStepFields } from '../modules/profile-version-diff.js';
import { pumpOf } from './shot-river.js';

const isRetired = (record) => record?.visibility === 'hidden';

export function profileVersions(profiles, id) {
    const all = Object.values(profiles);
    const childrenOf = (parentId) => all.filter(record => record.parentId === parentId);
    const versions = new Set();

    for (let record = profiles[id]; record && !versions.has(record); record = profiles[record.parentId]) {
        if (record.id !== id && !isRetired(record)) break;
        versions.add(record);
    }

    const leadsToAnotherProfile = (record) => !isRetired(record) || childrenOf(record.id).some(leadsToAnotherProfile);
    const addAbandoned = (record) => childrenOf(record.id)
        .filter(child => !versions.has(child) && !leadsToAnotherProfile(child))
        .forEach(child => {
            versions.add(child);
            addAbandoned(child);
        });
    [...versions].forEach(addAbandoned);

    return [...versions].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function alignSteps(before, after) {
    const shared = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0));
    for (let i = before.length - 1; i >= 0; i--) {
        for (let j = after.length - 1; j >= 0; j--) {
            shared[i][j] = before[i].name === after[j].name
                ? shared[i + 1][j + 1] + 1
                : Math.max(shared[i + 1][j], shared[i][j + 1]);
        }
    }

    const pairs = [];
    let onlyBefore = [];
    let onlyAfter = [];
    const flush = () => {
        for (let k = 0; k < Math.max(onlyBefore.length, onlyAfter.length); k++) {
            pairs.push([onlyBefore[k] ?? null, onlyAfter[k] ?? null]);
        }
        onlyBefore = [];
        onlyAfter = [];
    };
    let i = 0;
    let j = 0;
    while (i < before.length || j < after.length) {
        if (i < before.length && j < after.length && before[i].name === after[j].name) {
            flush();
            pairs.push([before[i++], after[j++]]);
        } else if (j >= after.length || (i < before.length && shared[i + 1][j] >= shared[i][j + 1])) onlyBefore.push(before[i++]);
        else onlyAfter.push(after[j++]);
    }
    flush();
    return pairs;
}

export function compareProfiles(current, version) {
    const steps = alignSteps(current.steps ?? [], version.steps ?? []).map(([from, to]) => ({
        step: to ?? from,
        status: from && to ? 'changed' : from ? 'removed' : 'added',
        changes: from && to
            ? changedStepFields(from, to).filter(({ field }) => field !== 'pump')
            : [pumpOf(to ?? from), 'seconds'].map(field => ({ field, from: from?.[field], to: to?.[field] })),
    }));
    return [...steps, { step: null, status: 'changed', changes: changedProfileFields(current, version) }]
        .filter(group => group.changes.length);
}

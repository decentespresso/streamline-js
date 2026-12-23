import { profileChanges, stepsDiffer } from './profile-version-diff.js';
import { countLookAlikeTitles, isLookAlike } from './profile-look-alike.js';
import { init as initProfileManager, unhideProfile,availableProfiles, assignProfile, setActiveProfile, getActiveProfileId, translateProfileTitle, deleteOrHideProfile, loadAssignments, verifyProfileChange, applyWorkflowToMainPageUI, withSavedBrewTemp, duplicateProfileAsDraft, deleteProfileDraft, applySavedSteamSettings, remapFavorite, sendProfileRecordToMachine } from './profileManager.js';
import { resolveProfileKeyByTitle } from './active-profile.js';
import { openDB } from './idb.js';
import { logger } from './logger.js';
import { initResizablePanels, showToast, initFullscreenHandler, updateProfileName, setupPressAndHold, flashIconButton } from './ui.js';
import { sendProfile, getWorkflow, updateWorkflow, deleteProfile, updateProfileVisibility, getProfileLineage } from './api.js';
import { profileSendBlocked, setPendingProfileSend } from './profile-send-gate.js';
import { profileSwitchDial, getProfileOverride, saveProfileOverride, clearProfileOverride } from './profile-overrides.js';
import { recipeIdPatch } from './dye-selection.js';
import { currentMachineState } from './api.js';
import { initChart, plotProfile } from './chart.js';
import { translatePage, getTranslation } from './i18n.js';
import { loadPage } from './router.js';
import { openContextMenu, closeContextMenu } from './context-menu.js';
import { pluginMenuEntries } from './plugin-menu-items.js';
import { showProfileQrModal, initQrShareModal } from './qrShare.js';
import { timeNav } from './perf-probe.js';

const initializedProfileRoots = new WeakSet();
// True when the pre-selected profile is just "the first row" rather than the
// profile the machine actually has loaded -- see initializeProfileSelector.
let selectionIsFallback = false;
let profilesUpdatedListenerInstalled = false;

function handleProfilesUpdated() {
    logger.info('Received profiles-updated event, re-rendering profile list.');
    renderProfiles();
}

function ensureProfilesUpdatedListener() {
    if (profilesUpdatedListenerInstalled) return;
    document.addEventListener('profiles-updated', handleProfilesUpdated);
    profilesUpdatedListenerInstalled = true;
}

let selectedProfileKey = null;
let isShowingHidden = false; // State to track if hidden profiles should be shown
let isSearching = false; // State to track if search mode is active
let searchOutsideHandler = null; // document click listener that dismisses the search bar
const FAV_COUNT = 5;

// Suppress browser-default text selection, context menu, tap-highlight, drag, and
// iOS callout across an entire subtree. Inputs/textareas/contenteditable are
// exempted so typing in the search field still works.
function suppressBrowserActions(root) {
    if (!root || root.dataset.browserActionsSuppressed === '1') return;
    root.dataset.browserActionsSuppressed = '1';

    root.style.userSelect = 'none';
    root.style.webkitUserSelect = 'none';
    root.style.webkitTouchCallout = 'none';
    root.style.webkitTapHighlightColor = 'transparent';
    root.style.touchAction = 'manipulation';

    const isTypingTarget = (el) =>
        !!el && !!el.closest && !!el.closest('input, textarea, [contenteditable="true"]');

    const block = (e) => {
        if (isTypingTarget(e.target)) return;
        e.preventDefault();
    };

    root.addEventListener('contextmenu', block);
    root.addEventListener('selectstart', block);
    root.addEventListener('dragstart', block);
}

function getEyeIconSVG(strokeColor, sizeClass = 'w-[49.5px] h-[49.5px]', strokeWidth = 4) {
    return `<svg aria-hidden="true" class="${sizeClass}" viewBox="0 0 66 66" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M5.5 33C5.5 33 13.75 13.75 33 13.75C52.25 13.75 60.5 33 60.5 33C60.5 33 52.25 52.25 33 52.25C13.75 52.25 5.5 33 5.5 33Z" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/><path d="M33 41.25C37.5563 41.25 41.25 37.5563 41.25 33C41.25 28.4437 37.5563 24.75 33 24.75C28.4437 24.75 24.75 28.4437 24.75 33C24.75 37.5563 28.4437 41.25 33 41.25Z" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

// lucide:search, the same glyph profile_selector.html draws in #search_profile
// -- the button's innerHTML is rebuilt on init and on reset, and both used to
// hand-roll it at w-[36px], leaving the search icon visibly smaller than the
// plus/eye/trash beside it (Figma 2662-1343 draws all four at 66 in a 110 box).
function getSearchIconSVG() {
    return `<svg aria-hidden="true" class="w-[49.5px] h-[49.5px]" viewBox="0 0 66 66" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M30.25 52.25C42.4003 52.25 52.25 42.4003 52.25 30.25C52.25 18.0997 42.4003 8.25 30.25 8.25C18.0997 8.25 8.25 18.0997 8.25 30.25C8.25 42.4003 18.0997 52.25 30.25 52.25Z" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M57.7498 57.7508L45.9248 45.9258" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

// Quick-hide affordance on the selected row (Figma: inline eye-off icon).
// strokeWidth is in the 66 viewBox: 4 for the action-bar glyph, 5.5 for the
// white glyph in the selected row (Figma keeps it heavier there).
function getEyeOffIconSVG(strokeColor, sizeClass = 'w-[49.5px] h-[49.5px]', strokeWidth = 4) {
    return `<svg aria-hidden="true" class="${sizeClass}" viewBox="0 0 66 66" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M5.5 33C5.5 33 13.75 13.75 33 13.75C52.25 13.75 60.5 33 60.5 33C60.5 33 52.25 52.25 33 52.25C13.75 52.25 5.5 33 5.5 33Z" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/><path d="M33 41.25C37.5563 41.25 41.25 37.5563 41.25 33C41.25 28.4437 37.5563 24.75 33 24.75C28.4437 24.75 24.75 28.4437 24.75 33C24.75 37.5563 28.4437 41.25 33 41.25Z" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 9L57 57" stroke="${strokeColor}" stroke-width="${strokeWidth}" stroke-linecap="round"/></svg>`;
}

// Shared by the row context menu's "Hide" item and the selected-row inline
// eye-off icon so both stay in sync with the draft-vs-real-profile distinction.
async function hideOrDeleteProfile(key, profileRecord) {
    if (profileRecord.isDraft) {
        // A draft never reached the server — nothing to hide there, and
        // deleteOrHideProfile would 404 trying. Just drop the local copy.
        await deleteProfileDraft(key);
    } else {
        await deleteOrHideProfile(key, { forceHide: true });
    }
    const container = document.getElementById('profile-list');
    if (container) {
        const item = container.querySelector(`[data-profile-key="${key}"]`);
        if (item) item.click(); else updateSelectedProfileView(null);
    }
    if (profileRecord.isDraft) document.dispatchEvent(new CustomEvent('profiles-updated'));
}

const DIFF_FIELD_LABELS = [
    ['target_weight', 'target weight'],
    ['target_volume', 'target volume'],
    ['beverage_type', 'beverage type'],
    ['tank_temperature', 'tank temperature'],
    ['target_volume_count_start', 'pre-infusion end'],
];
function summarizeProfileDiff(current, other) {
    if (!current || !other) return '';
    const parts = [];
    const stepsA = current.steps || [];
    const stepsB = other.steps || [];
    if (stepsA.length !== stepsB.length) {
        parts.push(`${stepsB.length} step${stepsB.length === 1 ? '' : 's'}`);
    } else {
        let changed = 0;
        for (let i = 0; i < stepsA.length; i++) {
            if (stepsDiffer(stepsA[i], stepsB[i])) changed++;
        }
        if (changed) parts.push(`${changed} step${changed === 1 ? '' : 's'} changed`);
    }
    for (const [field, label] of DIFF_FIELD_LABELS) {
        if ((current[field] ?? null) !== (other[field] ?? null)) parts.push(label);
    }
    return parts.length ? parts.join(', ') : 'No changes';
}

function appendLookAlikeStamp(leftSide, profileRecord) {
    const saved = new Date(profileRecord.updatedAt ?? profileRecord.createdAt);
    if (isNaN(saved.getTime())) return;
    const stamp = document.createElement('span');
    stamp.className = 'text-[18px] text-[var(--low-contrast-white)] whitespace-nowrap';
    stamp.textContent = saved.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    leftSide.appendChild(stamp);
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

const VERSION_ROW_BASE = 'w-full text-left rounded-[14px] px-[22px] py-[18px] border-2 cursor-pointer flex flex-col gap-[6px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mimoja-blue-v2)]';
const VERSION_ROW_IDLE = `${VERSION_ROW_BASE} border-transparent bg-[var(--bgmain-color)]`;
const VERSION_ROW_SELECTED = `${VERSION_ROW_BASE} border-[var(--mimoja-blue-v2)] bg-[var(--button-primary-tint)]`;

const STEP_SEGMENT_BASE = 'flex-1 min-w-[44px] h-[52px] rounded-[10px] flex items-center justify-center text-[20px] font-semibold tabular-nums';
const STEP_SEGMENT = {
    unchanged: `${STEP_SEGMENT_BASE} bg-[var(--button-grey)] text-[var(--low-contrast-white)]`,
    changed: `${STEP_SEGMENT_BASE} bg-[var(--mimoja-blue-v2)] text-white`,
    added: `${STEP_SEGMENT_BASE} border-2 border-dashed border-[var(--mimoja-blue-v2)] text-[var(--text-primary)]`,
    removed: `${STEP_SEGMENT_BASE} border-2 border-dashed border-[var(--low-contrast-white)] text-[var(--low-contrast-white)] line-through`,
};

function formatVersionDate(createdAt) {
    const when = new Date(createdAt);
    if (isNaN(when.getTime())) return { day: '', time: '' };
    return {
        day: when.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        time: when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
    };
}

function renderStepStrip(currentProfile, changes) {
    const statusByIndex = new Map(changes.steps.map(step => [step.index, step.status]));
    const count = Math.max(currentProfile?.steps?.length || 0, ...changes.steps.map(step => step.index + 1));
    const strip = el('div', 'flex gap-[8px] w-full');
    strip.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < count; i++) {
        strip.appendChild(el('div', STEP_SEGMENT[statusByIndex.get(i) || 'unchanged'], String(i + 1)));
    }
    return strip;
}

function renderChangeTable(changes) {
    const table = el('div', 'grid grid-cols-[minmax(0,1fr)_auto_auto_auto] gap-x-[20px] gap-y-[10px] items-baseline w-full text-[20px] tabular-nums');
    const cell = (className, text) => table.appendChild(el('div', className, text));
    const HEADER_CELL = 'text-[18px] font-semibold uppercase tracking-[1px] text-[var(--low-contrast-white)]';
    cell('', '');
    cell(`${HEADER_CELL} text-right`, getTranslation('Current'));
    cell('', '');
    cell(HEADER_CELL, getTranslation('After reset'));
    const heading = (text) => cell('col-span-4 pt-[14px] first:pt-0 text-[22px] font-semibold text-[var(--text-primary)]', text);
    const value = (text) => (text === 'None' ? getTranslation('None') : text);
    const row = ({ label, from, to }) => {
        cell('pl-[18px] text-[var(--low-contrast-white)]', getTranslation(label));
        cell('text-right text-[var(--low-contrast-white)]', value(from));
        cell('text-[var(--low-contrast-white)]', '→');
        cell('font-semibold text-[var(--text-primary)]', value(to));
    };

    for (const step of changes.steps) {
        heading(`${getTranslation('Step')} ${step.index + 1}${step.name ? `  ${step.name}` : ''}`);
        if (step.status === 'added') row({ label: 'Name', from: 'None', to: step.name || '—' });
        else if (step.status === 'removed') row({ label: 'Name', from: step.name || '—', to: 'None' });
        else step.fields.forEach(row);
    }
    if (changes.profile.length) {
        heading(getTranslation('Profile settings'));
        changes.profile.forEach(row);
    }
    return table;
}

function renderVersionDetail(host, currentProfile, version) {
    const changes = profileChanges(currentProfile, version.profile);
    host.replaceChildren();
    host.appendChild(renderStepStrip(currentProfile, changes));
    if (changes.steps.length || changes.profile.length) host.appendChild(renderChangeTable(changes));
}

function promptVersionRestore(versions, currentProfile) {
    return new Promise((resolve) => {
        const dlg = el('dialog', 'pe-history-dialog rounded-[20px] bg-[var(--box-color)] p-0 border border-[var(--border-color)] w-[min(1180px,94vw)] max-w-none shadow-2xl text-[var(--text-primary)]');
        dlg.style.marginTop = '4vh';
        dlg.style.marginBottom = 'auto';

        const frame = el('div', 'flex flex-col gap-[28px] p-[36px]');
        const header = el('div', 'flex flex-col gap-[6px]');
        header.appendChild(el('h3', 'text-[30px] font-semibold leading-[1.2]', getTranslation('Version')));
        header.appendChild(el('p', 'text-[20px] text-[var(--low-contrast-white)]', translateProfileTitle(currentProfile?.title) || ''));

        const body = el('div', 'grid grid-cols-[360px_minmax(0,1fr)] gap-[28px] h-[min(600px,50vh)]');
        const list = el('div', 'flex flex-col gap-[10px] overflow-y-auto pr-[6px]');
        list.setAttribute('role', 'listbox');
        const detail = el('div', 'flex flex-col gap-[28px] overflow-y-auto rounded-[16px] bg-[var(--bgmain-color)] p-[28px]');
        body.append(list, detail);

        const footer = el('div', 'flex justify-end gap-[14px]');
        const cancelBtn = el('button', 'px-[28px] h-[60px] rounded-[30px] bg-[var(--button-grey)] text-[var(--text-primary)] text-[22px] font-semibold cursor-pointer', getTranslation('Cancel'));
        const restoreBtn = el('button', 'px-[32px] h-[60px] rounded-[30px] bg-[var(--button-primary-bg)] text-white text-[22px] font-semibold cursor-pointer', getTranslation('Confirm'));
        cancelBtn.type = restoreBtn.type = 'button';
        footer.append(cancelBtn, restoreBtn);

        frame.append(header, body, footer);
        dlg.appendChild(frame);

        let selected = null;
        const rows = versions.map((version) => {
            const { day, time } = formatVersionDate(version.createdAt);
            const row = el('button', VERSION_ROW_IDLE);
            row.type = 'button';
            row.setAttribute('role', 'option');

            const stamp = el('div', 'flex items-baseline gap-[12px] tabular-nums');
            stamp.append(el('span', 'text-[24px] font-semibold', day), el('span', 'text-[20px] text-[var(--low-contrast-white)]', time));
            row.appendChild(stamp);
            if (version.profile?.title && version.profile.title !== currentProfile?.title) {
                row.appendChild(el('div', 'text-[20px] text-[var(--text-primary)]', translateProfileTitle(version.profile.title)));
            }
            row.appendChild(el('div', 'text-[18px] text-[var(--low-contrast-white)]', summarizeProfileDiff(currentProfile, version.profile)));

            row.addEventListener('click', () => select(version, row));
            list.appendChild(row);
            return row;
        });

        function select(version, row) {
            selected = version;
            rows.forEach((r) => {
                const on = r === row;
                r.className = on ? VERSION_ROW_SELECTED : VERSION_ROW_IDLE;
                r.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            renderVersionDetail(detail, currentProfile, version);
            detail.scrollTop = 0;
        }

        function done(result) {
            try { dlg.close(); } catch (_) {}
            dlg.remove();
            resolve(result);
        }

        cancelBtn.addEventListener('click', () => done(null));
        restoreBtn.addEventListener('click', () => done(selected));
        dlg.addEventListener('cancel', (e) => { e.preventDefault(); done(null); });

        select(versions[0], rows[0]);
        document.body.appendChild(dlg);
        dlg.showModal();
    });
}

// Copied from profileManager.js to keep that module's interface clean
// async function verifyProfileChange(sentProfileTitle, retries = 5, delay = 300) {
//     if (retries <= 0) {
//         logger.error(`Profile verification failed after multiple retries. Sent '${sentProfileTitle}'.`);
//         return false;
//     }

//     const currentWorkflow = await getWorkflow();
//     const activeProfileTitle = currentWorkflow?.profile?.title;

//     if (sentProfileTitle === activeProfileTitle) {
//         logger.info('Verification successful. Active profile matches sent profile.');
//         return true;
//     } else {
//         logger.warn(`Verification attempt failed. Retrying... (${retries - 1} left). Sent: '${sentProfileTitle}', Active: '${activeProfileTitle}'`);
//         await new Promise(resolve => setTimeout(resolve, delay));
//         return verifyProfileChange(sentProfileTitle, retries - 1, delay);
//     }
// }

let isConfirmingProfile = false;

// Reflects why the user landed here: a long press on an unassigned/replaceable
// favorite button on the main page routes here with pendingAssignmentIndex set
// (see profileManager.js handleProfileClick/openFavoriteContextMenu) — that is
// now the only way to assign a favorite, so the header button must say so
// instead of a generic CONFIRM.
function applyConfirmButtonLabel(button) {
    const pendingAssignmentIndex = sessionStorage.getItem('pendingAssignmentIndex');
    const parsedIndex = pendingAssignmentIndex !== null ? parseInt(pendingAssignmentIndex) : NaN;
    if (!isNaN(parsedIndex) && parsedIndex >= 0 && parsedIndex < FAV_COUNT) {
        button.textContent = `${getTranslation('ASSIGN TO')} #${parsedIndex + 1}`;
    } else {
        button.textContent = getTranslation('CONFIRM');
    }
}

async function handleConfirm() {
    if (isConfirmingProfile) return;

    let sentworkflow = {};
    const profileKey = selectedProfileKey;
    if (!profileKey) {
        alert('Please select a profile first.');
        return;
    }

    const profileRecord = availableProfiles[profileKey];
    if (!profileRecord || !profileRecord.profile) {
        logger.error(`Selected profile with key ${profileKey} not found!`);
        alert('An error occurred: selected profile not found.');
        showToast(`An error occurred: selected profile not found.`, 3000, 'alert');
        return;
    }
    // Never write profile frames into a shot the machine is running -- see
    // profile-send-gate.js. Hold the switch; app.js sends it when the shot ends.
    if (profileSendBlocked(currentMachineState)) {
        setPendingProfileSend(profileRecord);
        showToast(getTranslation('The machine is brewing — this profile loads when the shot ends.'), 4000, 'info');
        return;
    }
    const profile = profileRecord.profile;
    const meta = profileRecord.metadata || {};
    // The same dial-in rule as every other way into a profile switch: this
    // profile's saved dose and grind, nothing where it has none so the live
    // values stand, and the yield the profile itself asks for.
    const dial = profileSwitchDial(meta, profile.target_weight);
    // Same saved-override fold sendProfileRecordToMachine does -- this page is the other way into a profile
    // switch, and without it a brew-temp edit is lost coming through here.
    const profileToSend = withSavedBrewTemp(profile, meta);

    logger.info(`Confirming and sending profile: ${profile.title}`);
    // A rejected favourite assignment has already put its error toast on screen;
    // the 'Profile Set' toast below would overwrite it a few hundred ms later,
    // so the user never gets to read why the assignment did not happen.
    let assignWasRejected = false;
    isConfirmingProfile = true;
    try {
        // Check if there's a pending assignment from a long press on the main page
        const pendingAssignmentIndex = sessionStorage.getItem('pendingAssignmentIndex');

        if (pendingAssignmentIndex !== null) {
            const parsedIndex = parseInt(pendingAssignmentIndex);
            if (parsedIndex < 0 || parsedIndex >= FAV_COUNT) {
                logger.error(`Invalid pendingAssignmentIndex ${parsedIndex} from sessionStorage - must be between 0 and ${FAV_COUNT - 1}. Skipping assignment.`);
                sessionStorage.removeItem('pendingAssignmentIndex');
                showToast('Invalid favorite button. Please try again.', 3000, 'error');
            } else {
                // Assign the profile to the specific favorite button
                const assignResult = await assignProfile(parsedIndex, profileKey);
                assignWasRejected = assignResult === 'rejected';

                // Clear the pending assignment
                sessionStorage.removeItem('pendingAssignmentIndex');

                // Show a success message — but not when the assign was rejected or
                // was a no-op, or this lands on top of the error toast a second later.
                if (assignResult === 'assigned') {
                    setTimeout(() => showToast(`${getTranslation('Assign to favourite {n}').replace('{n}', parsedIndex + 1)}: ${translateProfileTitle(profile.title)}`, 3000, 'success'), 1000  );
                }
            }
        }

        sentworkflow = await updateWorkflow({
            profile: profileToSend,
            // Profile change: release the recipe (dye2#36).
            context: { ...dial, ...recipeIdPatch(null) },
        }, 'profile.send');

        const verified = sentworkflow.profile.title === profile.title;
        if (verified) {
            logger.info('Profile sent and verified. Navigating to main page.');
            setActiveProfile(profileKey);
            // Push the freshly-sent workflow to the main-page left column + title
            // so the user lands on a page that already reflects what's on Rea
            // instead of waiting for the next WS snapshot to repaint.
            applyWorkflowToMainPageUI(sentworkflow);
            // Steam rides its own setters, not the workflow context, so the
            // paint above cannot carry it -- same call the favourite buttons
            // make (profileManager applySavedSteamSettings). Without it a profile
            // switched through this page kept the previous profile's steam.
            await applySavedSteamSettings(meta);
            if (!assignWasRejected) {
                showToast(`Profile Set`, 3000, 'success');
            }
            loadPage('index.html');
        } else {
            alert('Failed to set the profile on the machine. Please try again.');
        }
    } catch (error) {
        logger.error('Failed to send profile:', error);
        alert('An error occurred while sending the profile.');
    } finally {
        isConfirmingProfile = false;
    }
}

function handleCancel() {
    sessionStorage.removeItem('pendingAssignmentIndex');
    loadPage('index.html');
}


const NOTES_TRUNCATE_LENGTH = 220;

function escapeHtml(text) {
    return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Notes come from profile JSON (uploaded files, imports) so they're untrusted
// text -- always escape before injecting. Truncates long notes behind a
// READ MORE/READ LESS toggle (Figma). The toggle button is recreated on every
// call, so there is never a stale listener to clean up.
function renderProfileNotes(notesElement, rawNotes, expanded = false) {
    const safe = escapeHtml(rawNotes || 'No notes for this profile.');
    const isLong = safe.length > NOTES_TRUNCATE_LENGTH;
    const body = isLong && !expanded ? `${safe.slice(0, NOTES_TRUNCATE_LENGTH).trim()}&hellip;` : safe;
    const toggleLabel = expanded ? 'READ LESS' : 'READ MORE';
    const toggle = isLong ? ` <button type="button" class="font-bold text-[var(--mimoja-blue-v2)]" data-notes-toggle>${toggleLabel}</button>` : '';
    notesElement.innerHTML = `<p>${body}${toggle}</p>`;
    notesElement.querySelector('[data-notes-toggle]')?.addEventListener('click', () => {
        renderProfileNotes(notesElement, rawNotes, !expanded);
    });
}

// RESET only makes sense on a saved copy (has a parentId to revert to) --
// an original profile has nothing to reset, so the button stays out of the
// way instead of being clickable just to show an error toast.
function updateResetButtonVisibility(profileRecord) {
    const btn = document.getElementById('reset_btn');
    if (!btn) return;
    btn.classList.toggle('hidden', !profileRecord?.parentId);
}

function updateSelectedProfileView(profileItem) {
    logger.debug('updateSelectedProfileView: Updating selected profile view');
    if (!profileItem) {
        logger.debug('updateSelectedProfileView: No profile item, clearing view');
        // Clear the view if nothing is selected
        const titleElement = document.getElementById('selected_profile_name');
        if (titleElement) {
            titleElement.textContent = 'No Profile Selected';
        }
        const notesElement = document.getElementById('profile_notes');
        if (notesElement) {
            notesElement.innerHTML = '';
        }
        plotProfile(null); // Clear chart
        selectedProfileKey = null;
        updateResetButtonVisibility(null);
        return;
    }

    logger.debug('updateSelectedProfileView: Profile item found:', profileItem.textContent);
    // Update title — prefer explicit data attr so badge/decoration text doesn't leak in
    const profileTitle = profileItem.dataset.profileTitle
        || translateProfileTitle(availableProfiles[profileItem.dataset.profileKey]?.profile?.title)
        || profileItem.textContent;
    const titleElement = document.getElementById('selected_profile_name');
    if (titleElement) {
        titleElement.textContent = profileTitle;
        logger.debug('updateSelectedProfileView: Updated profile name to', profileTitle);
    }
    selectedProfileKey = profileItem.dataset.profileKey;
    logger.debug('updateSelectedProfileView: Selected profile key set to', selectedProfileKey);

    const profileRecord = availableProfiles[selectedProfileKey];
    logger.debug('updateSelectedProfileView: Profile record found:', !!profileRecord);
    updateResetButtonVisibility(profileRecord);

    if (profileRecord && profileRecord.profile) {
        const profile = profileRecord.profile;
        logger.debug('updateSelectedProfileView: Updating with profile:', profile.title);
        // Update notes
        const notesElement = document.getElementById('profile_notes');
        if (notesElement) {
            renderProfileNotes(notesElement, profile.notes);
            logger.debug('updateSelectedProfileView: Updated profile notes');
        }

        // Update chart
        logger.debug('updateSelectedProfileView: Calling plotProfile with profile data');
        plotProfile(profile);
    } else {
        logger.debug('updateSelectedProfileView: Profile record or profile data not found');
    }
}

// ─── Profile Context Menu ────────────────────────────────────────────────────

async function unhideProfileEntry(key) {
    await unhideProfile(key);
}

function showProfileContextMenu(key, profileRecord, anchorEl) {
    const isHidden = profileRecord.visibility === 'hidden';
    const isDraft = profileRecord.isDraft === true;

    const doHide = () => hideOrDeleteProfile(key, profileRecord);

    async function doAssign(slotIndex) {
        try {
            const assignResult = await assignProfile(slotIndex, key);
            const pr = availableProfiles[key];
            if (pr?.profile) {
                const meta = pr.metadata || {};
                // Same rule as handleConfirm and the favourite buttons.
                const dial = profileSwitchDial(meta, pr.profile.target_weight);
                // ...and the same mid-shot guard, for the same reason: this is a
                // profile switch, so it would rewrite the frames of a running
                // shot (profile-send-gate.js). Hold it for the end of the shot.
                if (profileSendBlocked(currentMachineState)) {
                    // The assignment itself already landed, so only the switch is
                    // held -- fall through to the "assigned" toast below.
                    setPendingProfileSend(pr);
                    showToast(getTranslation('The machine is brewing — this profile loads when the shot ends.'), 4000, 'info');
                } else try {
                    // Assigning from here switches the machine to the profile, so it
                    // owes the same saved overrides as the other two ways in: the
                    // brew temp folded onto the profile, and steam pushed after.
                    await updateWorkflow({ profile: withSavedBrewTemp(pr.profile, meta), context: { ...dial, ...recipeIdPatch(null) } }, 'profile.send');
                    await applySavedSteamSettings(meta);
                    setActiveProfile(key);
                    updateProfileName(pr.profile.title);
                } catch (_) {}
                if (assignResult === 'assigned') {
                    showToast(`${getTranslation('Assign to favourite {n}').replace('{n}', slotIndex + 1)}: ${translateProfileTitle(pr.profile.title)}`, 3000, 'success');
                }
            }
        } catch (e) { logger.warn('assignProfile error:', e.message); }
    }

    const items = [
        ...(!isHidden ? [{ label: getTranslation(isDraft ? 'Delete' : 'Hide'), danger: isDraft, onSelect: doHide }] : []),
        { divider: true },
        ...Array.from({ length: FAV_COUNT }, (_, i) => ({
            label: getTranslation('Assign to favourite {n}').replace('{n}', i + 1),
            onSelect: () => doAssign(i),
        })),
        { divider: true },
        {
            label: getTranslation('Edit'),
            onSelect: () => {
                window.__pendingEditProfile = profileRecord;
                sessionStorage.setItem('lastEditedProfileKey', key);
                loadPage('src/profiles/profile_editor.html');
            },
        },
        {
            label: getTranslation('Share'),
            onSelect: () => showProfileQrModal(profileRecord.profile),
        },
        {
            label: getTranslation('Duplicate'),
            onSelect: async () => {
                try {
                    const draft = await duplicateProfileAsDraft(key);
                    document.dispatchEvent(new CustomEvent('profiles-updated'));
                    showToast(`${getTranslation('Duplicated')}: ${translateProfileTitle(draft.profile.title)}`, 3000, 'success');
                } catch (e) {
                    logger.warn('Duplicate profile failed:', e);
                    showToast(getTranslation('Duplicate failed'), 3000, 'error');
                }
            },
        },
    ];

    // Entries plugins add (kind `menu-item`, menu `profile`) for the profile pressed.
    items.push(...pluginMenuEntries('profile', { profileId: String(key) }));
    openContextMenu(anchorEl, items);
}

// Key of the profile the machine is currently loaded with, so opening the
// selector lands on it. activeProfileId is only synced when that profile also
// sits on a favorite button (app.js), so fall back to the title rendered in
// #profile-name — the router hides #main-page rather than removing it, so the
// heading is still readable from here.
function findActiveProfileKey() {
    const id = getActiveProfileId();
    if (id) return id;
    const shownTitle = document.getElementById('profile-name')?.textContent.trim();
    if (!shownTitle) return null;
    return Object.keys(availableProfiles).find(
        key => translateProfileTitle(availableProfiles[key]?.profile?.title ?? '') === shownTitle
    ) ?? null;
}

function renderProfiles() {
    logger.debug('renderProfiles: Starting to render profiles, isShowingHidden =', isShowingHidden);
    logger.info('Profile Editor: Rendering profiles...');
    try {
        const container = document.getElementById('profile-list');
        if (!container) {
            logger.error('Profile Editor: Profile list container not found.');
            logger.error('renderProfiles: Profile list container not found');
            return;
        }
        container.innerHTML = ''; // Clear static content
        logger.debug('renderProfiles: Container cleared');

        // Rows are built into a fragment and attached in one go. Appending each
        // row straight to the live #profile-list meant ~77 rows x several
        // elements of separate insertions into a laid-out tree; on the tablet
        // the two render passes of a visit cost 206 ms between them. A fragment
        // is not in the document, so building it invalidates nothing.
        const frag = document.createDocumentFragment();

        const profileEntries = Object.entries(availableProfiles);
        logger.debug('renderProfiles: Available profiles count:', profileEntries.length);

        const sortedProfiles = profileEntries.sort(([, a], [, b]) => {
            if (a.profile && a.profile.title && b.profile && b.profile.title) {
                return translateProfileTitle(a.profile.title).localeCompare(translateProfileTitle(b.profile.title));
            }
            return 0;
        });

        if (sortedProfiles.length === 0) {
            logger.debug('renderProfiles: No profiles to render');
            container.textContent = 'No profiles found.';
            updateSelectedProfileView(null); // Clear right panel
            return;
        }

        let visibleProfileCount = 0;

        let sectionHeaderCount = 0;
        const renderSectionHeader = (label) => {
            const h = document.createElement('div');
            const spacing = sectionHeaderCount++ === 0 ? 'pt-4' : 'border-t border-[var(--border-primary)] mt-3 pt-5';
            h.className = `px-3 ${spacing} pb-1 text-[20px] font-semibold uppercase tracking-wider text-[var(--text-primary)] select-none`;
            h.textContent = label;
            frag.appendChild(h);
        };

        // A family with no real profile named just the base ("A-Flow") gets
        // this plain, unselectable label as its head instead -- no
        // data-profile-key, so selectItem's full-list sweep and the initial
        // auto-select logic both skip right over it.
        const renderFamilyHeader = (base) => {
            const h = document.createElement('div');
            h.className = 'px-3 py-[15.75px] leading-[1.2] text-[30px] text-[var(--text-primary)] select-none';
            h.setAttribute('role', 'presentation');
            h.textContent = base;
            frag.appendChild(h);
        };

        // Group profiles that share a name family: a common prefix before a
        // "/", "•" or ":" separator ("A-Flow / default-dark", "A-Flow /
        // default-light", ... -> family "A-Flow"). Pure title match, unrelated
        // to parentId lineage -- the "from X" badge covers that.
        const isProfileVisible = (rec) => isShowingHidden || rec.visibility !== 'hidden';
        const familyBaseTitle = (title) => {
            const t = title || '';
            const sep = t.match(/^(.*?)\s*[/•:]\s*\S.*$/);
            return sep ? sep[1].trim() : t.trim();
        };
        const familyGroups = new Map();
        const visibleTitles = [];
        for (const [key, rec] of sortedProfiles) {
            const title = translateProfileTitle(rec.profile?.title) || rec.profile?.title || '';
            const base = familyBaseTitle(title);
            const groupKey = `${rec.isDefault === true}|${base}`;
            if (!familyGroups.has(groupKey)) familyGroups.set(groupKey, { base, members: [] });
            familyGroups.get(groupKey).members.push([key, rec, title]);
            if (isProfileVisible(rec)) visibleTitles.push(title);
        }
        const titleCounts = countLookAlikeTitles(visibleTitles);
        // Headed family: one member's own title IS the bare base name, so it
        // renders normally at depth 0 and the rest nest under it (existing
        // profile as head). Headless family (no member is titled just the
        // base -- "A-Flow" itself isn't a profile): a synthetic, unselectable
        // label row stands in as the head instead.
        const childrenByFamily = new Map();
        const syntheticFamilies = new Map();
        for (const [groupKey, { base, members }] of familyGroups) {
            const visibleMembers = members.filter(([, rec]) => isProfileVisible(rec));
            if (visibleMembers.length < 2 || visibleMembers.every(([, , title]) => title === base)) continue;
            const headIdx = visibleMembers.findIndex(([, , title]) => title === base);
            if (headIdx !== -1) {
                const [headKey] = visibleMembers[headIdx];
                const children = visibleMembers.filter((_, i) => i !== headIdx).map(([k, rec]) => [k, rec]);
                if (children.length > 0) childrenByFamily.set(headKey, children);
            } else {
                syntheticFamilies.set(groupKey, {
                    base,
                    members: visibleMembers.map(([k, rec]) => [k, rec]),
                    isDefault: visibleMembers[0][1].isDefault === true,
                });
            }
        }
        const nestedChildKeys = new Set();
        for (const kids of childrenByFamily.values()) {
            for (const [k] of kids) nestedChildKeys.add(k);
        }
        for (const { members } of syntheticFamilies.values()) {
            for (const [k] of members) nestedChildKeys.add(k);
        }

        const renderProfileItem = ([key, profileRecord], depth = 0) => {
            const profile = profileRecord.profile;
            if (!profile) return;

            const isHidden = profileRecord.visibility === 'hidden';
            logger.debug('renderProfiles: Processing profile', profile.title, 'isHidden:', isHidden);

            if (!isShowingHidden && isHidden) {
                logger.debug('renderProfiles: Skipping hidden profile', profile.title);
                return;
            }
            visibleProfileCount++;
            logger.debug('renderProfiles: Adding profile to list', profile.title);

            const displayTitle = translateProfileTitle(profile.title) || 'Untitled Profile';

            const div = document.createElement('div');
            div.className = 'px-3 py-[15.75px] leading-[1.2] text-[30px] cursor-pointer flex justify-between items-center no-select';
            div.dataset.profileKey = key;
            div.dataset.profileTitle = displayTitle;
            div.setAttribute('role', 'option');
            div.setAttribute('aria-selected', (key === selectedProfileKey) ? 'true' : 'false');
            div.setAttribute('aria-label', displayTitle);
            div.tabIndex = -1;

            // Tree indent step matches the Figma spec (node 2662-1377,
            // Group 315/316: solid black 2px lines) scaled by this app's
            // usual 0.75 design-px factor (70px indent -> 52px). Each row
            // draws its own "L" corner (border-left down to its own
            // mid-height, border-bottom turning right) as ONE element, so it
            // is always connected by construction -- adjacent siblings'
            // left borders chain into what reads as one continuous trunk
            // with a branch off it per row, matching Group 315/316.
            if (depth > 0) {
                const indent = depth * 52;
                div.classList.add('relative');
                div.style.paddingLeft = `${12 + indent}px`;
                const connector = document.createElement('span');
                connector.setAttribute('aria-hidden', 'true');
                connector.className = 'absolute top-0 bottom-1/2 pointer-events-none';
                connector.style.left = `${12 + indent - 20}px`;
                connector.style.width = '20px';
                connector.style.borderLeft = '2px solid var(--border-primary)';
                connector.style.borderBottom = '2px solid var(--border-primary)';
                div.appendChild(connector);
            }

            const leftSide = document.createElement('div');
            leftSide.className = 'flex items-baseline gap-2 min-w-0';
            const titleSpan = document.createElement('span');
            titleSpan.textContent = displayTitle;
            leftSide.appendChild(titleSpan);

            if (isLookAlike(titleCounts, displayTitle)) appendLookAlikeStamp(leftSide, profileRecord);

            const parentRecord = profileRecord.parentId ? availableProfiles[profileRecord.parentId] : null;
            const parentTitle = parentRecord?.profile?.title;
            if (parentTitle && (parentRecord.isDefault || parentTitle !== profile.title)) {
                const badge = document.createElement('span');
                badge.className = 'text-[16px] px-2 py-0.5 rounded-full bg-white/15 whitespace-nowrap';
                badge.textContent = `from ${translateProfileTitle(parentTitle)}`;
                leftSide.appendChild(badge);
            }
            div.appendChild(leftSide);

            const createHideButton = () => {
                const hideButton = document.createElement('button');
                // 49.5px glyph (Figma 66 box); -my-[6.75px] keeps the row at its 36px text height (30px * 1.2).
                hideButton.className = 'profile-hide-btn px-1 py-0 -my-[6.75px] rounded-full flex-shrink-0';
                hideButton.title = 'Hide this profile';
                hideButton.setAttribute('aria-label', `Hide profile ${displayTitle}`);
                hideButton.innerHTML = getEyeOffIconSVG('currentColor', undefined, 5.5);
                hideButton.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    await hideOrDeleteProfile(key, profileRecord);
                    renderProfiles();
                });
                hideButton.addEventListener('pointerdown', (e) => e.stopPropagation());
                return hideButton;
            };

            if (!isHidden && key === selectedProfileKey) {
                div.appendChild(createHideButton());
            }

            if (isHidden) {
                div.classList.add('text-[var(--text-primary-inactive)]');
                const unhideButton = document.createElement('button');
                unhideButton.className = 'px-1 py-0 -my-[6.75px] hover:bg-[var(--button-grey)] rounded-full text-[var(--button-primary-bg)]';
                unhideButton.title = 'Show this profile';
                unhideButton.setAttribute('aria-label', `Show profile ${displayTitle}`);
                unhideButton.innerHTML = getEyeIconSVG('currentColor');

                unhideButton.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    logger.debug('renderProfiles: Unhide button clicked for profile', key);
                    await unhideProfileEntry(key);
                    renderProfiles();
                });
                unhideButton.addEventListener('pointerdown', (e) => e.stopPropagation());
                div.appendChild(unhideButton);
            } else if (key === selectedProfileKey) {
                // Either/or, never both: two text-[...] utilities on one row have
                // equal specificity, so the winner is whichever Tailwind emitted
                // last, not whichever was added last. Stacking them left the
                // selected row reading --text-primary, which is only visible in
                // light mode -- in dark the two tokens are the same #e8e8e8.
                div.classList.add('bg-[var(--button-primary-bg)]', 'text-[var(--button-primary-text)]', 'rounded-[7.5px]');
            } else {
                div.classList.add('text-[var(--text-primary)]');
            }

            const selectItem = () => {
                logger.debug('renderProfiles: Profile item clicked:', profile.title);
                const clickedItem = div;

                const allItems = clickedItem.parentElement.querySelectorAll('[data-profile-key]');
                for(const item of allItems) {
                    item.classList.remove('bg-[var(--button-primary-bg)]', 'text-[var(--button-primary-text)]', 'rounded-[7.5px]', 'bg-[var(--button-grey)]', 'text-black', 'text-[var(--text-primary-inactive)]', 'text-[var(--low-contrast-white)]');
                    item.setAttribute('aria-selected', 'false');
                    item.querySelector('.profile-hide-btn')?.remove();
                    const itemKey = item.dataset.profileKey;
                    if (itemKey && availableProfiles[itemKey] && availableProfiles[itemKey].visibility === 'hidden') {
                        item.classList.add('text-[var(--text-primary-inactive)]');
                    } else {
                        item.classList.add('text-[var(--text-primary)]');
                    }
                }

                if (isHidden) {
                    clickedItem.classList.add('bg-[var(--button-grey)]', 'rounded-[7.5px]');
                    clickedItem.classList.remove('text-[var(--button-primary-text)]');
                    clickedItem.classList.add('text-[var(--low-contrast-white)]'); // Primary.Inactive vanishes on --button-grey

                } else {
                    clickedItem.classList.add('bg-[var(--button-primary-bg)]', 'text-[var(--button-primary-text)]', 'rounded-[7.5px]');
                    clickedItem.classList.remove('text-[var(--text-primary)]');
                    clickedItem.appendChild(createHideButton());
                }

                clickedItem.setAttribute('aria-selected', 'true');
                updateSelectedProfileView(clickedItem);
            };

            const openMenu = () => {
                selectItem();
                showProfileContextMenu(key, profileRecord, div);
            };

            div.setAttribute('aria-haspopup', 'menu');
            setupPressAndHold(div, selectItem, openMenu, { touchAction: 'pan-y' });

            // Long press is the only affordance now that the overflow button is
            // gone, and it needs a pointer held down — which a mouse user has no
            // reason to try. The root suppresses the browser's own menu (see
            // suppressTouchDefaults), so right-click is free to open ours.
            div.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                openMenu();
            });

            frag.appendChild(div);

            const kids = childrenByFamily.get(key);
            if (kids) kids.forEach(child => renderProfileItem(child, depth + 1));

            return div;
        };

        // Resolve the initial selection BEFORE building any rows -- the
        // per-row render logic below (hide icon, selected background) keys
        // off selectedProfileKey, so it has to be set first or the very row
        // it points at renders as if nothing were selected.
        let justAutoSelected = false;
        if (!selectedProfileKey) {
            // Honor a return-from-editor hint, then the loaded profile, before
            // falling back to the first visible item.
            const lastEditedKey = sessionStorage.getItem('lastEditedProfileKey');
            let initialKey = null;
            if (lastEditedKey) {
                sessionStorage.removeItem('lastEditedProfileKey');
                if (availableProfiles[lastEditedKey] && isProfileVisible(availableProfiles[lastEditedKey])) {
                    initialKey = lastEditedKey;
                }
            }
            if (!initialKey) {
                const activeKey = findActiveProfileKey();
                if (activeKey && availableProfiles[activeKey] && isProfileVisible(availableProfiles[activeKey])) {
                    initialKey = activeKey;
                }
            }
            selectionIsFallback = !initialKey;
            if (!initialKey) {
                const firstVisible = sortedProfiles.find(([, r]) => isProfileVisible(r));
                initialKey = firstVisible ? firstVisible[0] : null;
            }
            if (initialKey) {
                selectedProfileKey = initialKey;
                justAutoSelected = true;
            }
        }

        // Top-level rows: real profiles not absorbed into a family (as a head
        // or a child either way), plus one synthetic entry per headless
        // family -- merged and re-sorted together so a family sits wherever
        // its base name falls alphabetically, same as any other row.
        const topLevelEntries = [];
        for (const [key, rec] of sortedProfiles) {
            if (nestedChildKeys.has(key)) continue;
            const title = translateProfileTitle(rec.profile?.title) || rec.profile?.title || '';
            topLevelEntries.push({ type: 'profile', key, rec, sortLabel: title, isDefault: rec.isDefault === true });
        }
        for (const info of syntheticFamilies.values()) {
            topLevelEntries.push({ type: 'family', base: info.base, members: info.members, sortLabel: info.base, isDefault: info.isDefault });
        }
        topLevelEntries.sort((a, b) => a.sortLabel.localeCompare(b.sortLabel));

        const renderTopLevelEntry = (entry) => {
            if (entry.type === 'family') {
                renderFamilyHeader(entry.base);
                entry.members.forEach(member => renderProfileItem(member, 1));
            } else {
                renderProfileItem([entry.key, entry.rec], 0);
            }
        };

        // Partition: built-in defaults vs user-owned (kv records, includes clones).
        // Nested children are rendered by their parent's recursive call above,
        // not as their own top-level row.
        const defaultsList = topLevelEntries.filter((e) => e.isDefault);
        const yoursList = topLevelEntries.filter((e) => !e.isDefault);

        if (yoursList.length > 0) {
            renderSectionHeader('Your Profiles');
            yoursList.forEach(renderTopLevelEntry);
        }
        if (defaultsList.length > 0) {
            renderSectionHeader('Built-In Profiles');
            defaultsList.forEach(renderTopLevelEntry);
        }

        // One insertion, and it has to happen before the lookup and the two
        // layout reads below -- a fragment's children are not query-able or
        // measurable until they are in the document.
        container.appendChild(frag);

        logger.debug('renderProfiles: Total visible profiles:', visibleProfileCount);
        if (justAutoSelected) {
            const selectedEl = container.querySelector(`[data-profile-key="${CSS.escape(selectedProfileKey)}"]`);
            if (selectedEl) {
                updateSelectedProfileView(selectedEl);
                // The list is taller than the pane and sorted alphabetically, so the
                // pre-selected item is usually out of view on open. Center it at eye
                // level rather than snapped to whichever edge it scrolled in from.
                // justAutoSelected only fires once per page-open (selectedProfileKey
                // is reset in initializeProfileSelector and set by hand on every
                // later click), so this never yanks the list out from under someone
                // who has since scrolled or picked a row.
                //
                // Scrolled by hand on #profile-list itself rather than via
                // scrollIntoView: that walks every scrollable ancestor, including
                // the app-wide #scaling-container (overflow:hidden but still a JS
                // scroll target), which shifts the whole scaled page and clips the
                // fixed-height subpage header off-screen.
                container.scrollTop = selectedEl.offsetTop - container.clientHeight / 2 + selectedEl.clientHeight / 2;
            }
        }

        syncProfileListScrollThumb();

        logger.info(`Profile Editor: Rendered ${visibleProfileCount} profiles.`);

    } catch (error) {
        logger.error('renderProfiles: Error rendering profiles:', error);
        logger.error('Profile Editor: Failed to render profiles.', error);
        const container = document.getElementById('profile-list');
        if(container) {
            container.innerHTML = '<div class="p-3 text-error">Error loading profiles. See console for details.</div>';
        }
    }
}

// Hand-drawn, touch-draggable replacement for #profile-list's native
// scrollbar thumb (see main.css's #profile-list comment): native thumbs
// can't be touch-dragged in Android WebView, only swipe-scrolled. Mirrors
// the pill mechanics in profile_editor.js's updateScrollThumb/initScrollThumb
// (proportional height/position kept in sync with the container's scroll
// state) but adds drag-to-scroll, since this is the one list in the app
// whose scrollbar thumb itself needs to be touch-draggable.
// syncProfileListScrollThumb is standalone (not a closure inside
// initProfileListScrollThumb) so renderProfiles can call it directly after
// rebuilding the list, without re-wiring listeners.
// Fixed pill, same 119.25px the editor panes use, so the thumb doesn't swell
// when a search leaves only a few rows (capped for very short lists).
const PROFILE_THUMB_HEIGHT = 119.25;
function profileListThumbHeight(container) {
    return Math.min(PROFILE_THUMB_HEIGHT, container.clientHeight);
}

function syncProfileListScrollThumb() {
    const container = document.getElementById('profile-list');
    const thumb = document.getElementById('profile-list-thumb');
    if (!container || !thumb) return;
    const maxScroll = container.scrollHeight - container.clientHeight;
    if (maxScroll <= 0) {
        thumb.classList.add('hidden');
        return;
    }
    thumb.classList.remove('hidden');
    const thumbHeight = profileListThumbHeight(container);
    const travel = container.clientHeight - thumbHeight;
    const top = travel > 0 ? (container.scrollTop / maxScroll) * travel : 0;
    thumb.style.height = `${thumbHeight}px`;
    // offsetTop: the thumb is positioned against #left-panel (the nearest
    // positioned ancestor now that #profile-list is no longer wrapped), so
    // the fixed header row above #profile-list must be added back in.
    thumb.style.top = `${container.offsetTop + top}px`;
}

function initProfileListScrollThumb() {
    const container = document.getElementById('profile-list');
    const thumb = document.getElementById('profile-list-thumb');
    if (!container || !thumb) return;

    // dataset flag, not a module-level Set: mirrors profile_editor.js's
    // initScrollThumb guard so repeated calls don't double-attach.
    if (!container.dataset.scrollThumbInit) {
        container.dataset.scrollThumbInit = '1';
        container.addEventListener('scroll', syncProfileListScrollThumb);
    }

    if (!thumb.dataset.dragInit) {
        thumb.dataset.dragInit = '1';

        let isDragging = false;
        let dragStartY = 0;
        let dragStartScrollTop = 0;

        // clientY of a mouse or touch event; `||` would treat a mouse at y=0 as
        // "no clientY" and fall through to the undefined touches list.
        const pointerY = (e) => (e.touches ? e.touches[0].clientY : e.clientY);

        const startDrag = (e) => {
            e.preventDefault();
            isDragging = true;
            dragStartY = pointerY(e);
            dragStartScrollTop = container.scrollTop;

            document.addEventListener('mousemove', drag);
            document.addEventListener('mouseup', stopDrag);

            document.addEventListener('touchmove', drag, { passive: false });
            document.addEventListener('touchend', stopDrag);
            // A touch interrupted by the system (e.g. a webview reinterpreting it
            // as a scroll) fires touchcancel instead of touchend -- without this,
            // stopDrag never runs and the drag state is stuck.
            document.addEventListener('touchcancel', stopDrag);
        };

        const drag = (e) => {
            if (!isDragging) return;

            if (e.type === 'touchmove') {
                e.preventDefault();
            }

            // Read the pointer now: by the time the frame runs a touchend may
            // have emptied e.touches.
            const clientY = pointerY(e);
            requestAnimationFrame(() => {
                if (!isDragging) return;
                const maxScroll = container.scrollHeight - container.clientHeight;
                if (maxScroll <= 0) return;
                const thumbHeight = profileListThumbHeight(container);
                const travel = container.clientHeight - thumbHeight;
                // The page is drawn through scale(sx, sy) (scaling.js), so finger
                // movement is in screen px while travel is in layout px. Without
                // this the thumb drifts from the finger on every non-1:1 tablet.
                const scaleY = container.offsetHeight ? container.getBoundingClientRect().height / container.offsetHeight : 1;
                const deltaY = (clientY - dragStartY) / (scaleY || 1);
                const deltaScroll = travel > 0 ? (deltaY / travel) * maxScroll : 0;
                container.scrollTop = Math.max(0, Math.min(maxScroll, dragStartScrollTop + deltaScroll));
            });
        };

        const stopDrag = () => {
            isDragging = false;

            document.removeEventListener('mousemove', drag);
            document.removeEventListener('mouseup', stopDrag);

            document.removeEventListener('touchmove', drag);
            document.removeEventListener('touchend', stopDrag);
            document.removeEventListener('touchcancel', stopDrag);
        };

        thumb.addEventListener('mousedown', startDrag);
        thumb.addEventListener('touchstart', startDrag, { passive: false });
    }

    syncProfileListScrollThumb();
}

function initDeleteButton() {
    logger.debug('initDeleteButton: Starting initialization');
    const deleteButton = document.getElementById('delete_profile');
    logger.debug('initDeleteButton: deleteButton found:', !!deleteButton);
    if (!deleteButton) {
        logger.error('initDeleteButton: delete_profile button not found');
        return;
    }

    // Remove any existing click listeners to prevent duplicates
    // Create a new button element to clear all event listeners
    const newDeleteButton = deleteButton.cloneNode(true);
    deleteButton.parentNode.replaceChild(newDeleteButton, deleteButton);

    // Use the cloned button (which has no event listeners)
    const button = newDeleteButton;

    button.addEventListener('click', async () => {
        logger.debug('initDeleteButton: Delete button clicked');
        if (!selectedProfileKey) {
            logger.debug('initDeleteButton: No profile selected');
            showToast("No profile selected to delete.", 3000, 'error');
            return;
        }

        const profileRecord = availableProfiles[selectedProfileKey];
        if (!profileRecord || !profileRecord.profile) {
            logger.debug('initDeleteButton: Profile record or data missing');
            showToast("Cannot delete profile: data missing.", 3000, 'error');
            return;
        }
        const profile = profileRecord.profile;
        const isDefault = profileRecord.isDefault;
        const displayTitle = translateProfileTitle(profile.title);
        const confirmationText = isDefault
            ? `Are you sure you want to hide '${displayTitle}'?`
            : `Are you sure you want to permanently delete '${displayTitle}'?`;

        logger.debug('initDeleteButton: Showing confirmation dialog');
        if (!confirm(confirmationText)) {
            logger.debug('initDeleteButton: Confirmation cancelled');
            return;
        }

        logger.debug('initDeleteButton: Proceeding with delete/hide operation');
        const keyToActOn = selectedProfileKey; // Preserve key

        if (profileRecord.isDraft) {
            // A draft never reached the server — deleteOrHideProfile would
            // 404 trying to DELETE/hide an id that was never POSTed.
            await deleteProfileDraft(keyToActOn);
            document.dispatchEvent(new CustomEvent('profiles-updated'));
        } else {
            await deleteOrHideProfile(keyToActOn);
        }

        // Re-rendering is handled by the 'profiles-updated' event.
        // Now, find the element and re-establish selection to update the UI state.
        const container = document.getElementById('profile-list');
        if (container) {
            const itemToReselect = container.querySelector(`[data-profile-key="${keyToActOn}"]`);
            if (itemToReselect) {
                // Clicking it will handle selection style and update the right pane view
                logger.debug('initDeleteButton: Re-selecting item after delete/hide');
                itemToReselect.click();
            } else {
                // The item was deleted, not hidden, so clear the view
                logger.debug('initDeleteButton: Item was deleted, clearing view');
                updateSelectedProfileView(null);
            }
        }
    });
    logger.debug('initDeleteButton: Event listener attached');
}

function initViewButton() {
    logger.debug('initViewButton: Starting initialization');
    const viewButton = document.getElementById('view_profile');
    const page_title = document.getElementById("page_title");
    logger.debug('initViewButton: viewButton found:', !!viewButton);
    logger.debug('initViewButton: page_title found:', !!page_title);

    if (!viewButton) {
        logger.error('initViewButton: view_profile button not found');
        return;
    }

    // Remove any existing click listeners to prevent duplicates
    // Create a new button element to clear all event listeners
    const newViewButton = viewButton.cloneNode(true);
    viewButton.parentNode.replaceChild(newViewButton, viewButton);

    // Use the cloned button (which has no event listeners)
    const button = newViewButton;

    // Set initial state on load, corresponding to isShowingHidden = false (default bg, blue icon)
    // Icon shows what the list is doing: crossed eye while hidden profiles are
    // hidden, open eye (on the active blue) while they are listed.
    const BIG_ICON = 'w-[49.5px] h-[49.5px]';
    button.innerHTML = getEyeOffIconSVG('currentColor', BIG_ICON);
    button.setAttribute('aria-label', 'Show hidden profiles');
    button.title = 'Show hidden profiles';
    button.classList.remove("bg-[var(--button-primary-bg)]");
    logger.debug('initViewButton: Initial state set');

    button.addEventListener('click', () => {
        logger.debug('initViewButton: View button clicked, toggling isShowingHidden');
        isShowingHidden = !isShowingHidden;

        if (isShowingHidden) {
            // State: SHOWING hidden profiles -> blue background, white icon
            button.innerHTML = getEyeIconSVG('currentColor');
            // On the blue fill the glyph switches to the on-primary colour;
            // clearing it below drops back to the button's own token class.
            button.style.color = 'var(--button-primary-text)';
            button.setAttribute('aria-label', 'Hide hidden profiles');
            button.title = 'Hide hidden profiles';
            // Use direct style manipulation instead of Tailwind arbitrary values
            button.style.backgroundColor = 'var(--button-primary-bg)';
            if (page_title) {
                page_title.textContent = "All Profiles";
            }
            logger.debug('initViewButton: Now showing hidden profiles');
        } else {
            // State: HIDING hidden profiles -> default background, blue icon
            button.innerHTML = getEyeOffIconSVG('currentColor', BIG_ICON);
            button.setAttribute('aria-label', 'Show hidden profiles');
            button.title = 'Show hidden profiles';
            // Reset to default background
            button.style.color = '';
            button.style.backgroundColor = '';
            if (page_title) {
                page_title.textContent = "Profiles";
            }
            logger.debug('initViewButton: Now hiding hidden profiles');
        }

        // Force a reflow to ensure style changes are applied
        button.offsetHeight;

        // Re-run an active search under the new scope instead of dropping it.
        const searchInput = document.getElementById('profile-search-input');
        if (isSearching && searchInput?.value) {
            logger.debug('initViewButton: Re-filtering active search');
            filterProfiles(searchInput.value.toLowerCase());
        } else {
            logger.debug('initViewButton: Calling renderProfiles');
            renderProfiles();
        }
    });
    logger.debug('initViewButton: Event listener attached');
}

// Tap feedback for the toolbar's icon buttons. One delegated listener on the
// toolbar (the buttons themselves get cloned by their init functions, which
// would drop per-button listeners); see .icon-flash in main.css.
function initIconFlash() {
    const toolbar = document.querySelector('#left-panel > div');
    if (!toolbar || toolbar.dataset.iconFlash) return;
    toolbar.dataset.iconFlash = '1';
    toolbar.addEventListener('click', (e) => {
        // composedPath: the view/search handlers swap their icon first, which
        // detaches e.target from the button it was clicked in.
        const btn = e.composedPath().find(el => el.matches?.('#add_profile, #view_profile, #search_profile, #delete_profile'));
        if (!btn) return;
        flashIconButton(btn);
    });
}

function initSearchButton() {
    logger.debug('initSearchButton: Starting initialization');
    const searchButton = document.getElementById('search_profile');
    const deleteButton = document.getElementById('delete_profile');
    logger.debug('initSearchButton: searchButton found:', !!searchButton);
    logger.debug('initSearchButton: deleteButton found:', !!deleteButton);

    if (!searchButton) {
        logger.error('initSearchButton: search_profile button not found');
        return;
    }

    if (!deleteButton) {
        logger.error('initSearchButton: delete_profile button not found');
        return;
    }

    // Remove any existing click listeners to prevent duplicates
    // Create a new button element to clear all event listeners
    const newSearchButton = searchButton.cloneNode(true);
    searchButton.parentNode.replaceChild(newSearchButton, searchButton);

    // Use the cloned button (which has no event listeners)
    const button = newSearchButton;

    // Set initial state on load (default bg, blue icon)
    button.innerHTML = getSearchIconSVG();
    button.classList.remove("bg-[var(--button-primary-bg)]");
    logger.debug('initSearchButton: Initial state set');

    let searchInput = null;

    button.addEventListener('click', () => {
        logger.debug('initSearchButton: Search button clicked, toggling search mode');
        isSearching = !isSearching;

        if (isSearching) {
            // Enter search mode
            button.innerHTML = getSearchIconSVG();
            // On the blue fill the glyph switches to the on-primary colour, like the view button.
            button.style.color = 'var(--button-primary-text)';
            // Use direct style manipulation instead of Tailwind arbitrary values
            button.style.backgroundColor = 'var(--button-primary-bg)';

            // Create search input field between search_profile and delete_profile buttons
            if (button.parentNode && deleteButton) {
                // Create input field
                searchInput = document.createElement('input');
                searchInput.type = 'search';
                searchInput.enterKeyHint = 'search';
                searchInput.placeholder = 'Search profile names...';
                searchInput.setAttribute('aria-label', 'Search profile names');
                searchInput.id = 'profile-search-input';
                searchInput.className = 'absolute z-10 h-[82.5px] px-4 rounded-[15px] border-[1.5px] border-solid border-[var(--border-primary)] text-[var(--text-primary)] bg-[var(--profile-button-background-color)] focus:outline-none focus:border-[var(--button-primary-bg)]';
                searchInput.style.fontSize = '28px';
                searchInput.style.fontWeight = 'bold';

                // Overlay the toolbar from just right of the search button to its
                // right padding edge, covering the delete button instead of
                // pushing it aside; tapping anywhere else dismisses it.
                const toolbar = document.querySelector('#left-panel > div');
                toolbar.classList.add('relative');
                searchInput.style.left = `${button.offsetLeft + button.offsetWidth + 30}px`;
                searchInput.style.right = '37.5px';
                searchInput.style.top = '50%';
                searchInput.style.transform = 'translateY(-50%)';
                toolbar.appendChild(searchInput);
                // composedPath, not target.closest: opening the bar swaps the
                // search button's icon, which detaches the clicked <path> before
                // this listener runs, so closest() can no longer reach the button.
                // The profile list is exempt so a result can be picked with search
                // still open; tapping the search button, Escape, or anywhere else
                // on the page leaves search.
                searchOutsideHandler = (e) => {
                    // Page unmounted (or re-mounted) with search open: the input
                    // is gone, so drop this listener instead of acting on stale DOM.
                    if (!document.getElementById('profile-search-input')) {
                        document.removeEventListener('click', searchOutsideHandler);
                        searchOutsideHandler = null;
                        isSearching = false;
                        return;
                    }
                    if (e.composedPath().some(el => el.id === 'profile-search-input' || el.id === 'search_profile' || el.id === 'profile-list')) return;
                    exitSearchMode();
                };
                document.addEventListener('click', searchOutsideHandler);

                // Focus the input
                searchInput.focus();

                // Add event listener to handle search input
                let searchTimeout;
                searchInput.addEventListener('input', (e) => {
                    // Clear previous timeout
                    clearTimeout(searchTimeout);

                    // Set new timeout to debounce search
                    searchTimeout = setTimeout(() => {
                        const searchTerm = e.target.value.toLowerCase();
                        logger.debug('initSearchButton: Searching for:', searchTerm);

                        // Filter profiles based on search term
                        filterProfiles(searchTerm);
                    }, 300); // 300ms delay before triggering search
                });

                // Enter / keyboard search key: filter, then dismiss the soft
                // keyboard by blurring. 'search' fires for type=search; keep
                // Enter as a fallback for keyboards that send it instead.
                const runSearchAndDismiss = (e) => {
                    const searchTerm = e.target.value.toLowerCase();
                    logger.debug('initSearchButton: Searching for (search key):', searchTerm);
                    filterProfiles(searchTerm);
                    searchInput.blur();
                };
                searchInput.addEventListener('search', runSearchAndDismiss);
                searchInput.addEventListener('keypress', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        runSearchAndDismiss(e);
                    }
                });

                // Add event listener to handle Escape key to exit search
                searchInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape') {
                        exitSearchMode();
                    }
                });
            }
        } else {
            // Exit search mode
            exitSearchMode();
        }
    });
    logger.debug('initSearchButton: Event listener attached');
}

function exitSearchMode(originalTitle = null) {
    const searchButton = document.getElementById('search_profile');
    const page_title = document.getElementById("page_title");
    logger.debug('exitSearchMode: Exiting search mode');

    // Reset the global search state
    isSearching = false;

    if (searchButton) {
        // Reset the search button to its original state
        searchButton.innerHTML = getSearchIconSVG();
        // Reset to default background
        searchButton.style.backgroundColor = '';
        searchButton.style.color = '';
    }

    // Remove the search input if it exists
    document.getElementById('profile-search-input')?.remove();
    if (searchOutsideHandler) {
        document.removeEventListener('click', searchOutsideHandler);
        searchOutsideHandler = null;
    }

    if (page_title) {
        // Title follows the eye toggle, not a fixed "Profiles": leaving search
        // while hidden profiles are listed must keep "All Profiles".
        page_title.textContent = originalTitle || (isShowingHidden ? 'All Profiles' : 'Profiles');
    }

    // Reset the search state and show all profiles
    renderProfiles();
}

// Wrap occurrences of `term` in the title with the same yellow <mark> style as
// settings search. Escapes HTML and the regex so odd titles/queries can't break.
function highlightTitle(text, term) {
    const safe = text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    if (!term) return safe;
    const escTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safe.replace(new RegExp(`(${escTerm})`, 'gi'), '<mark class="bg-yellow-300 text-black">$1</mark>');
}

function filterProfiles(searchTerm) {
    logger.debug('filterProfiles: Filtering profiles for term:', searchTerm);

    const container = document.getElementById('profile-list');
    if (!container) {
        logger.error('filterProfiles: Profile list container not found');
        return;
    }

    // Clear the container
    container.innerHTML = '';

    // Get all available profiles
    const profileEntries = Object.entries(availableProfiles);

    // Filter profiles based on search term
    const filteredProfiles = profileEntries.filter(([, profileRecord]) => {
        if (!profileRecord.profile) return false;

        const profileTitle = profileRecord.profile.title ? profileRecord.profile.title.toLowerCase() : '';

        // Search follows the eye toggle like the plain list: hidden profiles
        // only match while "All Profiles" is on, and then render in the same
        // lighter text (with the unhide button) as that list view, below.
        if (!isShowingHidden && profileRecord.visibility === 'hidden') return false;
        return profileTitle.includes(searchTerm);
    });

    // Sort the filtered profiles
    const sortedProfiles = filteredProfiles.sort(([, a], [, b]) => {
        if (a.profile && a.profile.title && b.profile && b.profile.title) {
            return translateProfileTitle(a.profile.title).localeCompare(translateProfileTitle(b.profile.title));
        }
        return 0;
    });

    if (sortedProfiles.length === 0) {
        logger.debug('filterProfiles: No profiles match the search term');
        container.textContent = 'No profiles found.';
        updateSelectedProfileView(null); // Clear right panel
        syncProfileListScrollThumb();
        return;
    }

    const titleCounts = countLookAlikeTitles(
        sortedProfiles.map(([, rec]) => translateProfileTitle(rec.profile?.title) || rec.profile?.title || '')
    );

    // Add filtered profiles to the container
    for (const [key, profileRecord] of sortedProfiles) {
        const profile = profileRecord.profile;
        if (!profile) continue;

        const isHidden = profileRecord.visibility === 'hidden';
        logger.debug('filterProfiles: Adding profile to filtered list', profile.title, 'isHidden:', isHidden);

        const displayTitle = translateProfileTitle(profile.title) || 'Untitled Profile';

        const div = document.createElement('div');
        div.className = 'px-3 py-[15.75px] leading-[1.2] text-[30px] cursor-pointer flex justify-between items-center no-select';
        div.dataset.profileKey = key;
        div.dataset.profileTitle = displayTitle;
        div.setAttribute('role', 'option');
        div.setAttribute('aria-selected', 'false');
        div.setAttribute('aria-label', displayTitle);

        const leftSide = document.createElement('div');
        leftSide.className = 'flex items-baseline gap-2 min-w-0';
        const titleSpan = document.createElement('span');
        titleSpan.innerHTML = highlightTitle(displayTitle, searchTerm);
        leftSide.appendChild(titleSpan);

        if (isLookAlike(titleCounts, displayTitle)) appendLookAlikeStamp(leftSide, profileRecord);

        const parentRecord = profileRecord.parentId ? availableProfiles[profileRecord.parentId] : null;
        const parentTitle = parentRecord?.profile?.title;
        if (parentTitle && (parentRecord.isDefault || parentTitle !== profile.title)) {
            const badge = document.createElement('span');
            badge.className = 'text-[16px] px-2 py-0.5 rounded-full bg-white/15 whitespace-nowrap';
            badge.textContent = `from ${translateProfileTitle(parentTitle)}`;
            leftSide.appendChild(badge);
        }
        div.appendChild(leftSide);

        if (isHidden) {
            div.classList.add('text-[var(--text-primary-inactive)]');
            const unhideButton = document.createElement('button');
            unhideButton.className = 'px-1 py-0 -my-[6.75px] hover:bg-[var(--button-grey)] rounded-full text-[var(--button-primary-bg)]';
            unhideButton.title = 'Show this profile';
            unhideButton.setAttribute('aria-label', `Show profile ${displayTitle}`);
            unhideButton.innerHTML = getEyeIconSVG('currentColor');

            unhideButton.addEventListener('click', async (e) => {
                e.stopPropagation();
                logger.debug('filterProfiles: Unhide button clicked for profile', key);
                await unhideProfileEntry(key);
                filterProfiles(searchTerm); // Re-filter after unhiding
            });
            div.appendChild(unhideButton);
        } else {
            div.classList.add('text-[var(--text-primary)]');
        }

        div.addEventListener('click', (e) => {
            logger.debug('filterProfiles: Profile item clicked:', profile.title);
            const clickedItem = e.currentTarget;

            const allItems = clickedItem.parentElement.querySelectorAll('[data-profile-key]');
            for(const item of allItems) {
                item.classList.remove('bg-[var(--button-primary-bg)]', 'text-[var(--button-primary-text)]', 'rounded-[7.5px]', 'bg-[var(--button-grey)]', 'text-black', 'text-[var(--text-primary-inactive)]', 'text-[var(--low-contrast-white)]');
                item.setAttribute('aria-selected', 'false');
                const itemKey = item.dataset.profileKey;
                if (itemKey && availableProfiles[itemKey] && availableProfiles[itemKey].visibility === 'hidden') {
                    item.classList.add('text-[var(--text-primary-inactive)]');
                } else {
                    item.classList.add('text-[var(--text-primary)]');
                }
            }

            if (isHidden) {
                clickedItem.classList.add('bg-[var(--button-grey)]', 'rounded-[7.5px]');
                clickedItem.classList.remove('text-[var(--button-primary-text)]');
                clickedItem.classList.add('text-[var(--low-contrast-white)]'); // Primary.Inactive vanishes on --button-grey

            } else {
                clickedItem.classList.add('bg-[var(--button-primary-bg)]', 'text-[var(--button-primary-text)]', 'rounded-[7.5px]');
                clickedItem.classList.remove('text-[var(--text-primary)]');
            }

            clickedItem.setAttribute('aria-selected', 'true');
            updateSelectedProfileView(clickedItem);
            // Search stays open after picking a result: leave it with the
            // search button, Escape, or a tap outside the list.
        });

        container.appendChild(div);
    }

    // Clear selection since we're in search mode
    selectedProfileKey = null;

    logger.debug('filterProfiles: Added', sortedProfiles.length, 'profiles to filtered list');
    syncProfileListScrollThumb();
}


// Main initialization function that can be called externally
export async function initializeProfileSelector() {
    // Timed here rather than in the router: on the tablet this is 0.5-0.75s,
    // the longest wait in the skin, and the total alone does not say which of
    // the fetch, the chart or the list owns it.
    const nav = timeNav('profile_selector:init');
    // Module state outlives the page: clear any search left over from a
    // previous mount so its document listener can't fire against the new DOM.
    if (searchOutsideHandler) {
        document.removeEventListener('click', searchOutsideHandler);
        searchOutsideHandler = null;
    }
    isSearching = false;
    logger.debug('initializeProfileSelector: Starting initialization');

    const pageRoot =
        document.querySelector('div[role="dialog"][aria-labelledby="page_title"]')
        || document.getElementById('profile-editor-grid');
    if (!pageRoot || initializedProfileRoots.has(pageRoot)) return;
    initializedProfileRoots.add(pageRoot);

    // Reset the selected profile key to ensure first profile gets selected on page load
    selectedProfileKey = null;
    selectionIsFallback = false;

    translatePage();
    nav.mark('translate');
    logger.debug('initializeProfileSelector: i18n translated');
    initQrShareModal();

    // Suppress browser-default selection/long-press/drag/callout across the whole
    // profile-selector page. Delegated listeners on the root also cover items
    // added later by renderProfiles() / filterProfiles().
    suppressBrowserActions(pageRoot);

    // Fetching the profiles is the long pole and needs nothing from the DOM, so
    // start it before touching the chart. This used to run second, behind an
    // unconditional 50ms setTimeout and a chart init the list does not depend
    // on -- roughly 80ms of dead time before the request was even issued here,
    // and far worse on a tablet where chart init is CPU-bound.
    const profilePromise = initProfileManager();

    // The router injects the page HTML and awaits a requestAnimationFrame before
    // calling us (router.js), so the element is already in the DOM -- the old
    // retry ladder was guarding a race that no longer exists.
    nav.mark('fetchSent');
    if (document.getElementById('plotly-chart')) {
        initChart();
    } else {
        logger.warn('Chart element not found; skipping chart init');
    }
    nav.mark('chart');

    // availableProfiles is module state in profileManager.js and isn't cleared
    // until the fetch above actually resolves (see loadAvailableProfiles), so
    // on a return visit within the same session it still holds last visit's
    // data right now. Paint immediately from that instead of waiting on the
    // network round trip -- this is what was making the chart take 1-2s to
    // appear on every nav in/out. Reconciled below once the real fetch lands.
    if (Object.keys(availableProfiles).length > 0) {
        renderProfiles();
        nav.mark('stalePaint');
    }

    const profileLoadStatus = await profilePromise;
    nav.mark('fetched');
    logger.debug('initializeProfileSelector: Profile manager initialized, status:', profileLoadStatus);

    if (profileLoadStatus?.profilesFrom === 'API') {
        logger.info('Profiles loaded successfully from API.');
    } else if (profileLoadStatus?.profilesFrom === 'IDB_CACHE') {
        showToast('Offline: Displaying cached profiles.', 3000, 'warning');
    } else {
        showToast('Error: Could not load any profiles.', 3000, 'error');
    }

    logger.debug('initializeProfileSelector: Rendering profiles...');
    renderProfiles();
    nav.mark('render');

    // findActiveProfileKey only answers once the main page has bound the active
    // profile, and that runs off loadInitialData, which waits on the DE1
    // connecting. Tap the profile name inside that window and the list falls
    // back to its first row: the preview graph draws a profile the machine
    // isn't running, and CONFIRM would send it. The workflow knows what is
    // loaded, so ask it and redo the selection through the normal path.
    if (selectionIsFallback) {
        try {
            const workflow = await getWorkflow();
            const key = resolveProfileKeyByTitle(availableProfiles, workflow?.profile?.title, translateProfileTitle);
            if (key && key !== selectedProfileKey) {
                setActiveProfile(key);
                selectedProfileKey = null;
                renderProfiles();
            }
        } catch (e) {
            logger.warn('Could not resolve the loaded profile from the workflow:', e.message);
        }
    }

    // Wire up add profile button
    const originalAddProfileButton = document.getElementById('add_profile');
    if (originalAddProfileButton) {
        logger.debug('initializeProfileSelector: Setting up add profile button');
        // Remove any existing click listeners to prevent duplicates
        const newAddProfileButton = originalAddProfileButton.cloneNode(true);
        originalAddProfileButton.parentNode.replaceChild(newAddProfileButton, originalAddProfileButton);

        newAddProfileButton.addEventListener('click', () => {
            window.__pendingEditProfile = {
                id: null,
                profile: {
                    title: 'New Profile',
                    version: '2',
                    beverage_type: 'espresso',
                    target_weight: 0,
                    tank_temperature: 0,
                    target_volume: 0,
                    target_volume_count_start: 0,
                    author: '',
                    notes: '',
                    steps: [
                        {
                            name: 'Preinfusion',
                            pump: 'flow',
                            transition: 'fast',
                            flow: 2.0,
                            temperature: 93,
                            sensor: 'coffee',
                            seconds: 10,
                            weight: 0,
                            volume: 0,
                            exit: { type: 'pressure', condition: 'over', value: 4.0 },
                            limiter: { value: 4.0, range: 0.6 },
                        },
                        {
                            name: 'Ramp',
                            pump: 'flow',
                            transition: 'fast',
                            flow: 6.0,
                            temperature: 93,
                            sensor: 'coffee',
                            seconds: 20,
                            weight: 0,
                            volume: 0,
                            exit: { type: 'pressure', condition: 'over', value: 9.0 },
                            limiter: { value: 9.0, range: 0.6 },
                        },
                        {
                            name: 'Extraction',
                            pump: 'pressure',
                            transition: 'fast',
                            pressure: 9.0,
                            temperature: 93,
                            sensor: 'coffee',
                            seconds: 40,
                            weight: 37,
                            volume: 0,
                            exit: null,
                            limiter: null,
                        },
                    ],
                },
            };
            if (selectedProfileKey) sessionStorage.setItem('lastEditedProfileKey', selectedProfileKey);
            loadPage('src/profiles/profile_editor.html');
        });
    }

    ensureProfilesUpdatedListener();

    logger.debug('initializeProfileSelector: Initializing resizable panels');
    initResizablePanels('separator');
    initProfileListScrollThumb();
    logger.debug('initializeProfileSelector: Setting up confirm button');
    const confirmBtn = document.getElementById('confirm-profile-btn');
    if (confirmBtn) {
        // Remove any existing click listeners to prevent duplicates
        const newConfirmBtn = confirmBtn.cloneNode(true);
        confirmBtn.parentNode.replaceChild(newConfirmBtn, confirmBtn);
        newConfirmBtn.addEventListener('click', handleConfirm);
        applyConfirmButtonLabel(newConfirmBtn);
    }

    logger.debug('initializeProfileSelector: Setting up cancel button');
    const cancelBtn = document.getElementById('cancel-profile-btn');
    if (cancelBtn) {
        // Remove any existing click listeners to prevent duplicates
        const newCancelBtn = cancelBtn.cloneNode(true);
        cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);
        newCancelBtn.addEventListener('click', handleCancel);
    }
    logger.debug('initializeProfileSelector: Initializing delete button');
    initDeleteButton();
    logger.debug('initializeProfileSelector: Initializing view button');
    initViewButton();
    logger.debug('initializeProfileSelector: Initializing search button');
    initSearchButton();
    initIconFlash();
    logger.debug('initializeProfileSelector: Initializing fullscreen handler');
    initFullscreenHandler();


    const wireEditTrigger = (id) => {
        const raw = document.getElementById(id);
        if (!raw) {
            logger.warn(`[EditBtn] #${id} not found in DOM`);
            return;
        }
        const clone = raw.cloneNode(true);
        raw.parentNode.replaceChild(clone, raw);
        clone.addEventListener('click', () => {
            if (!selectedProfileKey) {
                showToast('Select a profile first', 3000, 'error');
                return;
            }
            const profileRecord = availableProfiles[selectedProfileKey];
            if (!profileRecord) return;
            window.__pendingEditProfile = profileRecord;
            sessionStorage.setItem('lastEditedProfileKey', selectedProfileKey);
            loadPage('src/profiles/profile_editor.html');
        });
    };
    wireEditTrigger('edit_profile');
    wireEditTrigger('edit-profile-name-btn');

    // Wire reset button
    // Reset used to jump exactly one hop up profileRecord.parentId, no matter
    // how many saves separated the current record from the one that hop
    // landed on. Older saves are never actually deleted (see saveProfile's
    // hide+replace overwrite) -- they sit hidden in the lineage, restorable --
    // so ask which one first instead of guessing.
    let pendingResetTarget = null;

    const resetBtnRaw = document.getElementById('reset_btn');
    const resetBtn = resetBtnRaw ? (() => {
        const clone = resetBtnRaw.cloneNode(true);
        resetBtnRaw.parentNode.replaceChild(clone, resetBtnRaw);
        return clone;
    })() : null;
    if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
            if (!selectedProfileKey) {
                showToast('Select a profile first', 3000, 'error');
                return;
            }
            const profileRecord = availableProfiles[selectedProfileKey];
            if (!profileRecord) return;

            if (!profileRecord.parentId) {
                showToast('This is an original profile — nothing to reset.', 3000, 'info');
                return;
            }

            let lineage;
            try {
                lineage = await getProfileLineage(selectedProfileKey);
            } catch (e) {
                showToast('Could not load version history.', 3000, 'error');
                return;
            }
            // /lineage returns the whole chain -- parents AND children -- so
            // without this Reset could offer a *later* fork as something to
            // "revert" to. Strictly older only: it's a revert, never a jump
            // forward.
            const currentCreatedAt = new Date(profileRecord.createdAt);
            const versions = (lineage || [])
                .filter(r => r.id !== selectedProfileKey && r.profile && new Date(r.createdAt) < currentCreatedAt)
                .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            if (!versions.length) {
                showToast('No previous versions to reset to.', 2500, 'info');
                return;
            }

            // Always shown, even with a single entry -- one consistent picker
            // rather than two different popups depending on chain length.
            const chosen = await promptVersionRestore(versions, profileRecord.profile);
            if (!chosen) return;
            pendingResetTarget = chosen;

            const title = translateProfileTitle(profileRecord.profile?.title) || 'this profile';
            const msgEl = document.getElementById('reset-profile-msg');
            if (msgEl) msgEl.textContent = `"${title}" is a saved copy. Resetting will delete it and restore the selected version. This cannot be undone.`;

            const modal = document.getElementById('reset-profile-modal');
            if (modal) modal.showModal();
        });
    }

    const resetCancelBtnRaw = document.getElementById('reset-profile-cancel');
    const resetCancelBtn = resetCancelBtnRaw ? (() => {
        const clone = resetCancelBtnRaw.cloneNode(true);
        resetCancelBtnRaw.parentNode.replaceChild(clone, resetCancelBtnRaw);
        return clone;
    })() : null;
    if (resetCancelBtn) {
        resetCancelBtn.addEventListener('click', () => {
            pendingResetTarget = null;
            document.getElementById('reset-profile-modal')?.close();
        });
    }

    const resetConfirmBtnRaw = document.getElementById('reset-profile-confirm');
    const resetConfirmBtn = resetConfirmBtnRaw ? (() => {
        const clone = resetConfirmBtnRaw.cloneNode(true);
        resetConfirmBtnRaw.parentNode.replaceChild(clone, resetConfirmBtnRaw);
        return clone;
    })() : null;
    if (resetConfirmBtn) {
        resetConfirmBtn.addEventListener('click', async () => {
            document.getElementById('reset-profile-modal')?.close();
            const target = pendingResetTarget;
            pendingResetTarget = null;
            if (!selectedProfileKey || !target) return;

            // Everything keyed to the record about to be deleted has to move to
            // the one being restored, exactly as saveProfile's hide+replace does:
            // the machine keeps running a deleted profile otherwise, and the
            // favourite slot, wakeProfileId and the tile overrides keep pointing
            // at an id that no longer resolves.
            const wasActive = getActiveProfileId() === selectedProfileKey;
            const carriedOverride = getProfileOverride(selectedProfileKey);
            const deletedId = selectedProfileKey;
            try {
                await deleteProfile(selectedProfileKey);
                delete availableProfiles[selectedProfileKey];
                // The chosen version may be an older, hidden save (saveProfile
                // hides the predecessor on every overwrite) -- surface it again.
                if (target.visibility !== 'visible') {
                    await updateProfileVisibility(target.id, 'visible');
                    target.visibility = 'visible';
                }
                availableProfiles[target.id] = target;
                selectedProfileKey = availableProfiles[target.id] ? target.id : null;
                await remapFavorite(deletedId, target.id);
                if (carriedOverride) {
                    await saveProfileOverride(target.id, carriedOverride);
                    await clearProfileOverride(deletedId);
                }
                if (wasActive) {
                    const sent = await sendProfileRecordToMachine(target);
                    if (sent === 'deferred') showToast(getTranslation('The machine is brewing — this profile loads when the shot ends.'), 4000, 'info');
                    else if (sent !== 'failed') setActiveProfile(target.id);
                }
                renderProfiles();
                // updateSelectedProfileView expects the rendered DOM element, not the record
                const nextItem = selectedProfileKey
                    ? document.querySelector(`#profile-list [data-profile-key="${CSS.escape(selectedProfileKey)}"]`)
                    : null;
                updateSelectedProfileView(nextItem);
                showToast('Profile reset.', 2500, 'success');
            } catch (e) {
                logger.error('[ResetProfile] delete failed:', e);
                showToast(`Failed to reset profile: ${e.message}`, 4000, 'error');
            }
        });
    }

    logger.debug('initializeProfileSelector: Initialization complete');
    nav.done();
}

// Call initialization when DOM is ready for traditional page loads
document.addEventListener('DOMContentLoaded', initializeProfileSelector);

// Also call initialization when dynamic content is loaded via router
document.addEventListener('dynamic-content-loaded', (event) => {
    // Check if this event is for profile selector
    if (event.detail.pageUrl && (event.detail.pageUrl.includes('profile_selector.html') || event.detail.pageUrl.endsWith('profile_selector.html'))) {
        initializeProfileSelector();
    }
});

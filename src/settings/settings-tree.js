// Canonical settings navigation structure — single source of truth for both
// the full settings page (settings.js) and the lightweight settings shell
// (settings-shell.js) that renders before the full module loads.
export const SETTINGS_TREE = {
    'quickadjustments': {
        name: 'Machine',
        i18nKey: 'Machine',
        subcategories: [
            { id: 'steam', name: 'Steam', settingsCategory: 'steam' },
            { id: 'hotwater', name: 'Hot Water', settingsCategory: 'hotwater' },
            { id: 'flush', name: 'Flush', settingsCategory: 'flush' },
            { id: 'watertank', name: 'Water Tank and Refill Kit', settingsCategory: 'watertank' },
            { id: 'cupwarmer', name: 'Cup Warmer', settingsCategory: 'cupwarmer', i18nKey: 'Cup Warmer', bengleOnly: true },
            { id: 'ledstrip', name: 'Lighting', settingsCategory: 'ledstrip', i18nKey: 'Lighting', bengleOnly: true },
            { id: 'wakeschedules', name: 'Sleep and Wake', settingsCategory: 'wakeschedules', keywords: ['Sleep timeout', 'Sleep button', 'Hold Sleep to sleep and close the app', 'Exit', 'Wake Lock', 'Load Profile on Wake', 'Wake Schedules'] },
            { id: 'machineadvancedsettings', name: 'Advanced Brewing Settings', settingsCategory: 'de1advanced' },
            { id: 'machineinfo', name: 'Machine Information', settingsCategory: 'machineinfo', i18nKey: 'Machine Info' }
        ]
    },
    'bluetooth': {
        name: 'Connections',
        i18nKey: 'Connection',
        subcategories: [
            { id: 'ble_machine', name: '1. Machine', settingsCategory: 'ble_machine' },
            { id: 'ble_scale', name: '2. Scale', settingsCategory: 'ble_scale' },
            { id: 'ble_grinder', name: '3. Grinder', settingsCategory: 'ble_grinder' }
        ]
    },
    'calibration': {
        name: 'Calibration',
        subcategories: [
            { id: 'defaultloadsettings', name: 'Default load settings', settingsCategory: 'calib_defaultload' },
            { id: 'voltage',             name: 'Voltage',               settingsCategory: 'calib_voltage' },
            { id: 'fan',                 name: 'Fan',                   settingsCategory: 'calib_fan' },
            { id: 'sensors',             name: 'Sensor Calibration',    settingsCategory: 'calib_sensors' },
            { id: 'loadcell',            name: 'Load Cells',            settingsCategory: 'calib_loadcell', i18nKey: 'Load Cells', bengleOnly: true }
        ]
    },
    'maintenance': {
        name: 'Maintenance',
        subcategories: [
            { id: 'machinecleaning',  name: 'Clean',             settingsCategory: 'maint_cleaning' },
            { id: 'machinedescaling', name: 'Machine Descaling', settingsCategory: 'maint_descaling' },
            { id: 'transportmode',    name: 'Transport Mode',    settingsCategory: 'maint_airpurge' },
            { id: 'pumppurge',        name: 'Pump Purge',        settingsCategory: 'maint_pistonpurge', i18nKey: 'Pump Purge', bengleOnly: true }
        ]
    },
    'skin': {
        name: 'Skin',
        subcategories: [
            { id: 'theme', name: 'Theme', settingsCategory: 'theme', i18nKey: 'Theme' },
            { id: 'skin1', name: 'Active Skin', settingsCategory: 'appearance', i18nKey: 'Active Skin' },
            { id: 'pluginsurfaces', name: 'Plugin Surfaces', settingsCategory: 'pluginsurfaces' }
        ]
    },
    'language': {
        name: 'Language',
        subcategories: [
            { id: 'selectlanguage', name: 'Select Language', settingsCategory: 'language' },
        ]
    },
    'extensions': {
        name: 'Extensions',
        subcategories: [
            { id: 'shotupload', name: 'Shot Uploader', settingsCategory: 'shotupload', i18nKey: 'Shot Uploader' },
            // The one dynamic node: lists every plugin Decaid reports (see
            // window.loadPluginList in settings.js) with a full generic settings
            // card each — install state, enable toggle, version/update, and its
            // own manifest settings. A new plugin needs no entry here; it just
            // needs to be installed.
            { id: 'extention2', name: 'Plugins', settingsCategory: 'plugins' }
        ]
    },
    'miscellaneous': {
        name: 'Application Settings',
        subcategories: [
            { id: 'reasettings', name: 'Decaid Settings', settingsCategory: 'rea' },
            { id: 'brightness', name: 'Brightness', settingsCategory: 'brightness' },
            { id: 'fontsize', name: 'Display Size', settingsCategory: 'fontsize' },
            { id: 'screensaver', name: 'Screen Saver', settingsCategory: 'screensaver' },
            { id: 'tempunit', name: 'Temperature', settingsCategory: 'tempunit', i18nKey: 'Temperature' },
            { id: 'sounds', name: 'Sounds', settingsCategory: 'sounds' },
            { id: 'usbchargermode', name: 'Smart Charging', settingsCategory: 'usbchargermode' },
            { id: 'keyboard-shortcuts', name: 'Keyboard Shortcuts', settingsCategory: 'keyboard_shortcuts' },
            { id: 'homeassistant', name: 'Home Assistant', settingsCategory: 'homeassistant', i18nKey: 'Home Assistant' }
        ]
    },
    'updates': {
        name: 'Updates',
        subcategories: [
            { id: 'firmwareupdate', name: 'Updates', settingsCategory: 'firmware', keywords: 'Firmware Update' }
        ]
    },
    'usermanual': {
        name: 'Online Help',
        subcategories: [
            { id: 'quickstart', name: 'Quick Start Guide', settingsCategory: 'quickstart', i18nKey: 'Quickstart Guide' },
            { id: 'talkdecent', name: 'Talk to Decent', settingsCategory: 'talkdecent' },
            { id: 'feedback', name: 'Send Feedback', settingsCategory: 'feedback' },
            { id: 'dcamp', name: 'Dcamp', settingsCategory: 'dcamp' }
        ]
    }
};

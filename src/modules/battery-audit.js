export function createBatteryAudit(log) {
    let last = null;
    return function auditBattery(payload) {
        const charging = payload?.charging;
        if (!charging) return;
        const { batteryPercent, usbChargerOn, mode, currentPhase, isEmergency } = charging;
        const line = `battery: ${batteryPercent}% usb=${usbChargerOn ? 'on' : 'off'} mode=${mode} phase=${currentPhase}${isEmergency ? ' emergency' : ''}`;
        if (line === last) return;
        last = line;
        log(line);
    };
}

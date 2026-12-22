const NAV_ROW = '.settings-nav-btn, .settings-subnav-btn';

export function trackNavHover(root) {
    let hovered = null;
    const hover = row => {
        if (row === hovered) return;
        hovered?.classList.remove('nav-hover');
        row?.classList.add('nav-hover');
        hovered = row;
    };
    root.addEventListener('mousemove', event => hover(event.target.closest(NAV_ROW)), { passive: true });
    root.addEventListener('mouseleave', () => hover(null));
}

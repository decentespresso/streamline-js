export const isDemoHost = hostname => /(^|\.)github\.io$|^demo\.localhost$/.test(hostname ?? '');

if (isDemoHost(globalThis.location?.hostname)) startDemo();

function startDemo() {
    const realFetch = window.fetch.bind(window);
    const decaidReady = import('./demo-decaid.js').then(async ({ createDemoDecaid, DEMO_PROFILE_FILES }) => {
        const profiles = await Promise.all(DEMO_PROFILE_FILES.map(async file =>
            (await realFetch(new URL(`../profiles/${file}`, import.meta.url))).json()));
        const decaid = createDemoDecaid({ profiles });
        setInterval(() => decaid.catchUp(), 100);
        return decaid;
    });

    window.fetch = async (input, init = {}) => {
        const url = new URL(input?.url ?? input, window.location.href);
        if (url.port !== '8080' || !url.pathname.startsWith('/api/v1/')) return realFetch(input, init);
        const decaid = await decaidReady;
        const path = decodeURIComponent(url.pathname.slice('/api/v1/'.length));
        const { status, body } = decaid.request(init.method ?? 'GET', path, url.searchParams, parseJson(init.body));
        return new Response(body === undefined ? null : JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    };

    window.ReconnectingWebSocket = class DemoSocket {
        readyState = WebSocket.CONNECTING;

        constructor(url) {
            this.path = decodeURIComponent(new URL(url).pathname.slice('/ws/v1/'.length));
            decaidReady.then(decaid => {
                if (this.readyState === WebSocket.CLOSED) return;
                this.readyState = WebSocket.OPEN;
                this.onopen?.({});
                this.unsubscribe = decaid.subscribe(this.path, frame => this.onmessage?.({ data: JSON.stringify(frame) }));
            });
        }

        send(text) {
            decaidReady.then(decaid => decaid.command(this.path, JSON.parse(text)));
        }

        close() {
            if (this.readyState === WebSocket.CLOSED) return;
            this.readyState = WebSocket.CLOSED;
            this.unsubscribe?.();
            this.onclose?.({});
        }
    };
}

function parseJson(text) {
    try { return JSON.parse(text); } catch { return undefined; }
}

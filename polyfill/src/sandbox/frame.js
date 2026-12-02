// Creates a script realm: an opaque-origin sandboxed iframe running the
// sandbox runtime, connected to the user agent by one MessagePort (#32).

import { realmSource } from './bundle.js';

// The runtime is inlined, so it can't end the script element early.
const inlineRuntime = realmSource.replaceAll('</script', '<\\/script');

const attribute = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

// The sandbox can't learn the embedding page's URL: it has no referrer, and
// its base URL is the script's, as in a worker.
const page = (scriptURL, origins) => `<!doctype html>
<meta charset="utf-8">
<base href="${attribute(scriptURL)}">
<meta http-equiv="Content-Security-Policy" content="connect-src ${origins.join(' ')}">
<script type="module">
const { connect: connectRealm } = ${inlineRuntime};
// Waits for the user agent's port, from the parent only, once.
addEventListener('message', function listen(event) {
	if (event.source !== parent || event.data?.type !== 'hypermap:connect' || !event.ports[0]) {
		return;
	}
	removeEventListener('message', listen);
	connectRealm(event.ports[0], { importModule: (url) => import(url) });
});
</script>`;

const sandboxFrame = () => {
	const iframe = globalThis.document.createElement('iframe');
	// allow-scripts only: an opaque origin, no forms, popups or navigation of
	// other frames.
	iframe.setAttribute('sandbox', 'allow-scripts');
	iframe.setAttribute('aria-hidden', 'true');
	// No referrer either, so document.referrer and location.ancestorOrigins
	// don't give the page away.
	iframe.setAttribute('referrerpolicy', 'no-referrer');
	iframe.style.display = 'none';
	return iframe;
};

const load = (iframe, html, kind) => {
	if (kind === 'srcdoc') {
		iframe.srcdoc = html;
	} else {
		iframe.src = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
	}
};

// Sandboxes are data: URLs, which share nothing with the embedding page. But
// a data: document isn't a secure context in every engine (Chromium), and
// then has no crypto.subtle. There, a srcdoc document is used instead, if
// it's a secure context and has no referrer (Firefox gives srcdoc documents
// the page's URL as their referrer, whatever the referrer policy). Each kind
// is tried once, in a probe frame that runs nothing else.
let sandboxKind;
const probe = (container, kind) => new Promise((resolve) => {
	const iframe = sandboxFrame();
	const listen = (event) => {
		if (event.source === iframe.contentWindow && event.data?.type === 'hypermap:probe') {
			finish(event.data.secure === true && event.data.referrer === '');
		}
	};
	const finish = (ok) => {
		removeEventListener('message', listen);
		clearTimeout(timer);
		iframe.remove();
		resolve(ok);
	};
	const timer = setTimeout(() => finish(false), 5000);
	addEventListener('message', listen);
	load(iframe, `<!doctype html><script>parent.postMessage({ type: 'hypermap:probe', secure: isSecureContext, referrer: document.referrer }, '*');</script>`, kind);
	container.append(iframe);
});
const kindFor = (container) => {
	sandboxKind ??= (async () => {
		if (await probe(container, 'data')) {
			return 'data';
		}
		return (await probe(container, 'srcdoc')) ? 'srcdoc' : 'data';
	})();
	return sandboxKind;
};

export const createIframeRealm = (scriptURL, origins, { container = globalThis.document?.body } = {}) =>
	new Promise((resolve, reject) => {
		if (!container) {
			reject(new DOMException('Scripts need a document to run sandboxes in', 'NotSupportedError'));
			return;
		}
		kindFor(container).then((kind) => open(scriptURL, origins, container, kind, resolve));
	});

const open = (scriptURL, origins, container, kind, resolve) => {
	const iframe = sandboxFrame();
	iframe.dataset.hypermapScript = scriptURL;
	load(iframe, page(scriptURL, origins), kind);
	iframe.addEventListener('load', () => {
		const channel = new MessageChannel();
		// An opaque origin can only be addressed with '*'. The message
		// carries nothing but the port, and the frame runs our code.
		iframe.contentWindow.postMessage({ type: 'hypermap:connect' }, '*', [channel.port2]);
		resolve({
			port: channel.port1,
			destroy: () => {
				channel.port1.close();
				iframe.remove();
			},
		});
	}, { once: true });
	container.append(iframe);
};

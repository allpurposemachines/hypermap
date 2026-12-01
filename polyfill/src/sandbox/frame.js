// Creates a script realm: an opaque-origin sandboxed iframe running the
// sandbox runtime, connected to the user agent by one MessagePort (#32).

import { realmSource } from './bundle.js';

// The runtime is inlined, so it can't end the script element early.
const inlineRuntime = realmSource.replaceAll('</script', '<\\/script');

const attribute = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

// The sandbox is a data: URL, with no referrer, so it can't learn the
// embedding page's URL, and its base URL is the script's, as in a worker.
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

export const createIframeRealm = (scriptURL, origins, { container = globalThis.document?.body } = {}) =>
	new Promise((resolve, reject) => {
		if (!container) {
			reject(new DOMException('Scripts need a document to run sandboxes in', 'NotSupportedError'));
			return;
		}
		const iframe = globalThis.document.createElement('iframe');
		// allow-scripts only: an opaque origin, no forms, popups or navigation
		// of other frames.
		iframe.setAttribute('sandbox', 'allow-scripts');
		iframe.setAttribute('aria-hidden', 'true');
		// No referrer either, so document.referrer doesn't give the page away.
		iframe.setAttribute('referrerpolicy', 'no-referrer');
		iframe.dataset.hypermapScript = scriptURL;
		iframe.style.display = 'none';
		iframe.src = `data:text/html;charset=utf-8,${encodeURIComponent(page(scriptURL, origins))}`;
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
	});

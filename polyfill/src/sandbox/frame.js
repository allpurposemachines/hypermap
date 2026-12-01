// Creates a script realm: an opaque-origin sandboxed iframe running the
// sandbox runtime, connected to the user agent by one MessagePort (#32).

import { runtimeSource } from './bundle.js';

// The runtime is inlined, so it can't end the script element early.
const inlineRuntime = runtimeSource.replaceAll('</script', '<\\/script');

const page = (origins) => `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="connect-src ${origins.join(' ')}">
<script type="module">${inlineRuntime}</script>`;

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
		iframe.dataset.hypermapScript = scriptURL;
		iframe.style.display = 'none';
		iframe.srcdoc = page(origins);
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

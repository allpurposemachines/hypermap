// Creates a script realm: an opaque-origin sandboxed iframe running the
// sandbox runtime, connected to the user agent by one MessagePort (#32).
//
// A script may only connect to its own origins, so that using a script from
// elsewhere doesn't mean trusting it with where its data goes (#47). A
// Content Security Policy blocks every other kind of request from the start,
// and imports from other origins once the script's own static imports have
// been fetched. A document can't stop itself from navigating, which is a
// request too, so the realm's frame is inside another, whose policy stops it.

import { realmSource } from './bundle.js';

// The runtime is inlined, so it can't end the script element early.
const inlineRuntime = realmSource.replaceAll('</script', '<\\/script');

const escaped = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

// A list of CSP sources. An opaque origin isn't one.
const sources = (...list) => list.filter((source) => source !== 'null').join(' ') || '\'none\'';

const policy = (origins, scripts) => [
	'default-src \'none\'',
	`script-src ${sources(...scripts)}`,
	`connect-src ${sources(...origins)}`,
	'worker-src \'none\'',
].join('; ');

// Everything the realm may load besides its script, which comes first. Its
// module graph can come from anywhere, but none of it runs until the second
// policy is in force too, without which nothing would stop a dynamic import
// from carrying data in its URL. There are no workers: they'd be documents
// of their own, with the policy of the moment they were made.
const openPolicy = (origins) => policy(origins, ['\'unsafe-inline\'', '\'unsafe-eval\'', 'http:', 'https:', 'data:', 'blob:']);
const lockedPolicy = (origins) => policy(origins, ['\'unsafe-eval\'', 'data:', 'blob:', ...origins]);

// What the policies can't stop is WebRTC, which contacts servers of the
// script's choosing, so it's removed. But a frame the script made would have
// it again, so there can't be any with content. Trusted Types refuse any
// HTML the script writes, and what else could make HTML is removed too.
// Realms need none of this, having no document as far as scripts are
// concerned. eval() is still allowed, by the one Trusted Types policy.
const noDocuments = 'require-trusted-types-for \'script\'; trusted-types default';
const removed = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'XMLHttpRequest', 'XSLTProcessor'];

// Source for both frames: adds a policy to the document, in force at once.
const restrict = `const restrict = (policy) => {
	const meta = document.createElement('meta');
	meta.httpEquiv = 'Content-Security-Policy';
	meta.content = policy;
	document.head.append(meta);
};`;

// The sandbox can't learn the embedding page's URL: it has no referrer, and
// its base URL is the script's, as in a worker.
const realmPage = (scriptURL, origins) => `<!doctype html>
<meta charset="utf-8">
<base href="${escaped(scriptURL)}">
<meta http-equiv="Content-Security-Policy" content="${escaped(openPolicy(origins))}">
<script type="module">
const { connect: connectRealm } = ${inlineRuntime};
${restrict}
const lock = () => {
	restrict(${JSON.stringify(lockedPolicy(origins))});
	globalThis.trustedTypes?.createPolicy('default', { createScript: (source) => source });
	restrict(${JSON.stringify(noDocuments)});
	for (const name of ${JSON.stringify(removed)}) {
		delete globalThis[name];
	}
};
// Waits for the user agent's port, from the parent only, once.
addEventListener('message', function listen(event) {
	if (event.source !== parent || event.data?.type !== 'hypermap:connect' || !event.ports[0]) {
		return;
	}
	removeEventListener('message', listen);
	connectRealm(event.ports[0], { importModule: (url) => import(url), lock });
});
</script>`;

// The frame around the realm's: it opens the realm's, given its page, and
// from then on nothing can be loaded there again.
const wrapper = `<!doctype html>
<meta charset="utf-8">
<script type="module">
${restrict}
addEventListener('message', function listen(event) {
	if (event.source !== parent || event.data?.type !== 'hypermap:open' || !event.ports[0]) {
		return;
	}
	removeEventListener('message', listen);
	const iframe = document.createElement('iframe');
	iframe.setAttribute('sandbox', 'allow-scripts');
	iframe.setAttribute('referrerpolicy', 'no-referrer');
	iframe.addEventListener('load', () => {
		restrict("frame-src 'none'");
		// An opaque origin can only be addressed with '*'. The message
		// carries nothing but the port, and the frame runs our code.
		iframe.contentWindow.postMessage({ type: 'hypermap:connect' }, '*', [event.ports[0]]);
	}, { once: true });
	iframe[event.data.attribute] = event.data.page;
	document.body.append(iframe);
});
</script><body>`;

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

// The iframe attribute that loads a page, and its value.
const loading = (html, kind) => (kind === 'srcdoc'
	? { attribute: 'srcdoc', page: html }
	: { attribute: 'src', page: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` });
const load = (iframe, html, kind) => {
	const { attribute, page } = loading(html, kind);
	iframe[attribute] = page;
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
	load(iframe, wrapper, kind);
	iframe.addEventListener('load', () => {
		const channel = new MessageChannel();
		iframe.contentWindow.postMessage({ type: 'hypermap:open', ...loading(realmPage(scriptURL, origins), kind) }, '*', [channel.port2]);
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

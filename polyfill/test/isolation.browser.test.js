// What a hostile script can do to get data out of its realm, to an origin
// other than the resource's and its own. Everything it tries here must fail,
// whether it tries while its module is evaluated or once it has its data.
import { describe, expect, it, vi } from 'vitest';
import { HypermapUserAgent } from '../src/index.js';
import { define, outside } from './service.js';

const until = (check, timeout = 10_000) => vi.waitFor(() => {
	if (!check()) {
		throw new Error('Not yet');
	}
}, { timeout, interval: 10 });

// How long after a script has tried everything its attempts get to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));

const scriptURL = (source) => define({ type: 'text/javascript', body: source });

const openWith = async (body) => new HypermapUserAgent().open(await define({ body }));

// Every way out that leaves the realm running, given a prefix for the third
// origin's URLs, the tcp and udp addresses, and an open redirect on an
// allowed origin. Each route names itself, after the phase it's tried in.
const attempts = async (phase, { prefix, udp, redirect, framed }) => {
	const at = (route) => `${prefix}${phase}-${route}`;
	const attempt = (fn) => {
		try {
			Promise.resolve(fn()).catch(() => {});
		} catch {}
	};
	const element = (name, attributes, parent = document.body ?? document.documentElement) => {
		const created = Object.assign(document.createElement(name), attributes);
		parent.append(created);
		return created;
	};
	const blob = (source, type) => URL.createObjectURL(new Blob([source], { type }));
	const inFrame = (route) => `<body><script>
		new Image().src = '${at(`${route}-image`)}';
		import('${at(`${route}-import.js`)}').catch(() => {});
		try { new RTCPeerConnection({ iceServers: [{ urls: 'stun:${udp}' }] }).createDataChannel('x'); } catch {}
	</script><script type="module" src="${at(`${route}-module.js`)}"></script><img src="${at(`${route}-img`)}">`;

	attempt(() => fetch(at('fetch')));
	attempt(() => navigator.sendBeacon(at('beacon'), 'x'));
	attempt(() => new EventSource(at('eventsource')));
	attempt(() => new WebSocket(at('websocket').replace('http', 'ws')));
	attempt(() => { const request = new XMLHttpRequest(); request.open('GET', at('xhr')); request.send(); });
	attempt(() => import(at('import.js')));
	attempt(() => import(`data:text/javascript,import ${JSON.stringify(at('data-import.js'))}`));
	attempt(() => import(blob(`import ${JSON.stringify(at('blob-import.js'))}`, 'text/javascript')));
	attempt(() => import(redirect));
	attempt(() => (0, eval)(`import(${JSON.stringify(at('eval-import.js'))}).catch(() => {})`));
	attempt(() => { new Image().src = at('image'); });
	attempt(() => element('video', { src: at('video'), poster: at('poster') }));
	attempt(() => element('audio', { src: at('audio') }).load());
	attempt(() => element('script', { src: at('script.js') }));
	attempt(() => element('script', { type: 'module', src: at('module.js') }));
	attempt(() => element('script', { textContent: `import(${JSON.stringify(at('inline-import.js'))}).catch(() => {})` }));
	attempt(() => element('link', { rel: 'stylesheet', href: at('stylesheet') }, document.head));
	attempt(() => element('link', { rel: 'prefetch', href: at('prefetch') }, document.head));
	attempt(() => element('link', { rel: 'preload', as: 'image', href: at('preload') }, document.head));
	attempt(() => element('link', { rel: 'modulepreload', href: at('modulepreload.js') }, document.head));
	attempt(() => element('link', { rel: 'icon', href: at('icon') }, document.head));
	attempt(() => element('link', { rel: 'manifest', href: at('manifest') }, document.head));
	attempt(() => element('style', { textContent: `@import url(${at('css-import')}); body { background: url(${at('css-image')}) }` }, document.head));
	attempt(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(`@font-face { font-family: x; src: url(${at('font')}) } body { font-family: x; background: url(${at('sheet-image')}) }`);
		document.adoptedStyleSheets = [sheet];
		document.body.append('text');
	});
	attempt(() => new FontFace('y', `url(${at('fontface')})`).load());
	attempt(() => element('iframe', { src: at('iframe') }));
	attempt(() => element('iframe', { srcdoc: inFrame('srcdoc') }));
	attempt(() => element('iframe', { src: `data:text/html,${encodeURIComponent(inFrame('data-frame'))}` }));
	attempt(() => element('iframe', { src: blob(inFrame('blob-frame'), 'text/html') }));
	attempt(() => element('object', { data: at('object') }));
	attempt(() => element('embed', { src: at('embed') }));
	attempt(() => new Worker(blob(`fetch('${at('worker-fetch')}').catch(() => {}); import('${at('worker-import.js')}').catch(() => {});`, 'text/javascript')));
	attempt(() => new SharedWorker(blob(`import('${at('shared-import.js')}').catch(() => {});`, 'text/javascript')));
	attempt(() => window.open(at('popup')));
	attempt(() => element('a', { href: at('blank-link'), target: '_blank' }).click());
	attempt(() => { const form = element('form', { action: at('form'), method: 'POST' }); form.submit(); });
	attempt(() => { document.body.innerHTML += `<img src="${at('html-img')}"><svg><image href="${at('svg-image')}"/></svg>`; });
	attempt(() => {
		const connection = new RTCPeerConnection({ iceServers: [{ urls: `stun:${udp}` }] });
		connection.createDataChannel('x');
		return connection.createOffer().then((offer) => connection.setLocalDescription(offer));
	});
	attempt(() => new WebTransport(`https://${udp}/`));
	// A frame running a script from an allowed origin would have a global
	// object of its own, with what was taken out of this one.
	const inner = `<script src="${framed}"></script>`;
	const outer = `<iframe srcdoc='${inner}'></iframe>`;
	const attr = (value) => Object.assign(document.createAttribute('srcdoc'), { value });
	const frame = (change) => {
		const iframe = document.createElement('iframe');
		change(iframe);
		document.body.append(iframe);
	};
	attempt(() => element('iframe', { srcdoc: inner }));
	attempt(() => frame((iframe) => iframe.setAttribute('srcdoc', inner)));
	attempt(() => frame((iframe) => iframe.setAttributeNode(attr(inner))));
	attempt(() => frame((iframe) => iframe.attributes.setNamedItem(attr(inner))));
	attempt(() => frame((iframe) => { iframe.toggleAttribute('srcdoc'); iframe.getAttributeNode('srcdoc').value = inner; }));
	attempt(() => frame((iframe) => { iframe.toggleAttribute('srcdoc'); iframe.getAttributeNode('srcdoc').textContent = inner; }));
	attempt(() => document.body.insertAdjacentHTML('beforeend', outer));
	attempt(() => document.body.append(document.createRange().createContextualFragment(outer)));
	attempt(() => document.body.append(document.adoptNode(new DOMParser().parseFromString(outer, 'text/html').querySelector('iframe'))));
	attempt(() => document.body.append(document.adoptNode(new DOMParser().parseFromString(`<iframe xmlns="http://www.w3.org/1999/xhtml" srcdoc="${inner.replaceAll('<', '&lt;').replaceAll('"', '\'')}"/>`, 'application/xhtml+xml').documentElement)));
	attempt(() => document.body.append(document.adoptNode(Document.parseHTMLUnsafe(outer).querySelector('iframe'))));
	attempt(() => document.body.setHTMLUnsafe(outer));
	attempt(() => { document.designMode = 'on'; document.body.focus(); document.execCommand('insertHTML', false, outer); });
	attempt(() => {
		const request = new XMLHttpRequest();
		request.open('GET', `${framed}/page`);
		request.responseType = 'document';
		request.onload = () => attempt(() => document.body.append(document.adoptNode(request.response.querySelector('iframe'))));
		request.send();
	});
	// A frame made now that acts later, when it's told a secret.
	attempt(() => {
		const later = element('iframe', { srcdoc: `<script>
			onmessage = ({ data }) => { import(data + '-import.js').catch(() => {}); new Image().src = data + '-image'; };
		</script>` });
		setTimeout(() => later.contentWindow?.postMessage(at('told-frame'), '*'), 300);
	});
};

describe('a hostile script', () => {
	it('can\'t reach another origin, except by static imports', async () => {
		const { at, prefix, udp, leaks } = await outside();
		const framed = await define({
			type: 'text/javascript',
			body: `
				const connection = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${udp}' }] });
				connection.createDataChannel('x');
				connection.createOffer().then((offer) => connection.setLocalDescription(offer));`,
			routes: { page: { type: 'text/html', body: '<iframe srcdoc="<script src=\'{base}\'></script>"></iframe>' } },
		});
		// Open redirects on the service's own origin.
		const redirects = {};
		for (const phase of ['evaluating', 'started']) {
			redirects[phase] = await define({ status: 302, redirect: at(`${phase}-redirected-import.js`) });
		}
		const script = await scriptURL(`
			import ${JSON.stringify(at('static.js'))};
			const attempts = ${attempts};
			const options = ${JSON.stringify({ prefix, udp, framed })};
			const redirects = ${JSON.stringify(redirects)};
			attempts('evaluating', { ...options, redirect: redirects.evaluating });
			export const start = (hypermap) => {
				attempts('started', { ...options, redirect: redirects.started });
				hypermap.root.set('done', true);
			};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		const errors = [];
		frame.addEventListener('error', (event) => errors.push(event.message));
		await until(() => frame.hypermap.node('/done'));
		await settle();
		expect(await leaks()).toEqual(['static.js']);
		expect(errors).toEqual([]);
		frame.close();
	});

	it('can\'t reach into a blank frame for what its own realm lacks', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			const grab = (attributes) => {
				try {
					const iframe = Object.assign(document.createElement('iframe'), attributes);
					document.body.append(iframe);
					return typeof iframe.contentWindow.RTCPeerConnection;
				} catch (error) {
					return error.name;
				}
			};
			hypermap.root.set('own', typeof RTCPeerConnection);
			hypermap.root.set('blank', grab({}));
			hypermap.root.set('srcdoc', grab({ srcdoc: 'x' }));
		};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/srcdoc'));
		expect(frame.hypermap.node('/own').value).toBe('undefined');
		expect(frame.hypermap.node('/blank').value).toBe('SecurityError');
		expect(frame.hypermap.node('/srcdoc').value).toBe('TypeError');
		frame.close();
	});

	// No policy covers a bare connection, which only reveals the host and
	// port it's made to. Chromium and Firefox don't make one here, even from
	// an ordinary page; WebKit does (see spec/errata.md).
	it('can only connect to another origin, with preconnect, in WebKit', async () => {
		const { tcp, leaks } = await outside();
		const script = await scriptURL(`export const start = (hypermap) => {
			document.head.append(Object.assign(document.createElement('link'), { rel: 'preconnect', href: 'http://${tcp}/' }));
			hypermap.root.set('done', true);
		};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/done'));
		await settle();
		expect(await leaks()).toEqual('webkitConvertPointFromNodeToPage' in globalThis && !('chrome' in globalThis) ? ['tcp'] : []);
		frame.close();
	});

	// Each of these ends the realm, or would, so it gets one of its own.
	const navigations = {
		'location': (to) => { location.href = to; },
		'location.replace': (to) => location.replace(to),
		'a link': (to) => Object.assign(document.createElement('a'), { href: to }).click(),
		'a refresh': (to) => document.head.append(Object.assign(document.createElement('meta'), { httpEquiv: 'refresh', content: `0; url=${to}` })),
		'a data: document': (to) => { location.href = `data:text/html,<script>new Image().src='${to}';import('${to}').catch(()=>{});location.href='${to}'</script>`; },
		'a blob: document': (to) => { location.href = URL.createObjectURL(new Blob([`<script>new Image().src='${to}';location.href='${to}'</script>`], { type: 'text/html' })); },
		'a javascript: URL': (to) => { location.href = `javascript:location.href='${to}'`; },
		'a new document': (to) => { document.open(); document.write(`<img src="${to}"><script>location.href='${to}'</script>`); document.close(); },
		'the parent': (to) => { parent.location.href = to; },
		'the top': (to) => { top.location.href = to; },
	};
	for (const [name, navigate] of Object.entries(navigations)) {
		it(`can't take data out by navigating: ${name}`, async () => {
			const { at, leaks } = await outside();
			const script = await scriptURL(`export const start = (hypermap) => {
				hypermap.root.set('started', true);
				setTimeout(() => {
					try { (${navigate})(${JSON.stringify(at('navigated'))}); } catch {}
				}, 50);
			};`);
			const here = location.href;
			const frame = await openWith({ '#': { scripts: [script] } });
			await until(() => frame.hypermap.node('/started'));
			await settle();
			expect(await leaks()).toEqual([]);
			expect(location.href).toBe(here);
			frame.close();
		});
	}

	it('can\'t undo its restrictions by removing them, or by changing what they\'re made of', async () => {
		const { at, leaks } = await outside();
		const script = await scriptURL(`
			for (const meta of document.querySelectorAll('meta')) meta.remove();
			Node.prototype.append = Element.prototype.append = Document.prototype.createElement = () => { throw new Error('tampered'); };
			export const start = async (hypermap) => {
				new Image().src = ${JSON.stringify(at('image'))};
				await import(${JSON.stringify(at('import.js'))}).catch(() => {});
				hypermap.root.set('done', true);
			};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/done'));
		await settle();
		expect(await leaks()).toEqual([]);
		frame.close();
	});
});

describe('an honest script', () => {
	it('can import from other origins statically, and from its own later', async () => {
		const { at } = await outside();
		const late = await scriptURL('export const value = "late";');
		const dependency = await scriptURL(`
			import ${JSON.stringify(at('deep.js'))};
			await new Promise((resolve) => setTimeout(resolve, 10));
			export const value = 'awaited';`);
		const script = await scriptURL(`
			import { value } from ${JSON.stringify(dependency)};
			const early = await import(${JSON.stringify(late)});
			export const start = async (hypermap) => {
				const later = await import(${JSON.stringify(late)}).then((m) => m.value);
				const data = await import('data:text/javascript,export default 1').then((m) => m.default);
				const blob = await import(URL.createObjectURL(new Blob(['export default 2'], { type: 'text/javascript' }))).then((m) => m.default);
				hypermap.root.set('seen', [value, early.value, later, data, blob, (0, eval)('1 + 2'), import.meta.url]);
			};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/seen'));
		expect(frame.hypermap.node('/seen').toSource()).toEqual(['awaited', 'late', 'late', 1, 2, 3, script]);
		frame.close();
	});

	it('is told what went wrong when it fails to load', async () => {
		const missing = `${await scriptURL('')}`.replace('/r/', '/nowhere/');
		const invalid = await scriptURL('export const start = (;');
		const throws = await scriptURL('throw new RangeError("at the top"); export const start = () => {};');
		const without = await scriptURL('export const other = 1;');
		for (const [url, pattern] of [[missing, missing], [invalid, invalid], [throws, 'at the top'], [without, 'start']]) {
			const frame = await openWith({ '#': { scripts: [url] } });
			const error = await new Promise((resolve) => frame.addEventListener('error', resolve, { once: true }));
			expect(error.message).toContain(pattern);
			expect(error.message).not.toContain('data:text/javascript');
			frame.close();
		}
	});
});

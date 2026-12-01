// The user agent interface: what embedding pages use to open resources,
// navigate and hold authority. Scripts never see any of it.

import { isPlainObject } from './attributes.js';
import { discard, Hypermap, setActivation, setUrl } from './hypermap.js';
import { build, HypermapList, HypermapMap, isControl } from './nodes.js';
import { createIframeRealm } from './sandbox/frame.js';
import { ScriptHost } from './scripts.js';

const mediaType = 'application/vnd.hypermap+json';

const frameToken = Symbol('HypermapFrame');

const isHypermapResponse = (response) =>
	(response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase() === mediaType;

const invalidState = (message) => new DOMException(message, 'InvalidStateError');

// No credentials, no referrer: HyperMap has no ambient authority (#33).
const requestOptions = {
	credentials: 'omit',
	referrerPolicy: 'no-referrer',
	mode: 'cors',
	redirect: 'follow',
};

// A capability is a string (the default profile) or { profile, token }.
const readCapability = (value) => {
	if (typeof value === 'string') {
		return value;
	}
	if (isPlainObject(value) && typeof value.profile === 'string' && typeof value.token === 'string') {
		return Object.freeze({ ...value });
	}
	return null;
};

// A control's form data: its contents, without # at any depth.
const formData = (control) => {
	const data = control.toSource();
	const stack = [data];
	while (stack.length > 0) {
		const value = stack.pop();
		if (Array.isArray(value)) {
			stack.push(...value.filter((item) => item !== null && typeof item === 'object'));
		} else if (value !== null && typeof value === 'object') {
			delete value['#'];
			stack.push(...Object.values(value).filter((item) => item !== null && typeof item === 'object'));
		}
	}
	return data;
};

const methodOf = (control) => control.getAttribute('method') ?? 'GET';

const requestTarget = (control, base) => {
	try {
		return new URL(control.getAttribute('href'), base).href;
	} catch {
		return null;
	}
};

const queryValue = (value) => {
	if (value === null) {
		return '';
	}
	return typeof value === 'object' ? JSON.stringify(value) : String(value);
};

export class HypermapUserAgent {
	#options;

	constructor(options = {}) {
		this.#options = Object.freeze({ sandboxURL: options.sandboxURL ?? null });
	}

	get options() {
		return this.#options;
	}

	// Opens a resource in a new frame, once it has loaded.
	async open(url) {
		const frame = new HypermapFrame(frameToken, this);
		await frame.navigate(url);
		return frame;
	}
}

export class HypermapFrame extends EventTarget {
	#agent;
	#hypermap = null;
	#status = 0;
	#entries = [];
	#index = -1;
	#controller = null;
	#capabilities = new WeakMap();
	#closed = false;
	#scripts = null;
	// Resource hints for the current resource: early fetches by URL, and
	// preconnect links in the embedding document.
	#hints = new Map();
	#hintLinks = [];
	#hintController = null;

	constructor(token, agent) {
		super();
		if (token !== frameToken) {
			throw new TypeError('Illegal constructor: use navigator.hypermap.open()');
		}
		this.#agent = agent;
	}

	get hypermap() {
		return this.#hypermap;
	}

	get url() {
		return this.#hypermap?.url ?? null;
	}

	get status() {
		return this.#status;
	}

	get closed() {
		return this.#closed;
	}

	get canGoBack() {
		return this.#index > 0;
	}

	get canGoForward() {
		return this.#index < this.#entries.length - 1;
	}

	capabilityFor(target) {
		const node = this.#hypermap?.node(target);
		return node ? this.#capabilityOf(this.#hypermap, node) : null;
	}

	// A capability applies only to the request it was issued for: the URL and
	// method its control had when the resource was parsed. Once either
	// changes, whether by the client or a script, it isn't presented.
	#capabilityOf(hypermap, control) {
		const held = this.#capabilities.get(control);
		if (!held || held.url !== requestTarget(control, hypermap.url) || held.method !== methodOf(control)) {
			return null;
		}
		return held.capability;
	}

	async navigate(url) {
		this.#checkOpen();
		const base = this.url ?? globalThis.location?.href;
		await this.#load({ url: new URL(url, base), method: 'GET' }, (final) => this.#push(final));
	}

	async back() {
		this.#checkOpen();
		if (!this.canGoBack) {
			throw invalidState('There is no earlier entry in this frame\'s history');
		}
		await this.#traverse(this.#index - 1);
	}

	async forward() {
		this.#checkOpen();
		if (!this.canGoForward) {
			throw invalidState('There is no later entry in this frame\'s history');
		}
		await this.#traverse(this.#index + 1);
	}

	close() {
		if (this.#closed) {
			return;
		}
		this.#closed = true;
		this.#controller?.abort();
		this.#scripts?.destroy();
		this.#scripts = null;
		this.#clearHints();
		if (this.#hypermap) {
			discard(this.#hypermap);
		}
		this.#hypermap = null;
		this.dispatchEvent(new Event('close'));
	}

	#checkOpen() {
		if (this.#closed) {
			throw invalidState('This frame has been closed');
		}
	}

	#push(url) {
		this.#entries = [...this.#entries.slice(0, this.#index + 1), url];
		this.#index = this.#entries.length - 1;
	}

	async #traverse(index) {
		await this.#load({ url: new URL(this.#entries[index]), method: 'GET' }, (final) => {
			this.#entries[index] = final;
			this.#index = index;
		});
	}

	// Fetches a resource and, if it's a HyperMap, commits it to the frame.
	async #load({ url, method, body, headers = {} }, record) {
		this.#controller?.abort();
		const controller = new AbortController();
		this.#controller = controller;
		const { signal } = controller;

		const hinted = method === 'GET' && body === undefined && Object.keys(headers).length === 0
			? this.#hints.get(url.href)
			: undefined;
		this.#hints.delete(url.href);
		const response = (hinted && await hinted.catch(() => null))
			?? await fetch(url, { method, body, headers: { Accept: mediaType, ...headers }, ...requestOptions, signal });
		if (response.status === 204 || response.status === 205) {
			return;
		}
		if (!isHypermapResponse(response)) {
			throw new TypeError(`${response.url} responded with ${response.status} and isn't a HyperMap resource`);
		}
		const json = JSON.parse(await response.text());
		signal.throwIfAborted();
		if (!isPlainObject(json)) {
			throw new TypeError('The top level of a HyperMap resource must be an object');
		}
		const capabilities = new WeakMap();
		const root = build(json, (node, raw) => {
			const capability = node instanceof HypermapMap && Object.hasOwn(raw, 'capability')
				? readCapability(raw.capability)
				: null;
			if (capability) {
				capabilities.set(node, { capability, url: requestTarget(node, response.url), method: methodOf(node) });
			}
		});

		const hypermap = new Hypermap(root);
		setUrl(hypermap, response.url);
		setActivation(hypermap, (control) => this.#activate(hypermap, control));
		if (this.#hypermap) {
			discard(this.#hypermap);
		}
		this.#hypermap = hypermap;
		this.#capabilities = capabilities;
		this.#status = response.status;
		record(response.url);
		this.#startHints(hypermap);
		this.#scripts?.destroy();
		const scripts = new ScriptHost(hypermap, {
			createRealm: (url, origins) => createIframeRealm(url, origins),
			onError: (error) => this.#reportScriptError(error),
		});
		this.#scripts = scripts;
		this.dispatchEvent(new Event('navigate'));
		scripts.start().then(() => {
			if (this.#scripts === scripts) {
				this.dispatchEvent(new Event('load'));
			}
		});
	}

	// prefetch, preload and preconnect: hints, so ignoring them only changes
	// performance. Only GET controls without form data are fetched early,
	// since their URL is the one activation will request.
	#startHints(hypermap) {
		this.#clearHints();
		const controller = new AbortController();
		this.#hintController = controller;
		const stack = [hypermap.root];
		while (stack.length > 0) {
			const node = stack.pop();
			if (node instanceof HypermapMap) {
				stack.push(...node.values());
				const rels = node.getAttribute('rels');
				if (isControl(node) && Array.isArray(rels) && node.hasAttribute('href')) {
					this.#hint(node, rels, hypermap.url, controller.signal);
				}
			} else if (node instanceof HypermapList) {
				stack.push(...node);
			}
		}
	}

	#hint(control, rels, base, signal) {
		let url;
		try {
			url = new URL(control.getAttribute('href'), base);
		} catch {
			return;
		}
		const isGet = (control.getAttribute('method') ?? 'GET') === 'GET';
		const early = rels.includes('preload') ? 'high' : rels.includes('prefetch') ? 'low' : null;
		if (early && isGet && control.size === 0 && !this.#hints.has(url.href)) {
			const response = fetch(url, { headers: { Accept: mediaType }, ...requestOptions, priority: early === 'low' ? 'low' : 'auto', signal });
			response.catch(() => {});
			this.#hints.set(url.href, response);
		}
		if (rels.includes('preconnect') && globalThis.document?.head) {
			const link = globalThis.document.createElement('link');
			link.rel = 'preconnect';
			link.href = url.origin;
			link.dataset.hypermapHint = '';
			globalThis.document.head.append(link);
			this.#hintLinks.push(link);
		}
	}

	#clearHints() {
		this.#hintController?.abort();
		this.#hintController = null;
		this.#hints.clear();
		for (const link of this.#hintLinks) {
			link.remove();
		}
		this.#hintLinks = [];
	}

	#reportScriptError(error) {
		const event = typeof ErrorEvent === 'function'
			? new ErrorEvent('error', { error, message: error.message })
			: Object.assign(new Event('error'), { error });
		this.dispatchEvent(event);
	}

	async #activate(hypermap, control) {
		if (hypermap !== this.#hypermap) {
			throw invalidState('This Hypermap has been replaced by navigation');
		}
		const url = new URL(control.getAttribute('href'), hypermap.url);
		const method = methodOf(control);
		const data = formData(control);
		const headers = {};
		let body;
		if (method === 'GET') {
			for (const key of Object.keys(data)) {
				url.searchParams.set(key, queryValue(data[key]));
			}
		} else {
			body = JSON.stringify(data);
			headers['Content-Type'] = 'application/json';
		}
		const capability = this.#capabilityOf(hypermap, control);
		if (typeof capability === 'string') {
			headers.Authorization = `Biscuit ${capability}`;
		}
		await this.#load({ url, method, body, headers }, (final) => this.#push(final));
	}
}

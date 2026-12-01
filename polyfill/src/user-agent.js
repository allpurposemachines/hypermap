// The user agent interface: what embedding pages use to open resources,
// navigate and hold authority. Scripts never see any of it.

import { isPlainObject } from './attributes.js';
import { discard, Hypermap, setActivation, setUrl } from './hypermap.js';
import { build, HypermapMap } from './nodes.js';
import { createIframeRealm } from './sandbox/frame.js';
import { ScriptHost } from './scripts.js';

const mediaType = 'application/vnd.hypermap+json';

const frameToken = Symbol('HypermapFrame');

const isHypermapResponse = (response) =>
	(response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase() === mediaType;

const invalidState = (message) => new DOMException(message, 'InvalidStateError');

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
		return (node && this.#capabilities.get(node)) ?? null;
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

		const response = await fetch(url, {
			method,
			body,
			headers: { Accept: mediaType, ...headers },
			credentials: 'omit',
			referrerPolicy: 'no-referrer',
			mode: 'cors',
			redirect: 'follow',
			signal,
		});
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
				capabilities.set(node, capability);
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
		const method = control.getAttribute('method') ?? 'GET';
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
		const capability = this.#capabilities.get(control);
		if (typeof capability === 'string') {
			headers.Authorization = `Biscuit ${capability}`;
		}
		await this.#load({ url, method, body, headers }, (final) => this.#push(final));
	}
}

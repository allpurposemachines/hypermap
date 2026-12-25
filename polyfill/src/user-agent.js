// The user agent interface: what embedding pages use to open resources,
// navigate and hold authority. Scripts never see any of it.

import { discard, Hypermap, setActivation, setUrl } from './hypermap.js';
import { HypermapList, HypermapMap, isControl } from './nodes.js';
import { activationRequest, capabilityFor, controlFor, parseResource } from './resource.js';
import { createIframeRealm } from './sandbox/frame.js';
import { ScriptHost } from './scripts.js';
import { ScriptServices, defaultStore } from './services.js';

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

// Set from the class's static block, for frames.
let servicesOf;

export class HypermapUserAgent {
	#options;
	// Locks, broadcast channels and storage for scripts, shared by this user
	// agent's frames, by scope.
	#services = new ScriptServices({ store: defaultStore() });

	static {
		servicesOf = (agent) => agent.#services;
	}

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
		return node ? capabilityFor(this.#capabilities, node, this.#hypermap.url) : null;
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

	// One method per navigation relation type, as a person following "next
	// page" or "up" would. Clients never name relation types: those are for
	// the user agent (spec: Relation Types).
	next() { return this.#follow('next'); }
	prev() { return this.#follow('prev'); }
	first() { return this.#follow('first'); }
	last() { return this.#follow('last'); }
	up() { return this.#follow('up'); }
	collection() { return this.#follow('collection'); }

	// Uses the first control in tree order whose rels include rel.
	async #follow(rel) {
		this.#checkOpen();
		const hypermap = this.#hypermap;
		const control = hypermap && controlFor(hypermap.root, rel);
		if (!control) {
			throw new DOMException(`There is no control with the relation type ${rel}`, 'NotFoundError');
		}
		await hypermap.use(control);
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
		const { root, capabilities } = parseResource(await response.text(), response.url);
		signal.throwIfAborted();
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
			services: servicesOf(this.#agent),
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
		const { method, url, headers, body } = activationRequest(control, hypermap.url, this.#capabilities);
		await this.#load({ url: new URL(url), method, body: body ?? undefined, headers }, (final) => this.#push(final));
	}
}

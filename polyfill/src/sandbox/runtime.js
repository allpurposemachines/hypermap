// The runtime inside a script sandbox: one realm per script URL, with an
// instance of the script for every node that declares it. It talks to the
// user agent over a single MessagePort.

import { HypermapInputEvent, HypermapUseEvent } from '../events.js';
import { discard, Hypermap, setHooks, setUrl } from '../hypermap.js';
import { HypermapList, HypermapMap, HypermapNode, HypermapValue } from '../nodes.js';
import { HypermapMutationObserver, HypermapMutationRecord } from '../observer.js';
import { Replica } from '../sync.js';
import { createProvided } from './provided.js';

// The Hypermap interface, which scripts get as globals. The user agent
// interface (navigator.hypermap, HypermapFrame) is for pages only.
export const scriptGlobals = {
	Hypermap,
	HypermapNode,
	HypermapMap,
	HypermapList,
	HypermapValue,
	HypermapUseEvent,
	HypermapInputEvent,
	HypermapMutationObserver,
	HypermapMutationRecord,
};

export const installGlobals = (global = globalThis) => {
	for (const [name, value] of Object.entries(scriptGlobals)) {
		Object.defineProperty(global, name, { value, writable: true, configurable: true });
	}
};

const errorFrom = ({ name, message }) => {
	if (name === 'TypeError' || name === 'RangeError' || name === 'SyntaxError') {
		return new globalThis[name](message);
	}
	return new DOMException(message, name);
};

export const describeError = (error) => ({
	name: error?.name ?? 'Error',
	message: String(error?.message ?? error),
});

export class SandboxRuntime {
	#port;
	#importModule;
	#module = null;
	#instances = new Map();
	#acts = new Map();
	#nextAct = 0;

	#other;

	// other(message) takes messages the runtime doesn't handle itself.
	constructor(port, { importModule, other = () => false }) {
		this.#port = port;
		this.#importModule = importModule;
		this.#other = other;
		port.onmessage = (event) => this.#receive(event.data);
	}

	#post(message) {
		this.#port.postMessage(message);
	}

	#receive(message) {
		switch (message?.type) {
			case 'load':
				return this.#load(message.url);
			case 'start':
				return this.#start(message);
			case 'sync':
				return this.#instances.get(message.id)?.replica.receive(message.items);
			case 'stop':
				return this.#stop(message.id);
			case 'event':
				return this.#event(message);
			case 'act-result':
				return this.#actResult(message);
			default:
				if (message !== null && typeof message === 'object') {
					this.#other(message);
				}
		}
	}

	async #load(url) {
		try {
			const module = await this.#importModule(url);
			if (typeof module?.start !== 'function') {
				throw new TypeError(`${url} doesn't export a start function`);
			}
			this.#module = module;
			this.#post({ type: 'loaded' });
		} catch (error) {
			this.#post({ type: 'loaded', error: describeError(error) });
		}
	}

	#start({ id, snapshot, unready, url }) {
		const replica = new Replica(snapshot, (ops) => this.#post({ type: 'ops', id, ops }), { unready });
		const hypermap = new Hypermap(replica.root);
		setUrl(hypermap, url);
		setHooks(hypermap, {
			actor: {
				input: (path, value) => this.#act(id, { action: 'input', path, value }),
				use: (path, data) => this.#act(id, { action: 'use', path, data }),
			},
		});
		const controller = new AbortController();
		this.#instances.set(id, { replica, hypermap, controller });
		let result;
		try {
			result = this.#module.start(hypermap, { signal: controller.signal });
		} catch (error) {
			this.#report(id, error);
		}
		// What it has set up so far goes first, for the scripts below it, which
		// the user agent starts now.
		replica.flush();
		this.#post({ type: 'started', id });
		this.#settle(id, replica, result);
	}

	// Says when a script's start() has settled, after what it changed.
	async #settle(id, replica, result) {
		try {
			await result;
		} catch (error) {
			this.#report(id, error);
		}
		if (!replica.closed) {
			replica.flush();
			this.#post({ type: 'settled', id });
		}
	}

	#report(id, error) {
		this.#post({ type: 'error', id, error: describeError(error) });
	}

	#stop(id) {
		const instance = this.#instances.get(id);
		if (!instance) {
			this.#post({ type: 'stopped', id });
			return;
		}
		this.#instances.delete(id);
		instance.replica.close();
		discard(instance.hypermap);
		try {
			instance.controller.abort();
		} finally {
			this.#post({ type: 'stopped', id });
		}
	}

	#event({ id, eventId, path, kind, value }) {
		const instance = this.#instances.get(id);
		const node = instance?.replica.nodeAt(path);
		let canceled = false;
		if (node) {
			const event = kind === 'use' ? new HypermapUseEvent() : new HypermapInputEvent(kind, { value });
			canceled = !node.dispatchEvent(event);
		}
		this.#post({ type: 'event-result', eventId, canceled });
	}

	#act(id, request) {
		const instance = this.#instances.get(id);
		// The user agent must see this script's earlier writes first.
		instance?.replica.flush();
		const actId = this.#nextAct++;
		return new Promise((resolve, reject) => {
			this.#acts.set(actId, { resolve, reject });
			this.#post({ type: 'act', id, actId, ...request });
		});
	}

	#actResult({ actId, ok, value, error }) {
		const act = this.#acts.get(actId);
		this.#acts.delete(actId);
		if (ok) {
			act?.resolve(value);
		} else {
			act?.reject(errorFrom(error));
		}
	}
}

const moduleFrom = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

// Imports a script's module, calling lock once its static imports have been
// fetched and before any of its code runs. Static imports can come from
// anywhere, since their URLs can't depend on anything the script knows; from
// lock on, the host keeps the realm to its own origins. It works because a
// module graph is fetched and linked whole before any of it is evaluated,
// and then in order, so the module that calls lock, the first import here,
// is evaluated first.
const importLocked = async (url, { importModule, lock, global }) => {
	const name = '__hypermapLock';
	Object.defineProperty(global, name, {
		configurable: true,
		value: () => {
			delete global[name];
			lock();
		},
	});
	const entry = moduleFrom(`import ${JSON.stringify(moduleFrom(`${name}()`))};import * as script from ${JSON.stringify(url)};export{script}`);
	try {
		return (await importModule(entry)).script;
	} catch (error) {
		// Engines name the module they were asked for, which was ours.
		if (String(error?.message).includes(entry)) {
			throw new TypeError(error.message.replaceAll(entry, url));
		}
		throw error;
	}
};

// A host's entry point: installs the Hypermap interface in the realm's
// global object and serves the user agent on port. port needs postMessage()
// and onmessage, carrying JSON-compatible messages; importModule(url) loads
// a module; and lock() keeps the realm, from then on, from loading anything
// from origins other than its own. Nothing here is specific to a host.
export const connect = (port, { importModule, lock, global = globalThis }) => {
	installGlobals(global);
	const provided = createProvided({
		post: (message) => port.postMessage(message),
		DOMException: global.DOMException ?? globalThis.DOMException,
		EventTarget: global.EventTarget ?? globalThis.EventTarget,
		Event: global.Event ?? globalThis.Event,
		MessageEvent: global.MessageEvent ?? globalThis.MessageEvent,
	});
	installProvided(global, provided);
	return new SandboxRuntime(port, {
		importModule: lock ? (url) => importLocked(url, { importModule, lock, global }) : importModule,
		other: provided.receive,
	});
};

// Puts the provided APIs where the web has them, replacing an opaque
// sandbox's own, which are isolated or throw.
const installProvided = (global, { Lock, LockManager, BroadcastChannel, StorageArea, locks, storage }) => {
	const define = (target, name, value) => Object.defineProperty(target, name, { value, writable: true, configurable: true });
	define(global, 'Lock', Lock);
	define(global, 'LockManager', LockManager);
	define(global, 'BroadcastChannel', BroadcastChannel);
	define(global, 'StorageArea', StorageArea);
	define(global, 'storage', storage);
	if (global.navigator === undefined) {
		define(global, 'navigator', {});
	}
	Object.defineProperty(global.navigator, 'locks', { value: locks, configurable: true, enumerable: true });
};

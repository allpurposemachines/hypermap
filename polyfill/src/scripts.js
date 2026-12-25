// The user agent's side of scripts: finds the nodes that declare scripts,
// runs an instance for each in a realm per script URL, keeps their replicas
// in sync, and relays client events and scripts' actions.

import { setHooks, useForScript } from './hypermap.js';
import { addTap } from './observer.js';
import { parsePointer } from './pointer.js';
import { HypermapList, HypermapMap } from './nodes.js';
import { describeError } from './sandbox/runtime.js';
import { originOf, ScriptServices, scopeOf } from './services.js';
import { Upstream } from './sync.js';

// How long a sandbox gets to run its scripts' abort handlers before it's
// removed.
const stopGrace = 1000;

const errorFrom = ({ name, message }, url) => {
	const error = new Error(message.includes(url) ? message : `${url}: ${message}`);
	error.name = name;
	return error;
};

// The URLs in a scripts attribute.
const scriptURLs = (scripts, base) => {
	if (!Array.isArray(scripts)) {
		return [];
	}
	const urls = [];
	for (const script of scripts) {
		try {
			urls.push(new URL(script, base ?? undefined).href);
		} catch {
			// An invalid URL is skipped, like any other invalid value.
		}
	}
	return [...new Set(urls)];
};

const declaredScripts = (node, base) => scriptURLs(node.getAttribute('scripts'), base);

const descendants = (root) => {
	const nodes = [];
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		nodes.push(node);
		if (node instanceof HypermapMap) {
			stack.push(...node.values());
		} else if (node instanceof HypermapList) {
			stack.push(...node);
		}
	}
	return nodes;
};

export class ScriptHost {
	#hypermap;
	#createRealm;
	#onError;
	#eventTimeout;
	#activationTimeout;
	#realms = new Map();
	#instances = new Map();
	#byNode = new Map();
	#events = new Map();
	#nextId = 0;
	#nextEvent = 0;
	#untap;
	#changes = null;
	#destroyed = false;
	// The instance whose operations are being applied, and the last node they
	// removed.
	#actor = null;
	#removed = null;
	// Scripts that scripts declared but weren't allowed to: node -> URLs.
	#refused = new WeakMap();

	#services;

	// services provides locks, broadcast channels and storage; pages sharing
	// one share them, by scope.
	constructor(hypermap, { createRealm, services = new ScriptServices(), onError = () => {}, eventTimeout = 5000, activationTimeout = 5000 }) {
		this.#services = services;
		this.#hypermap = hypermap;
		this.#createRealm = createRealm;
		this.#onError = onError;
		this.#eventTimeout = eventTimeout;
		this.#activationTimeout = activationTimeout;
		setHooks(hypermap, { relay: (node, kind, value, activation) => this.#relay(node, kind, value, activation) });
		this.#untap = addTap(hypermap.root, (init) => this.#changed(init));
	}

	// Starts the scripts in the tree; resolves once they have all started or
	// failed.
	start() {
		return this.#startIn(this.#hypermap.root);
	}

	destroy() {
		if (this.#destroyed) {
			return;
		}
		this.#destroyed = true;
		this.#untap();
		setHooks(this.#hypermap, { relay: null });
		// The page is gone, so its locks and channels go at once, before the
		// realms' abort handlers run.
		for (const realm of this.#realms.values()) {
			realm.services?.close();
		}
		for (const instance of [...this.#instances.values()]) {
			this.#stop(instance);
		}
		this.#realms.clear();
	}

	#startIn(root) {
		const starts = [];
		for (const node of descendants(root)) {
			for (const url of declaredScripts(node, this.#hypermap.url)) {
				if (!this.#byNode.get(node)?.has(url) && !this.#refused.get(node)?.has(url)) {
					starts.push(this.#startInstance(node, url));
				}
			}
		}
		return Promise.allSettled(starts).then(() => {});
	}

	async #startInstance(node, url) {
		const instance = { id: this.#nextId++, node, url, upstream: null, realm: null, stopped: false, activation: null };
		this.#instances.set(instance.id, instance);
		if (!this.#byNode.has(node)) {
			this.#byNode.set(node, new Map());
		}
		this.#byNode.get(node).set(url, instance);
		try {
			const ready = this.#realm(url);
			const realm = this.#realms.get(url);
			realm.starting++;
			try {
				await ready;
			} finally {
				realm.starting--;
			}
			if (instance.stopped) {
				// Stopped while the realm was loading: it may now be unused.
				this.#retire(realm, null);
				return;
			}
			instance.realm = realm;
			realm.instances.add(instance);
			instance.upstream = new Upstream(node, (items) => realm.port.postMessage({ type: 'sync', id: instance.id, items }));
			const started = new Promise((resolve) => {
				instance.started = resolve;
			});
			realm.port.postMessage({ type: 'start', id: instance.id, snapshot: instance.upstream.snapshot, url: this.#hypermap.url });
			await started;
		} catch (error) {
			this.#onError(error);
			this.#stop(instance);
		}
	}

	#realm(url) {
		if (this.#realms.has(url)) {
			return this.#realms.get(url).ready;
		}
		const realm = { url, port: null, destroy: null, instances: new Set(), stopping: new Set(), starting: 0, retired: false, ready: null, loaded: null };
		realm.ready = (async () => {
			const origins = [...new Set([this.#hypermap.url, url].filter(Boolean).map((u) => new URL(u).origin))];
			const { port, destroy } = await this.#createRealm(url, origins);
			realm.port = port;
			realm.destroy = destroy;
			if (this.#destroyed) {
				destroy();
				throw new DOMException('The scripts were stopped', 'AbortError');
			}
			realm.services = this.#services.connect(scopeOf(this.#hypermap.url, url), (message) => port.postMessage(message));
			port.onmessage = (event) => this.#fromRealm(realm, event.data);
			try {
				await new Promise((resolve, reject) => {
					realm.loaded = { resolve, reject };
					port.postMessage({ type: 'load', url });
				});
			} catch (error) {
				// A script that can't load leaves nothing to keep.
				realm.retired = true;
				realm.services?.close();
				destroy();
				throw error;
			}
			return realm;
		})();
		this.#realms.set(url, realm);
		return realm.ready;
	}

	// Everything from a realm is untrusted: a script can patch its realm's
	// MessagePort and send anything. A realm may only speak for its own
	// instances and answer its own events.
	#fromRealm(realm, message) {
		if (message === null || typeof message !== 'object') {
			return;
		}
		if (realm.services?.receive(message)) {
			return;
		}
		const candidate = this.#instances.get(message.id);
		const instance = candidate?.realm === realm ? candidate : null;
		switch (message.type) {
			case 'loaded':
				if (message.error) {
					realm.loaded.reject(errorFrom(message.error, realm.url));
				} else {
					realm.loaded.resolve();
				}
				return;
			case 'started':
				return instance?.started?.();
			case 'stopped':
				return this.#retire(realm, message.id);
			case 'error':
				return this.#onError(errorFrom(message.error, realm.url));
			case 'ops':
				if (Array.isArray(message.ops) && instance?.upstream) {
					this.#actor = instance;
					try {
						instance.upstream.receive(message.ops);
					} finally {
						this.#actor = null;
						this.#removed = null;
					}
				}
				return;
			case 'act':
				if (instance) {
					this.#act(realm, instance, message);
				}
				return;
			case 'event-result': {
				const pending = this.#events.get(message.eventId);
				if (pending?.realm === realm) {
					this.#events.delete(message.eventId);
					pending.resolve(Boolean(message.canceled));
				}
				return;
			}
		}
	}

	async #act(realm, instance, { actId, action, path, value, data }) {
		let reply;
		try {
			if (!instance || instance.stopped || !this.#hypermap.node(instance.node)) {
				throw new DOMException('This script has stopped', 'InvalidStateError');
			}
			// Paths are relative to the script's node, and must be valid JSON
			// Pointers (empty or starting with /), so they can't reach out.
			parsePointer(path);
			const target = `${instance.node.path}${path}`;
			const granted = this.#activationOf(instance);
			const result = action === 'input'
				? await this.#hypermap.input(target, value)
				: await useForScript(this.#hypermap, target, data, () => this.#consumeActivation(instance, granted));
			reply = { ok: true, value: result };
		} catch (error) {
			reply = { ok: false, error: describeError(error) };
		}
		instance?.upstream?.flush();
		realm.port.postMessage({ type: 'act-result', actId, ...reply });
	}

	// A script may navigate the frame only with activation: given by a
	// client's use of a control in its subtree, lasting a while, and used up
	// by one navigation. That's the activation it had when it asked, or a
	// fresh one since.
	#activationOf(instance) {
		const activation = instance.activation;
		return activation && activation.until > Date.now() ? activation : null;
	}

	#consumeActivation(instance, granted) {
		const unused = granted && instance.activation === granted;
		if (!unused && !this.#activationOf(instance)) {
			throw new DOMException('A script can only navigate while handling a client\'s use', 'NotAllowedError');
		}
		instance.activation = null;
	}

	// Sends a client event to every script whose subtree holds the node, and
	// resolves to whether any of them canceled it. A client's use gives them
	// activation.
	async #relay(node, kind, value, activation = false) {
		const targets = [];
		const tokens = [];
		for (let current = node; current; current = current.parentNode) {
			for (const instance of this.#byNode.get(current)?.values() ?? []) {
				if (instance.upstream && !instance.stopped) {
					if (activation) {
						instance.activation = { until: Date.now() + this.#activationTimeout };
					}
					targets.push([instance, tokens.toReversed()]);
				}
			}
			tokens.push(current.key);
		}
		const results = await Promise.all(targets.map(([instance, path]) => this.#sendEvent(instance, path, kind, value)));
		return results.some(Boolean);
	}

	#sendEvent(instance, path, kind, value) {
		instance.upstream.flush();
		const eventId = this.#nextEvent++;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.#events.delete(eventId);
				resolve(false);
			}, this.#eventTimeout);
			this.#events.set(eventId, {
				realm: instance.realm,
				resolve: (canceled) => {
					clearTimeout(timer);
					resolve(canceled);
				},
			});
			instance.realm.port.postMessage({ type: 'event', id: instance.id, eventId, path, kind, value });
		});
	}

	#stop(instance) {
		if (instance.stopped) {
			return;
		}
		instance.stopped = true;
		this.#instances.delete(instance.id);
		const forNode = this.#byNode.get(instance.node);
		forNode?.delete(instance.url);
		if (forNode?.size === 0) {
			this.#byNode.delete(instance.node);
		}
		instance.started?.();
		instance.upstream?.close();
		const realm = instance.realm;
		if (realm) {
			realm.instances.delete(instance);
			realm.stopping.add(instance.id);
			realm.port.postMessage({ type: 'stop', id: instance.id });
			setTimeout(() => this.#retire(realm, instance.id), stopGrace);
		}
	}

	// Once a realm has no instances left, and they've all had their abort
	// handlers run (or the grace period is over), it's removed.
	#retire(realm, id) {
		realm.stopping.delete(id);
		if (realm.instances.size > 0 || realm.stopping.size > 0 || realm.starting > 0 || realm.retired || !realm.port) {
			return;
		}
		realm.retired = true;
		if (this.#realms.get(realm.url) === realm) {
			this.#realms.delete(realm.url);
		}
		realm.services?.close();
		realm.destroy?.();
	}

	// Batches changes to the tree and reconciles scripts in a microtask. What
	// a script may add is decided now, while it's known which script it is.
	#changed(init) {
		if (init.type === 'children') {
			const [added] = init.addedNodes ?? [];
			// A script's operations add only new nodes, except when they move one,
			// which brings its scripts with it.
			if (added && this.#actor && added !== this.#removed) {
				for (const node of descendants(added)) {
					this.#limit(node, []);
				}
			}
			this.#removed = init.removedNodes?.[0] ?? null;
			this.#queueChange((changes) => added && changes.added.push(added));
		} else if (init.type === 'attributes' && init.attributeName === 'scripts') {
			this.#limit(init.target, scriptURLs(init.oldValue, this.#hypermap.url));
			this.#queueChange((changes) => changes.scripts.push(init.target));
		}
	}

	// A script may add scripts only from origins it can reach. Otherwise it
	// could send data to any other, in the script's URL, and through a script
	// that can reach more than it can. before is what the node declared
	// already, which stays as it was.
	#limit(node, before) {
		const refusedBefore = this.#refused.get(node);
		if (!this.#actor && !refusedBefore) {
			return;
		}
		const refused = new Set();
		for (const url of declaredScripts(node, this.#hypermap.url)) {
			if (before.includes(url)) {
				if (refusedBefore?.has(url)) {
					refused.add(url);
				}
			} else if (this.#actor && !this.#reaches(this.#actor, url)) {
				refused.add(url);
				const error = new DOMException(`${this.#actor.url}: A script can't add ${url}, from an origin it can't reach`, 'NotAllowedError');
				this.#queueChange((changes) => changes.errors.push(error));
			}
		}
		if (refused.size > 0) {
			this.#refused.set(node, refused);
		} else {
			this.#refused.delete(node);
		}
	}

	#reaches(instance, url) {
		const origin = originOf(url);
		return origin !== null && [this.#hypermap.url, instance.url].some((from) => originOf(from) === origin);
	}

	#queueChange(update) {
		if (!this.#changes) {
			this.#changes = { added: [], scripts: [], errors: [] };
			queueMicrotask(() => this.#reconcile());
		}
		update(this.#changes);
	}

	#reconcile() {
		const { added, scripts, errors } = this.#changes;
		this.#changes = null;
		if (this.#destroyed) {
			return;
		}
		for (const instance of [...this.#instances.values()]) {
			if (!this.#hypermap.node(instance.node)) {
				this.#stop(instance);
			}
		}
		for (const node of scripts) {
			if (!this.#hypermap.node(node)) {
				continue;
			}
			const wanted = new Set(declaredScripts(node, this.#hypermap.url));
			for (const [url, instance] of [...(this.#byNode.get(node) ?? [])]) {
				if (!wanted.has(url)) {
					this.#stop(instance);
				}
			}
			this.#startIn(node);
		}
		for (const node of added) {
			if (this.#hypermap.node(node)) {
				this.#startIn(node);
			}
		}
		// Last, since whoever hears of an error may close the frame.
		for (const error of errors) {
			this.#onError(error);
		}
	}
}

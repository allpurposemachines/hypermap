// The user agent's side of scripts: finds the nodes that declare scripts,
// runs an instance for each in a realm per script URL, keeps their replicas
// in sync, and relays client events and scripts' actions.

import { setHooks, useForScript } from './hypermap.js';
import { addTap } from './observer.js';
import { parsePointer } from './pointer.js';
import { setReady } from './nodes.js';
import { awaitScripts, descendants } from './ready.js';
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


export class ScriptHost {
	#hypermap;
	#createRealm;
	#onError;
	#eventTimeout;
	#activationTimeout;
	#startTimeout;
	#loadTimeout;
	#realms = new Map();
	#instances = new Map();
	#byNode = new Map();
	#events = new Map();
	#nextId = 0;
	#nextEvent = 0;
	#untap;
	#changes = null;
	#destroyed = false;
	// The instance whose operations are being applied, and the node that the
	// last change removed, which is being moved if the next adds it.
	#actor = null;
	#removed = null;
	// Scripts that scripts declared but weren't allowed to: node -> URLs.
	#refused = new WeakMap();
	// Instances to look at again, which may now be able to start.
	#queue = [];
	// What each node that isn't ready is waiting for: how many of its own
	// instances, and how many of its children, which are waiting within it.
	#waits = new WeakMap();
	// Those whose counts have gone down, and may be ready.
	#checks = new Set();
	#loaded = () => {};

	#services;

	// services provides locks, broadcast channels and storage; pages sharing
	// one share them, by scope.
	constructor(hypermap, {
		createRealm,
		services = new ScriptServices(),
		onError = () => {},
		eventTimeout = 5000,
		activationTimeout = 5000,
		startTimeout = 5000,
		loadTimeout = 10_000,
	}) {
		this.#services = services;
		this.#hypermap = hypermap;
		this.#createRealm = createRealm;
		this.#onError = onError;
		this.#eventTimeout = eventTimeout;
		this.#activationTimeout = activationTimeout;
		this.#startTimeout = startTimeout;
		this.#loadTimeout = loadTimeout;
		setHooks(hypermap, { relay: (node, kind, value, activation) => this.#relay(node, kind, value, activation) });
		this.#untap = addTap(hypermap.root, (init) => this.#changed(init));
		this.#awaitBranch(hypermap.root);
	}

	// Starts the scripts in the tree; resolves once its root is ready, or
	// that has taken too long.
	async start() {
		const loaded = new Promise((resolve) => {
			this.#loaded = resolve;
		});
		const timer = setTimeout(this.#loaded, this.#loadTimeout);
		if (this.#hypermap.root.ready) {
			this.#loaded();
		}
		this.#startIn(this.#hypermap.root);
		this.#proceed();
		await loaded;
		clearTimeout(timer);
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
		this.#loaded();
	}

	// Makes an instance of every script declared in a subtree that has none,
	// and queues it, with any there whose place in the tree may have changed.
	#startIn(root) {
		const created = [];
		for (const node of descendants(root)) {
			for (const instance of this.#byNode.get(node)?.values() ?? []) {
				this.#queue.push(instance);
				for (const waiting of instance.waiting) {
					this.#queue.push(waiting);
				}
			}
			for (const url of declaredScripts(node, this.#hypermap.url)) {
				if (!this.#byNode.get(node)?.has(url) && !this.#refused.get(node)?.has(url)) {
					created.push(this.#createInstance(node, url));
				}
			}
		}
		for (const instance of created) {
			this.#queue.push(instance);
		}
	}

	// An instance is started once its script has loaded and the scripts on
	// the nodes above its own have been called, so that they can set up what
	// it starts with. Until then it holds up the instances below it, which
	// wait for the nearest that does.
	#createInstance(node, url) {
		const instance = {
			id: this.#nextId++,
			node,
			url,
			realm: null,
			// Its end of the replica, once it's started.
			upstream: null,
			stopped: false,
			activation: null,
			holding: true,
			waitingFor: null,
			waiting: new Set(),
			timer: null,
			settled: false,
			// Its node's entry in #waits, if that waits for it.
			wait: null,
		};
		this.#waitFor(instance);
		this.#instances.set(instance.id, instance);
		if (!this.#byNode.has(node)) {
			this.#byNode.set(node, new Map());
		}
		this.#byNode.get(node).set(url, instance);
		this.#loadInstance(instance);
		return instance;
	}

	async #loadInstance(instance) {
		try {
			const ready = this.#realm(instance.url);
			const realm = this.#realms.get(instance.url);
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
			this.#queue.push(instance);
		} catch (error) {
			this.#stop(instance);
			this.#onError(error);
		}
		this.#proceed();
	}

	// Starts what can now start, and says what is now ready. If the tree has
	// changes that haven't been reconciled, that comes first, and calls this.
	#proceed() {
		while (!this.#changes && !this.#destroyed && this.#queue.length > 0) {
			for (const instance of this.#queue.splice(0)) {
				this.#advance(instance);
			}
		}
		while (!this.#changes && !this.#destroyed && this.#checks.size > 0) {
			const [wait] = this.#checks;
			this.#checks.delete(wait);
			if (this.#hypermap.node(wait.node)) {
				this.#check(wait);
			}
		}
	}

	// A branch is new to the tree.
	#awaitBranch(root) {
		for (const node of descendants(root)) {
			this.#waits.delete(node);
		}
		for (const node of awaitScripts(root)) {
			const wait = { node, instances: 0, children: 0, within: null };
			this.#waits.set(node, wait);
			this.#checks.add(wait);
			for (const instance of this.#byNode.get(node)?.values() ?? []) {
				if (!instance.settled) {
					this.#waitFor(instance);
				}
			}
			this.#waitWithin(node);
		}
	}

	#waitFor(instance) {
		instance.wait = this.#waits.get(instance.node) ?? null;
		if (instance.wait) {
			instance.wait.instances++;
		}
	}

	// A node that isn't ready was added to its parent, which waits for it
	// unless it's ready already: what's ready stays ready.
	#waitWithin(node) {
		const wait = this.#waits.get(node);
		const above = this.#waits.get(node.parentNode);
		if (wait && above) {
			wait.within = above;
			above.children++;
		}
	}

	#stopWaitingWithin(node) {
		const wait = this.#waits.get(node);
		if (wait?.within) {
			wait.within.children--;
			this.#checks.add(wait.within);
			wait.within = null;
		}
	}

	#settle(instance) {
		instance.settled = true;
		if (instance.wait) {
			instance.wait.instances--;
			this.#checks.add(instance.wait);
			instance.wait = null;
		}
	}

	// If a node has nothing left to wait for, it's ready, and so may those
	// above it be. Scripts and the client hear of it, children first.
	#check(first) {
		const ready = [];
		let wait = first;
		while (wait && wait.instances === 0 && wait.children === 0 && this.#waits.get(wait.node) === wait) {
			this.#waits.delete(wait.node);
			setReady(wait.node, true);
			ready.push(wait.node);
			wait = wait.within;
			if (wait) {
				wait.children--;
			}
		}
		for (const node of ready) {
			for (const [instance, path] of this.#instancesAbove(node)) {
				instance.upstream.ready(path);
			}
		}
		if (ready.at(-1) === this.#hypermap.root) {
			this.#loaded();
		}
		for (const node of ready) {
			node.dispatchEvent(new Event('ready'));
		}
	}

	// The running instances whose subtree holds a node, with its path in each,
	// nearest first.
	#instancesAbove(node) {
		const found = [];
		const tokens = [];
		for (let current = node; current; current = current.parentNode) {
			for (const instance of this.#byNode.get(current)?.values() ?? []) {
				if (instance.upstream) {
					found.push([instance, tokens.toReversed()]);
				}
			}
			tokens.push(current.key);
		}
		return found;
	}

	// Starts an instance if it can be, or finds what it's waiting for.
	#advance(instance) {
		if (instance.stopped || instance.upstream) {
			return;
		}
		instance.waitingFor?.waiting.delete(instance);
		instance.waitingFor = this.#holding(instance.node);
		if (instance.waitingFor) {
			instance.waitingFor.waiting.add(instance);
			return;
		}
		if (instance.holding) {
			instance.timer ??= setTimeout(() => {
				this.#release(instance);
				this.#proceed();
			}, this.#startTimeout);
		}
		const { realm } = instance;
		if (realm) {
			instance.upstream = new Upstream(instance.node, (items) => realm.port.postMessage({ type: 'sync', id: instance.id, items }));
			const { snapshot, unready } = instance.upstream;
			realm.port.postMessage({ type: 'start', id: instance.id, snapshot, unready, url: this.#hypermap.url });
		}
	}

	// The nearest instance above a node that hasn't been called.
	#holding(node) {
		for (let above = node.parentNode; above; above = above.parentNode) {
			for (const instance of this.#byNode.get(above)?.values() ?? []) {
				if (instance.holding) {
					return instance;
				}
			}
		}
		return null;
	}

	// Lets the instances below this one go ahead: it has been called or
	// stopped, or has taken too long.
	#release(instance) {
		if (!instance.holding) {
			return;
		}
		instance.holding = false;
		clearTimeout(instance.timer);
		for (const waiting of instance.waiting) {
			this.#queue.push(waiting);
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
		const instance = candidate?.realm === realm && candidate.upstream ? candidate : null;
		switch (message.type) {
			case 'loaded':
				if (message.error) {
					realm.loaded.reject(errorFrom(message.error, realm.url));
				} else {
					realm.loaded.resolve();
				}
				return;
			case 'started':
				if (instance) {
					this.#release(instance);
					this.#proceed();
				}
				return;
			case 'settled':
				if (instance) {
					this.#release(instance);
					this.#settle(instance);
					this.#proceed();
				}
				return;
			case 'stopped':
				return this.#retire(realm, message.id);
			case 'error':
				return this.#onError(errorFrom(message.error, realm.url));
			case 'ops':
				if (Array.isArray(message.ops) && instance) {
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
		const targets = this.#instancesAbove(node);
		if (activation) {
			for (const [instance] of targets) {
				instance.activation = { until: Date.now() + this.#activationTimeout };
			}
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
		instance.waitingFor?.waiting.delete(instance);
		this.#release(instance);
		this.#settle(instance);
		const { realm, upstream } = instance;
		realm?.instances.delete(instance);
		if (upstream) {
			upstream.close();
			realm.stopping.add(instance.id);
			realm.port.postMessage({ type: 'stop', id: instance.id });
			setTimeout(() => this.#retire(realm, instance.id), stopGrace);
		} else if (realm) {
			this.#retire(realm, null);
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
			const [removed = null] = init.removedNodes ?? [];
			if (removed) {
				this.#stopWaitingWithin(removed);
			}
			if (added && added === this.#removed) {
				// Moved, which brings its scripts with it.
				this.#waitWithin(added);
			} else if (added) {
				this.#awaitBranch(added);
				if (this.#actor) {
					for (const node of descendants(added)) {
						this.#limit(node, []);
					}
				}
			}
			this.#removed = removed;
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
		// Scripts on a node removed by now are stopping: adding it isn't a move.
		this.#removed = null;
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
		this.#proceed();
		// Last, since whoever hears of an error may close the frame.
		for (const error of errors) {
			this.#onError(error);
		}
	}
}

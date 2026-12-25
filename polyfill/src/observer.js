// Mutation observation, following the DOM's MutationObserver: records are
// queued synchronously and delivered in batches from a microtask.

const registrations = new WeakMap();
let registrationCount = 0;

const pending = new Set();
let notifyScheduled = false;
let nextObserverId = 0;

const recordToken = Symbol('HypermapMutationRecord');

// Set from inside the classes, so they can reach private state.
let enqueue;
let deliver;
let observerId;
let addTransient;
let removeTransients;
let isNode = () => false;

const report = (error) => {
	if (typeof globalThis.reportError === 'function') {
		globalThis.reportError(error);
	} else {
		setTimeout(() => {
			throw error;
		});
	}
};

export class HypermapMutationRecord {
	#type;
	#target;
	#key;
	#addedNodes;
	#removedNodes;
	#attributeName;
	#oldValue;

	constructor(token, init) {
		if (token !== recordToken) {
			throw new TypeError('Illegal constructor');
		}
		this.#type = init.type;
		this.#target = init.target;
		this.#key = init.key ?? null;
		this.#addedNodes = Object.freeze([...(init.addedNodes ?? [])]);
		this.#removedNodes = Object.freeze([...(init.removedNodes ?? [])]);
		this.#attributeName = init.attributeName ?? null;
		this.#oldValue = init.oldValue ?? null;
	}

	// 'children', 'value' or 'attributes'
	get type() { return this.#type; }
	get target() { return this.#target; }
	// The map key or list index that changed, for 'children' records
	get key() { return this.#key; }
	get addedNodes() { return this.#addedNodes; }
	get removedNodes() { return this.#removedNodes; }
	get attributeName() { return this.#attributeName; }
	get oldValue() { return this.#oldValue; }
}

const normaliseOptions = (options) => {
	const init = { ...options };
	if (init.attributes === undefined && (init.attributeOldValue !== undefined || init.attributeFilter !== undefined)) {
		init.attributes = true;
	}
	if (init.values === undefined && init.valueOldValue !== undefined) {
		init.values = true;
	}
	const result = {
		children: Boolean(init.children),
		values: Boolean(init.values),
		attributes: Boolean(init.attributes),
		subtree: Boolean(init.subtree),
		attributeOldValue: Boolean(init.attributeOldValue),
		valueOldValue: Boolean(init.valueOldValue),
		attributeFilter: init.attributeFilter === undefined ? null : [...init.attributeFilter].map(String),
	};
	if (!result.children && !result.values && !result.attributes) {
		throw new TypeError('The options must ask for at least one of children, values or attributes');
	}
	if (result.attributeOldValue && !result.attributes) {
		throw new TypeError('attributeOldValue needs attributes');
	}
	if (result.attributeFilter && !result.attributes) {
		throw new TypeError('attributeFilter needs attributes');
	}
	if (result.valueOldValue && !result.values) {
		throw new TypeError('valueOldValue needs values');
	}
	return result;
};

export class HypermapMutationObserver {
	#callback;
	#records = [];
	#nodes = new Set();
	// Nodes this observer follows only until it's next notified
	#transient = new Set();
	#id = nextObserverId++;

	constructor(callback) {
		if (typeof callback !== 'function') {
			throw new TypeError('HypermapMutationObserver needs a callback function');
		}
		this.#callback = callback;
	}

	observe(node, options = {}) {
		if (!isNode(node)) {
			throw new TypeError('observe() takes a HypermapNode');
		}
		const normalised = normaliseOptions(options);
		let list = registrations.get(node);
		if (!list) {
			list = [];
			registrations.set(node, list);
		}
		const existing = list.find((registration) => registration.observer === this && !registration.source);
		if (existing) {
			removeTransients(this, (registration) => registration.source === existing);
			existing.options = normalised;
		} else {
			list.push({ observer: this, options: normalised });
			registrationCount++;
			this.#nodes.add(node);
		}
	}

	disconnect() {
		for (const node of [...this.#nodes, ...this.#transient]) {
			const list = registrations.get(node);
			const kept = list.filter((registration) => registration.observer !== this);
			registrationCount -= list.length - kept.length;
			registrations.set(node, kept);
		}
		this.#nodes.clear();
		this.#transient.clear();
		this.#records = [];
		pending.delete(this);
	}

	takeRecords() {
		const records = this.#records;
		this.#records = [];
		pending.delete(this);
		return records;
	}

	static {
		enqueue = (observer, record) => {
			observer.#records.push(record);
			pending.add(observer);
		};
		deliver = (observer) => {
			const records = observer.takeRecords();
			if (records.length > 0) {
				try {
					observer.#callback.call(observer, records, observer);
				} catch (error) {
					report(error);
				}
			}
		};
		observerId = (observer) => observer.#id;
		addTransient = (observer, node, source) => {
			const list = registrations.get(node) ?? [];
			list.push({ observer, options: source.options, source });
			registrations.set(node, list);
			registrationCount++;
			observer.#transient.add(node);
		};
		removeTransients = (observer, which = () => true) => {
			for (const node of observer.#transient) {
				const list = registrations.get(node);
				const kept = list.filter((registration) => registration.observer !== observer || !registration.source || !which(registration));
				registrationCount -= list.length - kept.length;
				registrations.set(node, kept);
				if (!kept.some((registration) => registration.observer === observer && registration.source)) {
					observer.#transient.delete(node);
				}
			}
		};
	}
}

export const setNodeCheck = (check) => {
	isNode = check;
};

const notify = () => {
	notifyScheduled = false;
	while (pending.size > 0) {
		const observers = [...pending].sort((a, b) => observerId(a) - observerId(b));
		pending.clear();
		for (const observer of observers) {
			removeTransients(observer);
			deliver(observer);
		}
	}
};

// Taps: internal, synchronous listeners for every change in a subtree, with
// the path from the tapped node at the moment of the change. Replicas use
// them to sync, since records are delivered later, when paths may differ.
const taps = new WeakMap();
let tapCount = 0;

export const addTap = (node, tap) => {
	const list = taps.get(node) ?? [];
	list.push(tap);
	taps.set(node, list);
	tapCount++;
	return () => {
		const index = list.indexOf(tap);
		if (index !== -1) {
			list.splice(index, 1);
			tapCount--;
		}
	};
};

//
// They run from the root down, so that the user agent, which taps its tree's
// root, hears of a change before the scripts' ends of the replicas do.
const runTaps = (init, parentOf, keyOf) => {
	const tokens = [];
	const found = [];
	for (let node = init.target; node; node = parentOf(node)) {
		const list = taps.get(node);
		if (list && list.length > 0) {
			found.push([[...list], tokens.toReversed()]);
		}
		if (parentOf(node)) {
			tokens.push(keyOf(node));
		}
	}
	for (const [list, path] of found.reverse()) {
		for (const tap of list) {
			tap(init, path);
		}
	}
};

// While positive, changes produce no records (taps still run). Replicas use
// it to undo and redo local changes without showing them to observers.
let recordsSuppressed = 0;

export const withoutRecords = (fn) => {
	recordsSuppressed++;
	try {
		return fn();
	} finally {
		recordsSuppressed--;
	}
};

export const hasTaps = () => tapCount > 0;

// As the DOM's transient registered observers: a node removed from under a
// subtree registration stays observed by it until its observer is next
// notified, so changes made to it straight after are still seen.
const followRemoved = (parent, removedNodes, parentOf) => {
	for (let node = parent; node; node = parentOf(node)) {
		for (const registration of registrations.get(node) ?? []) {
			if (registration.options.subtree) {
				for (const removed of removedNodes) {
					addTransient(registration.observer, removed, registration.source ?? registration);
				}
			}
		}
	}
};

// Queues a record for every observer interested in a change to target.
// parentOf and keyOf walk the tree; they're passed in to keep this module
// free of the node classes.
export const queueMutationRecord = (init, parentOf, keyOf) => {
	if (tapCount > 0) {
		runTaps(init, parentOf, keyOf);
	}
	if (registrationCount === 0 || recordsSuppressed > 0) {
		return;
	}
	const { type, target, attributeName } = init;
	if (type === 'children' && init.removedNodes?.length > 0) {
		followRemoved(target, init.removedNodes, parentOf);
	}
	const interested = new Map();
	for (let node = target; node; node = parentOf(node)) {
		const list = registrations.get(node);
		if (!list) {
			continue;
		}
		for (const { observer, options } of list) {
			if (node !== target && !options.subtree) {
				continue;
			}
			if (type === 'children' && !options.children) {
				continue;
			}
			if (type === 'value' && !options.values) {
				continue;
			}
			if (type === 'attributes') {
				if (!options.attributes) {
					continue;
				}
				if (options.attributeFilter && !options.attributeFilter.includes(attributeName)) {
					continue;
				}
			}
			const wantsOldValue =
				(type === 'attributes' && options.attributeOldValue) ||
				(type === 'value' && options.valueOldValue);
			interested.set(observer, Boolean(interested.get(observer)) || wantsOldValue);
		}
	}
	for (const [observer, wantsOldValue] of interested) {
		const record = new HypermapMutationRecord(recordToken, {
			...init,
			oldValue: wantsOldValue ? init.oldValue : null,
		});
		enqueue(observer, record);
	}
	if (interested.size > 0 && !notifyScheduled) {
		notifyScheduled = true;
		queueMicrotask(notify);
	}
};

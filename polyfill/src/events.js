// Event dispatch through the node tree, following the DOM's algorithm: one
// propagation path, capture and bubble phases, and a correct target.
//
// A native EventTarget only dispatches to itself, so nodes keep their own
// listeners. They still extend EventTarget, so they are EventTargets.

const NONE = 0;
const CAPTURING_PHASE = 1;
const AT_TARGET = 2;
const BUBBLING_PHASE = 3;

// Per-event dispatch state, kept out of the event object itself.
const states = new WeakMap();

// The parent used for event paths; nodes and Hypermaps provide it.
export const eventParent = Symbol('eventParent');

const report = (error) => {
	if (typeof globalThis.reportError === 'function') {
		globalThis.reportError(error);
	} else {
		setTimeout(() => {
			throw error;
		});
	}
};

const flatten = (options) =>
	typeof options === 'boolean' ? { capture: options } : (options ?? {});

// Accessors that report our dispatch state rather than the native one,
// which would always name the node the event is at. They're shared
// functions reading per-event state, defined once on our own event classes
// and copied onto other events when they're first dispatched.
const stateOf = (event) => states.get(event);
const nativeEvent = Event.prototype;
const accessors = {
	target: { get() { return stateOf(this)?.target ?? null; }, configurable: true },
	srcElement: { get() { return stateOf(this)?.target ?? null; }, configurable: true },
	currentTarget: { get() { return stateOf(this)?.currentTarget ?? null; }, configurable: true },
	eventPhase: { get() { return stateOf(this)?.eventPhase ?? NONE; }, configurable: true },
	composedPath: {
		value() {
			const state = stateOf(this);
			return state?.dispatching ? [...state.path] : [];
		},
		configurable: true,
	},
	stopPropagation: {
		value() {
			const state = stateOf(this);
			if (state) {
				state.stop = true;
			}
			nativeEvent.stopPropagation.call(this);
		},
		configurable: true,
	},
	stopImmediatePropagation: {
		value() {
			const state = stateOf(this);
			if (state) {
				state.stop = true;
				state.stopImmediate = true;
			}
			nativeEvent.stopImmediatePropagation.call(this);
		},
		configurable: true,
	},
	cancelBubble: {
		get() { return stateOf(this)?.stop ?? false; },
		set(value) {
			const state = stateOf(this);
			if (value && state) {
				state.stop = true;
			}
		},
		configurable: true,
	},
	preventDefault: {
		value() {
			if (!stateOf(this)?.passive) {
				nativeEvent.preventDefault.call(this);
			}
		},
		configurable: true,
	},
};

const instrumented = new WeakSet();

const instrument = (event) => {
	let state = states.get(event);
	if (state) {
		return state;
	}
	state = {
		target: null,
		currentTarget: null,
		eventPhase: NONE,
		path: [],
		stop: false,
		stopImmediate: false,
		passive: false,
		dispatching: false,
	};
	states.set(event, state);
	if (!instrumented.has(Object.getPrototypeOf(event))) {
		Object.defineProperties(event, accessors);
	}
	return state;
};

export class HypermapEventTarget extends EventTarget {
	#listeners = null;

	addEventListener(type, callback, options) {
		if (callback === null || callback === undefined) {
			return;
		}
		const { capture = false, once = false, passive = false, signal } = flatten(options);
		if (signal?.aborted) {
			return;
		}
		this.#listeners ??= new Map();
		let list = this.#listeners.get(type);
		if (!list) {
			list = [];
			this.#listeners.set(type, list);
		}
		const exists = list.some((l) => l.callback === callback && l.capture === Boolean(capture));
		if (exists) {
			return;
		}
		const listener = { callback, capture: Boolean(capture), once: Boolean(once), passive: Boolean(passive), removed: false };
		list.push(listener);
		signal?.addEventListener('abort', () => this.#remove(type, listener), { once: true });
	}

	removeEventListener(type, callback, options) {
		const capture = Boolean(flatten(options).capture);
		const listener = this.#listeners?.get(type)?.find((l) => l.callback === callback && l.capture === capture);
		if (listener) {
			this.#remove(type, listener);
		}
	}

	// The browser's own when() would watch the native listeners, which nothing
	// dispatches to. Browsers without observables have none, so neither do we.
	when(type, { capture, passive } = {}) {
		return new Observable((subscriber) => {
			this.addEventListener(type, (event) => subscriber.next(event), { capture, passive, signal: subscriber.signal });
		});
	}

	static {
		if (typeof EventTarget.prototype.when !== 'function') {
			delete this.prototype.when;
		}
	}

	#remove(type, listener) {
		listener.removed = true;
		const list = this.#listeners.get(type);
		const index = list.indexOf(listener);
		if (index !== -1) {
			list.splice(index, 1);
		}
	}

	dispatchEvent(event) {
		if (!(event instanceof Event)) {
			throw new TypeError('dispatchEvent() takes an Event');
		}
		const state = instrument(event);
		if (state.dispatching) {
			throw new DOMException('The event is already being dispatched', 'InvalidStateError');
		}

		const path = [];
		for (let target = this; target; target = target[eventParent]) {
			path.push(target);
		}
		Object.assign(state, { target: this, path, stop: false, stopImmediate: false, dispatching: true });

		try {
			for (let i = path.length - 1; i > 0 && !state.stop; i--) {
				path[i].#invoke(event, state, CAPTURING_PHASE, true);
			}
			if (!state.stop) {
				this.#invoke(event, state, AT_TARGET, true);
			}
			if (!state.stop) {
				this.#invoke(event, state, AT_TARGET, false);
			}
			if (event.bubbles) {
				for (let i = 1; i < path.length && !state.stop; i++) {
					path[i].#invoke(event, state, BUBBLING_PHASE, false);
				}
			}
		} finally {
			Object.assign(state, {
				currentTarget: null,
				eventPhase: NONE,
				stop: false,
				stopImmediate: false,
				dispatching: false,
			});
		}
		return !event.defaultPrevented;
	}

	#invoke(event, state, phase, capture) {
		const list = this.#listeners?.get(event.type);
		if (!list || list.length === 0) {
			return;
		}
		state.currentTarget = this;
		state.eventPhase = phase;
		for (const listener of [...list]) {
			if (listener.removed || listener.capture !== capture) {
				continue;
			}
			if (listener.once) {
				this.#remove(event.type, listener);
			}
			state.passive = listener.passive;
			try {
				const { callback } = listener;
				if (typeof callback === 'function') {
					callback.call(this, event);
				} else {
					callback.handleEvent(event);
				}
			} catch (error) {
				report(error);
			} finally {
				state.passive = false;
			}
			if (state.stopImmediate) {
				break;
			}
		}
	}
}

// Fired by Hypermap.use() before a control is activated. Cancelable: the
// default action is activation.
export class HypermapUseEvent extends Event {
	constructor(type = 'use', init = {}) {
		super(type, { bubbles: true, cancelable: true, ...init });
	}
}

Object.defineProperties(HypermapUseEvent.prototype, accessors);
instrumented.add(HypermapUseEvent.prototype);

// Fired by Hypermap.input(): beforeinput (cancelable) before the value
// changes, and input after it.
export class HypermapInputEvent extends Event {
	#value;

	constructor(type, init = {}) {
		super(type, { bubbles: true, cancelable: type === 'beforeinput', ...init });
		this.#value = init.value ?? null;
	}

	get value() {
		return this.#value;
	}
}

Object.defineProperties(HypermapInputEvent.prototype, accessors);
instrumented.add(HypermapInputEvent.prototype);

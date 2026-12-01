// Hypermap: the document equivalent. It holds a tree's root, and is where
// clients and scripts address nodes and act on them.

import { describe, isJsonPrimitive, isPlainObject } from './attributes.js';
import { eventParent, HypermapEventTarget, HypermapInputEvent, HypermapUseEvent } from './events.js';
import {
	adoptRoot,
	HypermapList,
	HypermapMap,
	HypermapNode,
	HypermapValue,
	isControl,
	parentOf,
} from './nodes.js';
import { parsePointer } from './pointer.js';

const arrayIndex = /^(0|[1-9][0-9]*)$/;

const notFound = (path) => new DOMException(`No node at ${JSON.stringify(path)}`, 'NotFoundError');

const inactive = () => new DOMException('This Hypermap has been replaced by navigation', 'InvalidStateError');

// Set from the class's static block, for the user agent.
let activationOf;
let setActivationOf;
let markDiscarded;
let setUrlOf;
let setHooksOf;
let useAs;

export class Hypermap extends HypermapEventTarget {
	#root;
	#url = null;
	#activate = null;
	#discarded = false;
	// Set by the user agent to pass client events on to scripts' replicas,
	// resolving to whether any script canceled them.
	#relay = null;
	// Set in a sandbox: input() and use() go to the user agent instead.
	#actor = null;

	constructor(root) {
		super();
		if (!(root instanceof HypermapNode)) {
			throw new TypeError('A Hypermap\'s root must be a HypermapNode');
		}
		adoptRoot(root, this);
		this.#root = root;
	}

	static {
		activationOf = (hypermap) => hypermap.#activate;
		setActivationOf = (hypermap, activate) => {
			hypermap.#activate = activate;
		};
		markDiscarded = (hypermap) => {
			hypermap.#discarded = true;
			hypermap.#activate = null;
		};
		setUrlOf = (hypermap, url) => {
			hypermap.#url = url;
		};
		useAs = (hypermap, target, data, gate) => hypermap.#use(target, data, gate);
		setHooksOf = (hypermap, { relay, actor }) => {
			if (relay !== undefined) {
				hypermap.#relay = relay;
			}
			if (actor !== undefined) {
				hypermap.#actor = actor;
			}
		};
	}

	get root() {
		return this.#root;
	}

	// The resource's URL, which relative URLs resolve against; null for a
	// Hypermap made directly rather than loaded.
	get url() {
		return this.#url;
	}

	get [eventParent]() {
		return null;
	}

	// Resolves a JSON Pointer (or checks a node) against this tree.
	node(target) {
		if (target instanceof HypermapNode) {
			return this.#contains(target) ? target : null;
		}
		let node = this.#root;
		for (const token of parsePointer(target)) {
			if (node instanceof HypermapMap) {
				node = node.at(token);
			} else if (node instanceof HypermapList && arrayIndex.test(token)) {
				const index = Number(token);
				node = index < node.size ? node.at(index) : null;
			} else {
				node = null;
			}
			if (!node) {
				return null;
			}
		}
		return node;
	}

	// Sets a value as the client: beforeinput (cancelable), the change, then
	// input. Resolves to whether the value was changed. It's asynchronous
	// because scripts, in their sandboxes, may cancel beforeinput.
	async input(target, value) {
		if (this.#discarded) {
			throw inactive();
		}
		if (this.#actor) {
			return this.#actor.input(this.#pathOf(target), value);
		}
		const node = this.#resolve(target);
		if (!(node instanceof HypermapValue)) {
			throw new TypeError('input() needs a value node');
		}
		if (!isJsonPrimitive(value)) {
			throw new TypeError(`${describe(value)} is not a JSON primitive`);
		}
		if (!(await this.#dispatch(node, new HypermapInputEvent('beforeinput', { value })))) {
			return false;
		}
		node.value = value;
		await this.#dispatch(node, new HypermapInputEvent('input', { value }));
		return true;
	}

	// Uses a control as the client: fills in data, fires a cancelable use
	// event, and unless it's canceled, activates the control.
	async use(target, data) {
		if (this.#discarded) {
			throw inactive();
		}
		if (this.#actor) {
			return this.#actor.use(this.#pathOf(target), data);
		}
		return this.#use(target, data, null);
	}

	// gate is null for the client, whose use gives the scripts it reaches
	// activation. For a script, it's called before navigating, and throws if
	// the script may not.
	async #use(target, data, gate) {
		const control = this.#resolve(target);
		if (!isControl(control)) {
			throw new TypeError('use() needs a control');
		}
		const inputs = data === undefined ? [] : collectInputs(control, data);
		for (const [node, value] of inputs) {
			await this.input(node, value);
		}
		const proceed = await this.#dispatch(control, new HypermapUseEvent(), !gate);
		if (proceed && control.hasAttribute('href') && this.#activate) {
			gate?.();
			await this.#activate(control);
		}
	}

	// Dispatches here, then to scripts; resolves to whether nobody canceled.
	// activation says whether it gives the scripts it reaches activation.
	async #dispatch(node, event, activation = false) {
		const proceed = node.dispatchEvent(event);
		if (!this.#relay) {
			return proceed;
		}
		const canceled = await this.#relay(node, event.type, event.value ?? null, activation);
		return proceed && !canceled;
	}

	#pathOf(target) {
		if (target instanceof HypermapNode) {
			const node = this.node(target);
			if (!node) {
				throw notFound(target.path);
			}
			return node.path;
		}
		parsePointer(target);
		return target;
	}

	toJSON() {
		return this.#root.toJSON();
	}

	#resolve(target) {
		const node = this.node(target);
		if (!node) {
			throw notFound(target instanceof HypermapNode ? target.path : target);
		}
		return node;
	}

	#contains(node) {
		let top = node;
		while (parentOf(top)) {
			top = parentOf(top);
		}
		return top === this.#root;
	}
}

// Matches form data against a control's fields, checking all of it before
// anything changes.
const collectInputs = (control, data) => {
	const inputs = [];
	const stack = [[control, data, control.path]];
	while (stack.length > 0) {
		const [node, value, path] = stack.pop();
		if (isJsonPrimitive(value)) {
			if (!(node instanceof HypermapValue)) {
				throw new TypeError(`Can't put a value into ${path}, which isn't a value node`);
			}
			inputs.push([node, value]);
			continue;
		}
		let entries;
		if (Array.isArray(value) && node instanceof HypermapList) {
			entries = value.map((item, index) => [index, item]);
		} else if (isPlainObject(value) && node instanceof HypermapMap) {
			entries = Object.keys(value).map((key) => [key, value[key]]);
		} else {
			throw new TypeError(`The data for ${path || 'the control'} doesn't match its shape`);
		}
		for (const [key, item] of entries.reverse()) {
			const child = node.at(key);
			if (!child || (typeof key === 'number' && key >= node.size)) {
				throw notFound(`${path}/${key}`);
			}
			stack.push([child, item, `${path}/${key}`]);
		}
	}
	return inputs;
};

// Internal to the polyfill.
export const setActivation = (hypermap, activate) => setActivationOf(hypermap, activate);
export const activation = (hypermap) => activationOf(hypermap);
export const discard = (hypermap) => markDiscarded(hypermap);
export const setUrl = (hypermap, url) => setUrlOf(hypermap, url);
export const setHooks = (hypermap, hooks) => setHooksOf(hypermap, hooks);
// A use on a script's behalf: gate throws if it may not navigate.
export const useForScript = (hypermap, target, data, gate) => useAs(hypermap, target, data, gate);

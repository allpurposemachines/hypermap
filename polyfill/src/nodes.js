// The node tree: maps, lists and values.

import {
	checkAttribute,
	defineEntry,
	describe,
	isControlAttributes,
	isJsonPrimitive,
	isPlainObject,
	isPlainPrototype,
	readAttributes,
} from './attributes.js';
import { eventParent, HypermapEventTarget } from './events.js';
import { hasTaps, queueMutationRecord, setNodeCheck } from './observer.js';
import { formatPointer } from './pointer.js';

const emptyAttributes = Object.freeze({});

// Nodes with scripts on or below them that haven't settled (see ready.js).
const unready = new WeakSet();

export const setReady = (node, ready) => {
	if (ready) {
		unready.delete(node);
	} else {
		unready.add(node);
	}
};

// Internal access to private state, set from the classes' static blocks.
let parentOf;
let setIndex;
let setParent;
let ownerOf;
let setOwnerOf;
let attributesOf;
let setAttributesOf;
let mapChildren;
let listChildren;
let mapKeyOf;
let appendBuilt;
let insertAtPosition;

const queue = (init) => queueMutationRecord(init, parentOf, (node) => node.key);

const hierarchyError = (message) => new DOMException(message, 'HierarchyRequestError');

const checkValue = (value) => {
	if (!isJsonPrimitive(value)) {
		throw new TypeError(`${describe(value)} is not a JSON primitive (null, a boolean, a finite number or a string)`);
	}
	return value;
};

const isNode = (value) => value instanceof HypermapNode;
setNodeCheck(isNode);

// Turns a plain JSON value into a node, and checks that a node can be
// inserted under parent: not an ancestor of it, and not a Hypermap's root.
const prepareChild = (parent, value) => {
	const child = isNode(value) ? value : HypermapNode.from(value);
	for (let node = parent; node; node = parentOf(node)) {
		if (node === child) {
			throw hierarchyError('A node can\'t be inserted into itself or its descendants');
		}
	}
	if (ownerOf(child)) {
		throw hierarchyError('A Hypermap\'s root can\'t be inserted into another node');
	}
	return child;
};

// Removes a node from its parent, if it has one, queuing a record.
const detach = (child) => {
	const parent = parentOf(child);
	if (parent instanceof HypermapMap) {
		parent.delete(child.key);
	} else if (parent instanceof HypermapList) {
		parent.delete(child.key);
	}
};

const checkIndex = (index, limit) => {
	if (!Number.isInteger(index) || index < 0 || index > limit) {
		throw new RangeError(`Index ${String(index)} is out of range`);
	}
	return index;
};

export class HypermapNode extends HypermapEventTarget {
	#parent = null;
	#owner = null;
	#attributes = emptyAttributes;
	// The index in a parent list, kept up to date by the list.
	#index = -1;

	constructor() {
		super();
		if (new.target === HypermapNode) {
			throw new TypeError('Illegal constructor: use HypermapMap, HypermapList or HypermapValue');
		}
	}

	static {
		parentOf = (node) => node.#parent;
		setIndex = (node, index) => {
			node.#index = index;
		};
		setParent = (node, parent) => {
			node.#parent = parent;
		};
		ownerOf = (node) => node.#owner;
		setOwnerOf = (node, owner) => {
			node.#owner = owner;
		};
		attributesOf = (node) => node.#attributes;
		setAttributesOf = (node, attributes) => {
			node.#attributes = Object.freeze(attributes);
		};
	}

	// Builds a node tree from a JSON value. Objects carry their attributes in
	// #, and lists and values theirs in the parent's children member.
	static from(json) {
		const node = build(json);
		if (this !== HypermapNode && !(node instanceof this)) {
			throw new TypeError(`${this.name}.from() can't make a ${this.name} from ${describe(json)}`);
		}
		return node;
	}

	get parentNode() {
		return this.#parent;
	}

	get [eventParent]() {
		return this.#parent ?? this.#owner;
	}

	// The node's key in its parent map, or index in its parent list.
	get key() {
		const parent = this.#parent;
		if (parent instanceof HypermapMap) {
			return mapKeyOf(this);
		}
		if (parent instanceof HypermapList) {
			return this.#index;
		}
		return null;
	}

	// The node's JSON Pointer from the root of its tree.
	get path() {
		const tokens = [];
		for (let node = this; node.#parent; node = node.#parent) {
			tokens.push(node.key);
		}
		return formatPointer(tokens.reverse());
	}

	// Whether the scripts on this node and below it have all settled. When it
	// becomes true, the node gets a ready event.
	get ready() {
		return !unready.has(this);
	}

	get attributes() {
		return this.#attributes;
	}

	hasAttribute(name) {
		return Object.hasOwn(this.#attributes, name);
	}

	getAttribute(name) {
		return this.hasAttribute(name) ? this.#attributes[name] : null;
	}

	setAttribute(name, value) {
		const frozen = checkAttribute(name, value);
		const hadValue = this.hasAttribute(name);
		const oldValue = this.getAttribute(name);
		const attributes = { ...this.#attributes };
		defineEntry(attributes, name, frozen);
		this.#attributes = Object.freeze(attributes);
		queue({ type: 'attributes', target: this, attributeName: name, oldValue, hadValue, newValue: frozen, removed: false });
	}

	removeAttribute(name) {
		if (!this.hasAttribute(name)) {
			return;
		}
		const oldValue = this.#attributes[name];
		const attributes = { ...this.#attributes };
		delete attributes[name];
		this.#attributes = Object.freeze(attributes);
		queue({ type: 'attributes', target: this, attributeName: name, oldValue, hadValue: true, newValue: null, removed: true });
	}

	// The view: data plus a marker on controls. It's what JSON.stringify()
	// produces, so clients get the view unless they ask for the source.
	toJSON() {
		return serialise(this, false);
	}

	// The lossless form, which round-trips through from().
	toSource() {
		return serialise(this, true);
	}
}


export class HypermapMap extends HypermapNode {
	#children = new Map();
	#keys = new WeakMap();

	static {
		mapChildren = (map) => map.#children;
		mapKeyOf = (node) => parentOf(node).#keys.get(node);
	}

	get size() {
		return this.#children.size;
	}

	has(key) {
		return this.#children.has(key);
	}

	at(key) {
		return this.#children.get(key) ?? null;
	}

	set(key, value) {
		if (typeof key !== 'string') {
			throw new TypeError('Map keys must be strings');
		}
		if (key === '#') {
			throw new TypeError('"#" is reserved for attributes');
		}
		const child = prepareChild(this, value);
		if (this.#children.get(key) === child) {
			return this;
		}
		detach(child);
		const old = this.#children.get(key);
		if (old) {
			setParent(old, null);
			this.#keys.delete(old);
		}
		this.#children.set(key, child);
		this.#keys.set(child, key);
		setParent(child, this);
		queue({
			type: 'children',
			target: this,
			key,
			addedNodes: [child],
			removedNodes: old ? [old] : [],
		});
		return this;
	}

	delete(key) {
		const old = this.#children.get(key);
		if (old) {
			const position = hasTaps() ? [...this.#children.keys()].indexOf(key) : -1;
			this.#children.delete(key);
			this.#keys.delete(old);
			setParent(old, null);
			queue({ type: 'children', target: this, key, removedNodes: [old], position });
		}
		return this;
	}

	keys() {
		return this.#children.keys();
	}

	values() {
		return this.#children.values();
	}

	entries() {
		return this.#children.entries();
	}

	forEach(callback, thisArg) {
		for (const [key, node] of this.#children) {
			callback.call(thisArg, node, key, this);
		}
	}

	[Symbol.iterator]() {
		return this.entries();
	}

	// Attaches a freshly built child without a record, for from().
	static {
		appendBuilt = (map, key, child) => {
			map.#children.set(key, child);
			map.#keys.set(child, key);
			setParent(child, map);
		};
		// Puts a detached node back at a given position, for undoing a delete.
		insertAtPosition = (map, key, child, position) => {
			const entries = [...map.#children];
			entries.splice(position, 0, [key, child]);
			map.#children = new Map(entries);
			map.#keys.set(child, key);
			setParent(child, map);
			queue({ type: 'children', target: map, key, addedNodes: [child], removedNodes: [] });
		};
	}
}


export class HypermapList extends HypermapNode {
	#children = [];

	static {
		listChildren = (list) => list.#children;
	}

	get size() {
		return this.#children.length;
	}

	at(index) {
		return this.#children.at(index) ?? null;
	}

	set(index, value) {
		const child = prepareChild(this, value);
		if (this.#children[index] === child) {
			return this;
		}
		const ownIndex = parentOf(child) === this ? child.key : -1;
		checkIndex(index, this.#children.length - (ownIndex === -1 ? 1 : 2));
		detach(child);
		const old = this.#children[index];
		setParent(old, null);
		this.#children[index] = child;
		setParent(child, this);
		setIndex(child, index);
		queue({ type: 'children', target: this, key: index, addedNodes: [child], removedNodes: [old] });
		return this;
	}

	insert(index, value) {
		const child = prepareChild(this, value);
		const ownIndex = parentOf(child) === this ? child.key : -1;
		checkIndex(index, this.#children.length - (ownIndex === -1 ? 0 : 1));
		detach(child);
		this.#children.splice(index, 0, child);
		setParent(child, this);
		this.#reindex(index);
		queue({ type: 'children', target: this, key: index, addedNodes: [child] });
		return this;
	}

	append(...values) {
		for (const value of values) {
			const child = prepareChild(this, value);
			detach(child);
			this.insert(this.#children.length, child);
		}
		return this;
	}

	prepend(...values) {
		for (const value of values.reverse()) {
			this.insert(0, value);
		}
		return this;
	}

	delete(index) {
		checkIndex(index, this.#children.length - 1);
		const [old] = this.#children.splice(index, 1);
		setParent(old, null);
		this.#reindex(index);
		queue({ type: 'children', target: this, key: index, removedNodes: [old] });
		return this;
	}

	keys() {
		return this.#children.keys();
	}

	values() {
		return this.#children.values();
	}

	entries() {
		return this.#children.entries();
	}

	forEach(callback, thisArg) {
		this.#children.forEach((node, index) => callback.call(thisArg, node, index, this));
	}

	#reindex(from) {
		const children = this.#children;
		for (let i = from; i < children.length; i++) {
			setIndex(children[i], i);
		}
	}

	[Symbol.iterator]() {
		return this.values();
	}
}

export class HypermapValue extends HypermapNode {
	#value;

	constructor(value) {
		super();
		this.#value = checkValue(value);
	}

	get value() {
		return this.#value;
	}

	set value(value) {
		checkValue(value);
		const oldValue = this.#value;
		this.#value = value;
		queue({ type: 'value', target: this, oldValue, newValue: value });
	}
}

export const isControl = (node) => node instanceof HypermapMap && isControlAttributes(attributesOf(node));

// Internal to the polyfill: a Hypermap's root has the Hypermap as its event
// parent, and can't be moved into another tree.
export const adoptRoot = (node, owner) => {
	if (parentOf(node) || ownerOf(node)) {
		throw hierarchyError('A Hypermap\'s root must be a node with no parent that isn\'t already a root');
	}
	setOwnerOf(node, owner);
};

export const releaseRoot = (node) => setOwnerOf(node, null);

export { parentOf };

// A list index in a children member: canonical, as JSON Pointer writes them.
const canonicalIndex = /^(0|[1-9][0-9]*)$/;

// Builds a tree iteratively, so deep nesting can't overflow the stack.
// onAttributes, if given, sees every raw attributes object along with its
// node, which is how the user agent takes capabilities.
export const build = (json, onAttributes) => {
	const root = makeNode(json);
	const stack = root instanceof HypermapValue ? [] : [[root, json]];
	// A list's children member, until its items are built.
	const pending = new Map();
	// Gives a parent's lists and values their attributes from its children
	// member: by key for a map, by index for a list.
	const describeChildren = (parent, children) => {
		for (const key of Object.keys(children)) {
			const entry = children[key];
			const child = parent instanceof HypermapList
				? (canonicalIndex.test(key) ? listChildren(parent)[Number(key)] : undefined)
				: mapChildren(parent).get(key);
			if (!child || child instanceof HypermapMap || !isPlainObject(entry)) {
				continue;
			}
			setAttributesOf(child, readAttributes(entry));
			onAttributes?.(child, entry);
			if (child instanceof HypermapList && isPlainObject(entry.children)) {
				pending.set(child, entry.children);
			}
		}
	};
	while (stack.length > 0) {
		const [node, source] = stack.pop();
		if (node instanceof HypermapList) {
			const children = listChildren(node);
			for (const item of source) {
				const child = makeNode(item);
				setIndex(child, children.push(child) - 1);
				setParent(child, node);
				if (!(child instanceof HypermapValue)) {
					stack.push([child, item]);
				}
			}
			if (pending.has(node)) {
				describeChildren(node, pending.get(node));
				pending.delete(node);
			}
			continue;
		}
		let raw = null;
		for (const key of Object.keys(source)) {
			const item = source[key];
			if (key === '#') {
				if (!isPlainObject(item)) {
					throw new TypeError(`# must be an object, not ${describe(item)}`);
				}
				raw = item;
				continue;
			}
			const child = makeNode(item);
			appendBuilt(node, key, child);
			if (!(child instanceof HypermapValue)) {
				stack.push([child, item]);
			}
		}
		if (raw) {
			setAttributesOf(node, readAttributes(raw));
			onAttributes?.(node, raw);
			if (isPlainObject(raw.children)) {
				describeChildren(node, raw.children);
			}
		}
	}
	return root;
};

const makeNode = (value) => {
	if (Array.isArray(value)) {
		return new HypermapList();
	}
	if (isPlainObject(value) && isPlainPrototype(value)) {
		return new HypermapMap();
	}
	return new HypermapValue(value);
};

// Copies a frozen attribute value into fresh, mutable JSON.
const thaw = (value) => {
	if (Array.isArray(value)) {
		return value.map(thaw);
	}
	if (isPlainObject(value)) {
		const copy = {};
		for (const key of Object.keys(value)) {
			defineEntry(copy, key, thaw(value[key]));
		}
		return copy;
	}
	return value;
};

const isEmpty = (object) => Object.keys(object).length === 0;

// A list's or value's entry in its parent's children member: its
// attributes, and for a list, the entries of its own lists and values by
// index. Null if there's nothing to say. Maps in lists carry their own #.
const childEntry = (top) => {
	const entries = new Map();
	const stack = [[top, false]];
	while (stack.length > 0) {
		const [node, visited] = stack.pop();
		if (node instanceof HypermapList && !visited) {
			stack.push([node, true]);
			for (const child of listChildren(node)) {
				if (!(child instanceof HypermapMap)) {
					stack.push([child, false]);
				}
			}
			continue;
		}
		const entry = thaw(attributesOf(node));
		if (node instanceof HypermapList) {
			const children = {};
			listChildren(node).forEach((child, index) => {
				const described = entries.get(child);
				if (described) {
					defineEntry(children, String(index), described);
				}
			});
			if (!isEmpty(children)) {
				defineEntry(entry, 'children', children);
			}
		}
		entries.set(node, isEmpty(entry) ? null : entry);
	}
	return entries.get(top);
};

const sourceAttributes = (map) => {
	const attributes = thaw(attributesOf(map));
	const children = {};
	for (const [key, child] of mapChildren(map)) {
		const entry = child instanceof HypermapMap ? null : childEntry(child);
		if (entry) {
			defineEntry(children, key, entry);
		}
	}
	if (!isEmpty(children)) {
		defineEntry(attributes, 'children', children);
	}
	return isEmpty(attributes) ? null : attributes;
};

// Serialises iteratively: lossless (source) or the view.
const serialise = (root, source) => {
	const output = (node) => {
		if (node instanceof HypermapValue) {
			return node.value;
		}
		if (node instanceof HypermapList) {
			return [];
		}
		const object = {};
		const attributes = source ? sourceAttributes(node) : (isControl(node) ? { type: 'control' } : null);
		if (attributes) {
			defineEntry(object, '#', attributes);
		}
		return object;
	};
	const result = output(root);
	const stack = [[root, result]];
	while (stack.length > 0) {
		const [node, target] = stack.pop();
		if (node instanceof HypermapList) {
			for (const child of listChildren(node)) {
				const value = output(child);
				target.push(value);
				if (!(child instanceof HypermapValue)) {
					stack.push([child, value]);
				}
			}
		} else if (node instanceof HypermapMap) {
			for (const [key, child] of mapChildren(node)) {
				const value = output(child);
				defineEntry(target, key, value);
				if (!(child instanceof HypermapValue)) {
					stack.push([child, value]);
				}
			}
		}
	}
	return result;
};

// Internal to the polyfill: undoes a map delete in place.
export const mapInsertAt = (map, key, child, position) => {
	if (position < 0 || position > map.size || map.has(key) || parentOf(child)) {
		throw new RangeError('Can\'t restore the key at that position');
	}
	insertAtPosition(map, key, child, position);
};

// An exact, compact encoding of a subtree, including the attributes of
// lists and values that JSON can't hold: [kind, attributes, contents], with
// kind 0 for maps, 1 for lists and 2 for values. Used to sync replicas.
const encodeOne = (node) => {
	const attributes = attributesOf(node);
	const encodedAttributes = isEmpty(attributes) ? null : thaw(attributes);
	if (node instanceof HypermapMap) {
		return [0, encodedAttributes, []];
	}
	if (node instanceof HypermapList) {
		return [1, encodedAttributes, []];
	}
	return [2, encodedAttributes, node.value];
};

export const encode = (root) => {
	const result = encodeOne(root);
	const stack = [[root, result]];
	while (stack.length > 0) {
		const [node, encoded] = stack.pop();
		if (node instanceof HypermapMap) {
			for (const [key, child] of mapChildren(node)) {
				const item = encodeOne(child);
				encoded[2].push([key, item]);
				stack.push([child, item]);
			}
		} else if (node instanceof HypermapList) {
			for (const child of listChildren(node)) {
				const item = encodeOne(child);
				encoded[2].push(item);
				stack.push([child, item]);
			}
		}
	}
	return result;
};

// Decodes an encoding, which may come from an untrusted sandbox, so every
// part is checked, and attributes are read as from a resource.
const decodeOne = (encoded) => {
	if (!Array.isArray(encoded) || encoded.length !== 3) {
		throw new TypeError('Malformed node encoding');
	}
	const [kind, attributes, contents] = encoded;
	let node;
	if (kind === 0 || kind === 1) {
		if (!Array.isArray(contents)) {
			throw new TypeError('Malformed node encoding');
		}
		node = kind === 0 ? new HypermapMap() : new HypermapList();
	} else if (kind === 2) {
		node = new HypermapValue(contents);
	} else {
		throw new TypeError('Malformed node encoding');
	}
	if (attributes !== null) {
		if (!isPlainObject(attributes)) {
			throw new TypeError('Malformed node encoding');
		}
		setAttributesOf(node, readAttributes(attributes));
	}
	return node;
};

export const decode = (encoded) => {
	const root = decodeOne(encoded);
	const stack = [[root, encoded]];
	while (stack.length > 0) {
		const [node, source] = stack.pop();
		if (node instanceof HypermapMap) {
			for (const entry of source[2]) {
				if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || entry[0] === '#' || node.has(entry[0])) {
					throw new TypeError('Malformed node encoding');
				}
				const child = decodeOne(entry[1]);
				appendBuilt(node, entry[0], child);
				stack.push([child, entry[1]]);
			}
		} else if (node instanceof HypermapList) {
			const children = listChildren(node);
			for (const item of source[2]) {
				const child = decodeOne(item);
				setIndex(child, children.push(child) - 1);
				setParent(child, node);
				stack.push([child, item]);
			}
		}
	}
	return root;
};

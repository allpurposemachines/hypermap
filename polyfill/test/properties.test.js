// Property-based tests: random documents and random sequences of mutations,
// checked against a deliberately simple reference model.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Hypermap, HypermapList, HypermapMap, HypermapNode, HypermapValue } from '../src/index.js';
import { arbitraries } from './arbitraries.js';

const runs = Number(globalThis.process?.env?.HYPERMAP_RUNS ?? 200);
const assert = (property) => fc.assert(property, { numRuns: runs });

const allNodes = (root) => {
	const nodes = [];
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		nodes.push(node);
		if (node instanceof HypermapMap) {
			stack.push(...[...node.values()].reverse());
		} else if (node instanceof HypermapList) {
			stack.push(...[...node].reverse());
		}
	}
	return nodes;
};

const checkInvariants = (root) => {
	const hypermap = new Hypermap(root);
	for (const node of allNodes(root)) {
		expect(hypermap.node(node.path)).toBe(node);
		if (node instanceof HypermapMap) {
			for (const [key, child] of node) {
				expect(child.parentNode).toBe(node);
				expect(child.key).toBe(key);
			}
		} else if (node instanceof HypermapList) {
			node.forEach((child, index) => {
				expect(child.parentNode).toBe(node);
				expect(child.key).toBe(index);
			});
		}
	}
};

describe('parsing and serialising', () => {
	it('round-trips plain JSON without # keys exactly, in both forms', () => {
		assert(fc.property(arbitraries.plainJson, (json) => {
			const node = HypermapNode.from(json);
			expect(node.toSource()).toEqual(json);
			expect(node.toJSON()).toEqual(json);
		}));
	});

	it('round-trips HyperMap documents with valid attributes exactly', () => {
		assert(fc.property(arbitraries.document, (json) => {
			expect(HypermapNode.from(json).toSource()).toEqual(json);
		}));
	});

	it('keeps attributes set on any node under a map, lists and values in lists included', () => {
		const setting = fc.array(fc.tuple(fc.nat(), arbitraries.extensions), { maxLength: 6 });
		assert(fc.property(arbitraries.document, setting, (json, settings) => {
			const root = HypermapMap.from({ r: json });
			const nodes = allNodes(root);
			for (const [index, attributes] of settings) {
				const node = nodes[index % nodes.length];
				for (const [name, value] of Object.entries(attributes)) {
					node.setAttribute(name, value);
				}
			}
			const copy = HypermapNode.from(root.toSource());
			expect(allNodes(copy).map((node) => node.attributes)).toEqual(nodes.map((node) => node.attributes));
		}));
	});

	it('normalises anything else: parsing the source again gives the same source', () => {
		assert(fc.property(arbitraries.messyDocument, (json) => {
			let source;
			try {
				source = HypermapNode.from(json).toSource();
			} catch (error) {
				expect(error).toBeInstanceOf(TypeError);
				return;
			}
			expect(HypermapNode.from(source).toSource()).toEqual(source);
		}));
	});

	it('produces the view with JSON.stringify', () => {
		assert(fc.property(arbitraries.document, (json) => {
			const node = HypermapNode.from(json);
			// Compared through JSON on both sides, since JSON has no -0.
			expect(JSON.parse(JSON.stringify(node))).toEqual(JSON.parse(JSON.stringify(node.toJSON())));
		}));
	});

	it('leaves only control markers in the view', () => {
		assert(fc.property(arbitraries.document, (json) => {
			const text = JSON.stringify(HypermapNode.from(json).toJSON());
			const markers = [];
			JSON.parse(text, (key, value) => {
				if (key === '#') {
					markers.push(value);
				}
				return value;
			});
			expect(markers.every((marker) => JSON.stringify(marker) === '{"type":"control"}')).toBe(true);
		}));
	});

	it('gives every node a path that leads back to it', () => {
		assert(fc.property(arbitraries.document, (json) => {
			checkInvariants(HypermapNode.from(json));
		}));
	});
});

// The reference model: plain objects, no events, no records.
class Ref {
	constructor(kind, value) {
		this.kind = kind;
		this.value = value;
		this.attributes = {};
		this.children = kind === 'map' ? new Map() : kind === 'list' ? [] : null;
		this.parent = null;
	}

	static from(json) {
		return Ref.fromNode(HypermapNode.from(json));
	}

	static fromNode(node) {
		const kind = node instanceof HypermapMap ? 'map' : node instanceof HypermapList ? 'list' : 'value';
		const ref = new Ref(kind, kind === 'value' ? node.value : undefined);
		ref.attributes = structuredClone({ ...node.attributes });
		if (kind === 'map') {
			for (const [key, child] of node) {
				const c = Ref.fromNode(child);
				c.parent = ref;
				ref.children.set(key, c);
			}
		} else if (kind === 'list') {
			for (const child of node) {
				const c = Ref.fromNode(child);
				c.parent = ref;
				ref.children.push(c);
			}
		}
		return ref;
	}

	source() {
		return Ref.toNode(this).toSource();
	}

	static toNode(ref) {
		const node = ref.kind === 'map' ? new HypermapMap() : ref.kind === 'list' ? new HypermapList() : new HypermapValue(ref.value);
		for (const [name, value] of Object.entries(ref.attributes)) {
			node.setAttribute(name, value);
		}
		if (ref.kind === 'map') {
			for (const [key, child] of ref.children) {
				node.set(key, Ref.toNode(child));
			}
		} else if (ref.kind === 'list') {
			for (const child of ref.children) {
				node.append(Ref.toNode(child));
			}
		}
		return node;
	}

	all() {
		const nodes = [];
		const stack = [this];
		while (stack.length > 0) {
			const node = stack.pop();
			nodes.push(node);
			if (node.kind === 'map') {
				stack.push(...[...node.children.values()].reverse());
			} else if (node.kind === 'list') {
				stack.push(...[...node.children].reverse());
			}
		}
		return nodes;
	}

	detach() {
		const parent = this.parent;
		if (!parent) {
			return;
		}
		if (parent.kind === 'map') {
			for (const [key, child] of parent.children) {
				if (child === this) {
					parent.children.delete(key);
				}
			}
		} else {
			parent.children.splice(parent.children.indexOf(this), 1);
		}
		this.parent = null;
	}

	isInclusiveAncestorOf(node) {
		for (let n = node; n; n = n.parent) {
			if (n === this) {
				return true;
			}
		}
		return false;
	}
}

class RefError extends Error {
	constructor(name) {
		super(name);
		this.kind = name;
	}
}

// Applies one operation to the reference model, throwing a RefError for the
// error the real implementation should throw.
const applyRef = (root, op) => {
	const nodes = root.all();
	const target = nodes[op.target % nodes.length];
	const child = () => {
		if (op.source.kind === 'json') {
			return Ref.from(op.source.json);
		}
		const node = nodes[op.source.index % nodes.length];
		if (node.isInclusiveAncestorOf(target)) {
			throw new RefError('HierarchyRequestError');
		}
		return node;
	};
	const sizeAfterMove = (node) => target.children.length - (node.parent === target ? 1 : 0);
	if (op.kind === 'mapReset') {
		const keys = [...target.children.keys()];
		if (keys.length === 0) {
			return;
		}
		const key = keys[op.index % keys.length];
		const own = target.children.get(key);
		return applyRef(root, { ...op, kind: 'mapSet', key, source: op.own ? { kind: 'node', index: nodes.indexOf(own) } : op.source });
	}
	switch (op.kind) {
		case 'mapSet': {
			const node = child();
			if (target.children.get(op.key) === node) {
				return;
			}
			node.detach();
			const old = target.children.get(op.key);
			if (old) {
				old.parent = null;
			}
			target.children.set(op.key, node);
			node.parent = target;
			return;
		}
		case 'mapDelete': {
			const keys = [...target.children.keys()];
			const key = keys.length ? keys[op.index % keys.length] : 'missing';
			const old = target.children.get(key);
			if (old) {
				old.detach();
			}
			return;
		}
		case 'listInsert':
		case 'listAppend':
		case 'listPrepend': {
			const node = child();
			const limit = sizeAfterMove(node);
			const index = op.kind === 'listAppend' ? limit : op.kind === 'listPrepend' ? 0 : op.index;
			if (index > limit) {
				throw new RefError('RangeError');
			}
			node.detach();
			target.children.splice(index, 0, node);
			node.parent = target;
			return;
		}
		case 'listSet': {
			const node = child();
			if (target.children[op.index] === node) {
				return;
			}
			if (op.index >= target.children.length - (node.parent === target ? 1 : 0)) {
				throw new RefError('RangeError');
			}
			node.detach();
			const old = target.children[op.index];
			old.parent = null;
			target.children[op.index] = node;
			node.parent = target;
			return;
		}
		case 'listDelete': {
			if (op.index >= target.children.length) {
				throw new RefError('RangeError');
			}
			target.children[op.index].detach();
			return;
		}
		case 'value':
			target.value = op.value;
			return;
		case 'setAttribute':
			target.attributes[op.name] = structuredClone(op.value);
			return;
		case 'removeAttribute':
			delete target.attributes[op.name];
			return;
	}
};

const applyReal = (root, op) => {
	const nodes = allNodes(root);
	const target = nodes[op.target % nodes.length];
	const child = () => (op.source.kind === 'json' ? op.source.json : nodes[op.source.index % nodes.length]);
	if (op.kind === 'mapReset') {
		const keys = [...target.keys()];
		if (keys.length === 0) {
			return;
		}
		const key = keys[op.index % keys.length];
		return target.set(key, op.own ? target.at(key) : child());
	}
	switch (op.kind) {
		case 'mapSet': return target.set(op.key, child());
		case 'mapDelete': {
			const keys = [...target.keys()];
			return target.delete(keys.length ? keys[op.index % keys.length] : 'missing');
		}
		case 'listInsert': return target.insert(op.index, child());
		case 'listAppend': return target.append(child());
		case 'listPrepend': return target.prepend(child());
		case 'listSet': return target.set(op.index, child());
		case 'listDelete': return target.delete(op.index);
		case 'value': target.value = op.value; return;
		case 'setAttribute': return target.setAttribute(op.name, op.value);
		case 'removeAttribute': return target.removeAttribute(op.name);
	}
};

const applicable = (ref, op) => {
	const nodes = ref.all();
	const target = nodes[op.target % nodes.length];
	if (op.kind.startsWith('map')) {
		return target.kind === 'map';
	}
	if (op.kind.startsWith('list')) {
		return target.kind === 'list';
	}
	if (op.kind === 'value') {
		return target.kind === 'value';
	}
	return true;
};

// An order-sensitive form of a tree, since toEqual() ignores key order.
const shape = (node) => {
	if (node instanceof Ref) {
		const children = node.kind === 'map' ? [...node.children].map(([k, c]) => [k, shape(c)])
			: node.kind === 'list' ? node.children.map(shape) : node.value;
		return [node.kind, Object.entries(node.attributes), children];
	}
	const kind = node instanceof HypermapMap ? 'map' : node instanceof HypermapList ? 'list' : 'value';
	const children = kind === 'map' ? [...node].map(([k, c]) => [k, shape(c)])
		: kind === 'list' ? [...node].map(shape) : node.value;
	return [kind, Object.entries(node.attributes), children];
};

describe('mutations', () => {
	it('match the reference model, including errors', () => {
		assert(fc.property(arbitraries.document, fc.array(arbitraries.operation, { maxLength: 40 }), (json, ops) => {
			const real = HypermapNode.from(json);
			const ref = Ref.from(json);
			for (const op of ops) {
				if (!applicable(ref, op)) {
					continue;
				}
				let expected = null;
				try {
					applyRef(ref, op);
				} catch (error) {
					expected = error.kind;
				}
				let actual = null;
				try {
					applyReal(real, op);
				} catch (error) {
					actual = error.name;
				}
				expect(actual).toBe(expected);
				expect(shape(real)).toEqual(shape(ref));
			}
			checkInvariants(real);
		}));
	});
});

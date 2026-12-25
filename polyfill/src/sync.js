// Keeps a script's replica of a subtree in step with the authoritative tree.
//
// The user agent's tree is the authority. Both sides turn their changes
// into operations with paths taken at the moment of the change. A replica
// applies its script's changes at once (scripts read their own writes), and
// keeps them pending until the upstream acknowledges or refuses them. When
// a remote operation arrives, the replica undoes its pending changes,
// applies the remote one, and redoes them. Messages are FIFO, so a remote
// operation that arrives while a change is pending was ordered before it
// upstream, and both sides end up applying the same operations in the
// same order, with the same outcome.

import { addTap, withoutRecords } from './observer.js';
import { decode, encode, HypermapList, HypermapMap, HypermapValue, mapInsertAt, setReady } from './nodes.js';
import { awaitScripts, unreadyPaths } from './ready.js';

const malformed = () => new TypeError('Malformed sync operation');

const isTokenList = (value) =>
	Array.isArray(value) && value.every((t) => typeof t === 'string' || Number.isInteger(t));

// Resolves path tokens strictly: map keys are strings, list indices numbers.
const resolve = (root, tokens) => {
	if (!isTokenList(tokens)) {
		throw malformed();
	}
	let node = root;
	for (const token of tokens) {
		node = childAt(node, token);
	}
	return node;
};

const childAt = (node, key) => {
	if (node instanceof HypermapMap && typeof key === 'string' && node.has(key)) {
		return node.at(key);
	}
	if (node instanceof HypermapList && Number.isInteger(key) && key >= 0 && key < node.size) {
		return node.at(key);
	}
	throw new RangeError(`No child at ${JSON.stringify(key)}`);
};

const expectMap = (node) => {
	if (!(node instanceof HypermapMap)) {
		throw new TypeError('Expected a map');
	}
	return node;
};

const expectList = (node) => {
	if (!(node instanceof HypermapList)) {
		throw new TypeError('Expected a list');
	}
	return node;
};

// Finds where a move leads, which was taken after the node's removal, and
// checks that it can go there. This is before anything changes, because every
// other replica of the tree would see a move that was tried and undone.
const destinationOf = (root, { from, to, mode }) => {
	const source = resolve(root, from.p);
	const moved = childAt(source, from.k);
	const isList = source instanceof HypermapList;
	if (!isTokenList(to.p)) {
		throw malformed();
	}
	let parent = root;
	for (const token of to.p) {
		const shifted = parent === source && isList && Number.isInteger(token) && token >= from.k;
		parent = childAt(parent, shifted ? token + 1 : token);
		if (parent === moved) {
			throw new RangeError('A node can\'t be moved into itself');
		}
	}
	if (mode === 'set') {
		if (typeof to.k !== 'string' || to.k === '#') {
			throw malformed();
		}
		expectMap(parent);
	} else if (mode === 'insert' || mode === 'replace') {
		const size = expectList(parent).size - (parent === source ? 1 : 0);
		if (!Number.isInteger(to.k) || to.k < 0 || to.k > size || (mode === 'replace' && to.k === size)) {
			throw new RangeError(`Index ${String(to.k)} is out of range`);
		}
	} else {
		throw malformed();
	}
	return { source, moved, parent };
};

const place = (parent, mode, key, node) => {
	if (mode === 'set') {
		if (typeof key !== 'string') {
			throw malformed();
		}
		expectMap(parent).set(key, node);
	} else if (mode === 'insert') {
		expectList(parent).insert(key, node);
	} else if (mode === 'replace') {
		const list = expectList(parent);
		childAt(list, key);
		list.set(key, node);
	} else {
		throw malformed();
	}
};

// Applies an operation. node, if given, is used instead of decoding n, so a
// replica redoing its own change keeps the node's identity.
export const applyOp = (root, op, node = null) => {
	if (op === null || typeof op !== 'object') {
		throw malformed();
	}
	switch (op.t) {
		case 'set':
			return place(resolve(root, op.p), 'set', op.k, node ?? decode(op.n));
		case 'insert':
			return place(resolve(root, op.p), 'insert', op.i, node ?? decode(op.n));
		case 'replace':
			return place(resolve(root, op.p), 'replace', op.i, node ?? decode(op.n));
		case 'delete': {
			const map = expectMap(resolve(root, op.p));
			childAt(map, op.k);
			return map.delete(op.k);
		}
		case 'remove': {
			const list = expectList(resolve(root, op.p));
			childAt(list, op.i);
			return list.delete(op.i);
		}
		case 'value': {
			const target = resolve(root, op.p);
			if (!(target instanceof HypermapValue)) {
				throw new TypeError('Expected a value');
			}
			target.value = op.v;
			return;
		}
		case 'attr': {
			const target = resolve(root, op.p);
			if (typeof op.name !== 'string') {
				throw malformed();
			}
			return op.remove ? target.removeAttribute(op.name) : target.setAttribute(op.name, op.v);
		}
		case 'move': {
			if (!op.from || !op.to) {
				throw malformed();
			}
			const { source, moved, parent } = destinationOf(root, op);
			source.delete(op.from.k);
			return place(parent, op.mode, op.to.k, moved);
		}
		default:
			throw malformed();
	}
};

// Turns a change into an operation, with the removed node (for merging a
// removal and an addition into a move) kept outside the operation.
const describeChange = (init, path) => {
	const added = init.addedNodes?.[0] ?? null;
	const removed = init.removedNodes?.[0] ?? null;
	const { target, key } = init;
	if (init.type === 'value') {
		return { op: { t: 'value', p: path, v: init.newValue } };
	}
	if (init.type === 'attributes') {
		return {
			op: init.removed
				? { t: 'attr', p: path, name: init.attributeName, remove: true }
				: { t: 'attr', p: path, name: init.attributeName, v: init.newValue },
		};
	}
	if (target instanceof HypermapMap) {
		return added
			? { op: { t: 'set', p: path, k: key, n: encode(added) }, added, mode: 'set' }
			: { op: { t: 'delete', p: path, k: key }, removed };
	}
	if (added && removed) {
		return { op: { t: 'replace', p: path, i: key, n: encode(added) }, added, mode: 'replace' };
	}
	return added
		? { op: { t: 'insert', p: path, i: key, n: encode(added) }, added, mode: 'insert' }
		: { op: { t: 'remove', p: path, i: key }, removed };
};

// How to undo a change, in place, keeping node identity.
const inverseOf = (init, path) => {
	const added = init.addedNodes?.[0] ?? null;
	const removed = init.removedNodes?.[0] ?? null;
	const { key } = init;
	return (root) => {
		const target = resolve(root, path);
		if (init.type === 'value') {
			target.value = init.oldValue;
		} else if (init.type === 'attributes') {
			if (init.hadValue) {
				target.setAttribute(init.attributeName, init.oldValue);
			} else {
				target.removeAttribute(init.attributeName);
			}
		} else if (target instanceof HypermapMap) {
			if (added && removed) {
				target.set(key, removed);
			} else if (added) {
				target.delete(key);
			} else {
				mapInsertAt(target, key, removed, init.position);
			}
		} else if (added && removed) {
			target.set(key, removed);
		} else if (added) {
			target.delete(key);
		} else {
			target.insert(key, removed);
		}
	};
};

// A removal followed at once by the addition of the same node is a move.
// last is the previous change, which owns the outbox's last item.
const asMove = (last, change, lastItem) => {
	if (!change.added || !last?.removed || last.removed !== change.added || last.item !== lastItem) {
		return null;
	}
	const from = last.op.t === 'delete' ? { p: last.op.p, k: last.op.k } : { p: last.op.p, k: last.op.i };
	const to = change.op.t === 'set' ? { p: change.op.p, k: change.op.k } : { p: change.op.p, k: change.op.i };
	return { t: 'move', from, to, mode: change.mode };
};

class Endpoint {
	#send;
	#schedule;
	#scheduled = false;
	#closed = false;
	#untap;
	outbox = [];

	constructor(root, send, { schedule = (task) => queueMicrotask(task) } = {}) {
		this.#send = send;
		this.#schedule = schedule;
		this.#untap = addTap(root, (init, path) => this.tapped(init, path));
	}

	get closed() {
		return this.#closed;
	}

	enqueue(item) {
		this.outbox.push(item);
		if (!this.#scheduled) {
			this.#scheduled = true;
			this.#schedule(() => this.flush());
		}
	}

	flush() {
		this.#scheduled = false;
		if (this.#closed || this.outbox.length === 0) {
			return;
		}
		const items = this.outbox;
		this.outbox = [];
		this.#send(items);
	}

	close() {
		this.#closed = true;
		this.outbox = [];
		this.#untap();
	}
}

// The user agent's end, for one replica of the subtree at root.
export class Upstream extends Endpoint {
	#root;
	#applying = false;
	#last = null;
	// What a replica starts from, and which nodes in it aren't ready.
	snapshot;
	unready;

	constructor(root, send, options) {
		super(root, send, options);
		this.#root = root;
		this.snapshot = encode(root);
		this.unready = unreadyPaths(root);
	}

	tapped(init, path) {
		if (this.#applying || this.closed) {
			return;
		}
		const change = describeChange(init, path);
		const move = asMove(this.#last, change, this.outbox.at(-1));
		if (move) {
			this.#last.item.op = move;
			this.#last = null;
			return;
		}
		change.item = { t: 'op', op: change.op };
		const unready = change.added ? unreadyPaths(change.added) : [];
		if (unready.length > 0) {
			change.item.unready = unready;
		}
		this.#last = change;
		this.enqueue(change.item);
	}

	// Says that the node at a path has become ready.
	ready(path) {
		this.enqueue({ t: 'ready', p: path });
	}

	// Applies a batch of the replica's operations, answering each in order.
	receive(ops) {
		if (this.closed) {
			return;
		}
		for (const op of ops) {
			let ok = true;
			this.#applying = true;
			try {
				applyOp(this.#root, op);
			} catch {
				ok = false;
			} finally {
				this.#applying = false;
			}
			this.#last = null;
			this.enqueue({ t: ok ? 'ack' : 'nack' });
		}
	}
}

// The sandbox's end: a replica its scripts read and write directly.
export class Replica extends Endpoint {
	#root;
	#pending = [];
	#mode = 'local';
	#redoing = null;
	// The paths that aren't ready in the node being added.
	#unready = [];

	constructor(snapshot, send, { unready = [], ...options } = {}) {
		const root = decode(snapshot);
		super(root, send, options);
		this.#root = root;
		this.#setUnready(root, unready);
	}

	#setUnready(node, paths) {
		for (const path of paths) {
			setReady(resolve(node, path), false);
		}
	}

	get root() {
		return this.#root;
	}

	get pending() {
		return this.#pending.length;
	}

	tapped(init, path) {
		if (this.closed) {
			return;
		}
		if (this.#mode === 'redo') {
			this.#redoing.inverse.push(inverseOf(init, path));
			return;
		}
		if (this.#mode === 'remote' && init.addedNodes?.length > 0) {
			this.#setUnready(init.addedNodes[0], this.#unready);
		}
		if (this.#mode !== 'local') {
			return;
		}
		const change = describeChange(init, path);
		const last = this.#pending.at(-1);
		const move = asMove(last, change, this.outbox.at(-1));
		if (move) {
			// The op object is the outbox item, so it's changed in place.
			for (const key of Object.keys(last.op)) {
				delete last.op[key];
			}
			Object.assign(last.op, move);
			last.removed = null;
			last.node = null;
			last.inverse.push(inverseOf(init, path));
			return;
		}
		if (change.added) {
			// As the user agent will, when it gets it.
			awaitScripts(change.added);
		}
		const entry = {
			op: change.op,
			node: change.added ?? null,
			removed: change.removed ?? null,
			inverse: [inverseOf(init, path)],
			applied: true,
		};
		entry.item = entry.op;
		this.#pending.push(entry);
		this.enqueue(change.op);
	}

	receive(items) {
		if (this.closed) {
			return;
		}
		for (const item of items) {
			if (item.t === 'op') {
				this.#unready = item.unready ?? [];
				this.#rebase(() => applyOp(this.#root, item.op));
			} else if (item.t === 'ready') {
				const node = this.nodeAt(item.p);
				if (node) {
					setReady(node, true);
					node.dispatchEvent(new Event('ready'));
				}
			} else if (item.t === 'ack' || item.t === 'nack') {
				const entry = this.#pending[0];
				if (!entry || (item.t === 'ack') !== entry.applied) {
					throw new Error('Replica out of sync with its upstream');
				}
				this.#pending.shift();
			}
		}
	}

	// Finds a node by a path in the upstream's terms, which don't include
	// this replica's pending changes.
	nodeAt(tokens) {
		if (this.#pending.length === 0) {
			try {
				return resolve(this.#root, tokens);
			} catch {
				return null;
			}
		}
		let node = null;
		this.#rebase(() => {
			try {
				node = resolve(this.#root, tokens);
			} catch {
				node = null;
			}
		});
		return node;
	}

	// Undoes pending changes, runs remote, then redoes them.
	#rebase(remote) {
		withoutRecords(() => {
			this.#mode = 'undo';
			for (const entry of this.#pending.toReversed()) {
				if (entry.applied) {
					for (const undo of entry.inverse.toReversed()) {
						undo(this.#root);
					}
				}
			}
		});
		this.#mode = 'remote';
		try {
			remote();
		} finally {
			withoutRecords(() => {
				this.#mode = 'redo';
				for (const entry of this.#pending) {
					this.#redoing = entry;
					entry.inverse = [];
					try {
						applyOp(this.#root, entry.op, entry.node);
						entry.applied = true;
					} catch {
						entry.applied = false;
						for (const undo of entry.inverse.toReversed()) {
							undo(this.#root);
						}
					}
				}
				this.#redoing = null;
				this.#mode = 'local';
			});
		}
	}
}

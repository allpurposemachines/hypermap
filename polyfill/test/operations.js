// Applies a generated operation (from arbitraries.js) to a real tree.
import { HypermapList, HypermapMap, HypermapValue } from '../src/index.js';

export const allNodes = (root) => {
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

const kindOf = (node) => (node instanceof HypermapMap ? 'map' : node instanceof HypermapList ? 'list' : 'value');

// Whether an operation applies to the node it picks (by kind).
export const applicable = (root, op) => {
	const nodes = allNodes(root);
	const kind = kindOf(nodes[op.target % nodes.length]);
	if (op.kind.startsWith('map')) {
		return kind === 'map';
	}
	if (op.kind.startsWith('list')) {
		return kind === 'list';
	}
	if (op.kind === 'value') {
		return kind === 'value';
	}
	return true;
};

export const applyOperation = (root, op) => {
	if (!applicable(root, op)) {
		return;
	}
	const nodes = allNodes(root);
	const target = nodes[op.target % nodes.length];
	const child = () => (op.source.kind === 'json' ? op.source.json : nodes[op.source.index % nodes.length]);
	switch (op.kind) {
		case 'mapReset': {
			const keys = [...target.keys()];
			if (keys.length === 0) {
				return;
			}
			const key = keys[op.index % keys.length];
			return target.set(key, op.own ? target.at(key) : child());
		}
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

void HypermapValue;

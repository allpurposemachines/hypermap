// Readiness: a node is ready once the scripts on it and below it have
// settled. Only a user agent can tell, so it says so, to its own tree and to
// each script's replica; nodes are ready unless something here says not.

import { HypermapList, HypermapMap, setReady } from './nodes.js';

// A node and everything under it, in tree order.
export const descendants = (root) => {
	const nodes = [];
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		nodes.push(node);
		const children = node instanceof HypermapMap || node instanceof HypermapList ? [...node.values()] : [];
		while (children.length > 0) {
			stack.push(children.pop());
		}
	}
	return nodes;
};

// A branch is new to the tree: every node with scripts on or below it isn't
// ready until the user agent says so. Returns those nodes, in tree order.
export const awaitScripts = (root) => {
	const nodes = descendants(root);
	const waiting = new Set();
	for (const node of nodes) {
		if (node.getAttribute('scripts')?.length > 0) {
			for (let at = node; !waiting.has(at); at = at.parentNode) {
				waiting.add(at);
				if (at === root) {
					break;
				}
			}
		}
	}
	for (const node of nodes) {
		setReady(node, !waiting.has(node));
	}
	return nodes.filter((node) => waiting.has(node));
};

// The paths, from a node, of those on and below it that aren't ready.
export const unreadyPaths = (root) => {
	const paths = [];
	for (const node of descendants(root)) {
		if (!node.ready) {
			const path = [];
			for (let at = node; at !== root; at = at.parentNode) {
				path.push(at.key);
			}
			paths.push(path.reverse());
		}
	}
	return paths;
};

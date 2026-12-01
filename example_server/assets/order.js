// Marks the order as filled after a while, unless the resource is closed first.
export const start = (hypermap, { signal }) => {
	const timer = setTimeout(() => {
		hypermap.root.set('status', 'filled');
	}, 5000);
	signal.addEventListener('abort', () => clearTimeout(timer));
};

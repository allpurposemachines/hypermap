// Counts the todos that are past their due date and not yet done.
export const start = (hypermap, { signal }) => {
	const count = () => {
		const now = Date.now();
		let overdue = 0;
		for (const todo of hypermap.root.at('todos').values()) {
			const dueAt = Date.parse(todo.at('dueAt').value);
			if (!todo.at('completed').value && dueAt < now) {
				overdue += 1;
			}
		}
		hypermap.root.at('overdue').value = overdue;
	};
	count();
	const timer = setInterval(count, 1000);
	signal.addEventListener('abort', () => clearInterval(timer));
};

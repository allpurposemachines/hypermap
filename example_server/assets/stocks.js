// Moves the prices every couple of seconds while the resource is open.
export const start = (hypermap, { signal }) => {
	const timer = setInterval(() => {
		for (const [, stock] of hypermap.root.at('market')) {
			const prevPrice = parseFloat(stock.at('price').value);
			const delta = (Math.random() * 10) - 5;
			const newPrice = Math.max(0.01, prevPrice + delta);
			stock.at('price').value = newPrice.toFixed(2);

			const pct = ((delta / prevPrice) * 100).toFixed(2);
			const sign = pct >= 0 ? '+' : '';
			stock.at('change').value = sign + pct + '%';
		}
	}, 2000);
	signal.addEventListener('abort', () => clearInterval(timer));
};

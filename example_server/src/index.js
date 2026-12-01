// Example HyperMap services. A service serves JSON with a few headers, and
// nothing else: clients bring their own user agent.
import { Hono } from 'hono';
import { fields, hypermap, link, serveHypermap } from './hypermap.js';
import { todos } from './todos.js';

export { TodoList } from './todos.js';

const app = new Hono();

app.use(serveHypermap);

app.get('/', (c) => hypermap(c, {
	todos: { '#': { href: '/todos/', method: 'POST' } },
	stocks: link('/stocks/'),
	sentiment: link('/sentiment/'),
}));

app.route('/', todos);

app.get('/sentiment/', (c) => hypermap(c, {
	'#': { scripts: ['/sentiment.js'] },
	home: link('/'),
	input: '',
	sentiment: null,
}));

const order = (ticker) => ({
	'#': { href: `/stocks/${ticker}/orders/`, method: 'POST' },
	quantity: 0,
});

const stock = (ticker, name, price, change) => ({
	ticker,
	name,
	price: (price + Math.random()).toFixed(2),
	change,
	buy: order(ticker),
	sell: order(ticker),
});

app.get('/stocks/', (c) => hypermap(c, {
	'#': { scripts: ['/stocks.js'] },
	home: link('/'),
	market: {
		acrn: stock('ACRN', 'Acorn Computers', 200, '+1.32%'),
		sclr: stock('SCLR', 'Sinclair Research', 100, '-0.75%'),
		amsd: stock('AMSD', 'Amstrad plc', 48, '+3.10%'),
	},
}));

app.post('/stocks/:ticker/orders/', async (c) => {
	const quantity = Number((await fields(c)).quantity) || 0;
	return c.redirect(`/stocks/${encodeURIComponent(c.req.param('ticker'))}/currentOrder/?quantity=${quantity}`, 303);
});

app.get('/stocks/:ticker/currentOrder/', (c) => hypermap(c, {
	'#': { scripts: ['/order.js'] },
	home: link('/'),
	ticker: c.req.param('ticker'),
	quantity: Number(c.req.query('quantity')) || 0,
	status: 'submitted',
}));

// Scripts and other static files, then a HyperMap error for anything else.
app.notFound(async (c) => {
	const asset = await c.env.ASSETS.fetch(c.req.raw);
	if (asset.ok) {
		return asset;
	}
	return hypermap(c, { error: `Nothing at ${new URL(c.req.url).pathname}`, home: link('/') }, 404);
});

export default app;

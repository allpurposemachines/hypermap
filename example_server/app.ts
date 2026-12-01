import { Application, Router } from 'jsr:@oak/oak@12.6.3';

// A HyperMap service serves JSON with a few headers, and nothing else: the
// client brings its own user agent (see issue #36).
const hypermapType = 'application/vnd.hypermap+json';

const router = new Router();

const respond = (ctx: { response: { type?: string; body?: unknown } }, body: unknown) => {
	ctx.response.type = hypermapType;
	ctx.response.body = JSON.stringify(body);
};

const nav = {
	home: {
		'#': {
			href: '/'
		}
	}
};

router
	.get('/', (ctx) => {
		const index = {
			sentimentAnalysisLocal: {
				'#': {
					href: '/sentiment/'
				}
			},
			stocks: {
				'#': {
					href: '/stocks/'
				}
			}
		};
		respond(ctx, { nav, ...index });
	})
	.get('/sentiment/', (ctx) => {
		const body = {
			'#': {
				scripts: ['/sentiment.js']
			},
			input: '',
			sentiment: null
		};
		respond(ctx, { nav, ...body });
	})
	.get('/stocks/', (ctx) => {
		const submitOrder = (ticker: string) => ({
			'#': {
				href: ticker + '/orders/',
				method: 'POST'
			},
			quantity: 0
		});

		const body = {
			'#': {
				scripts: ['/stocks.js']
			},
			market: {
				acrn: {
					ticker: 'ACRN',
					name: 'Acorn Computers',
					price: (200.0 + Math.random()).toFixed(2),
					change: '+1.32%',
					buy: submitOrder('ACRN'),
					sell: submitOrder('ACRN')
				},
				sclr: {
					ticker: 'SCLR',
					name: 'Sinclair Research',
					price: (100.0 + Math.random()).toFixed(2),
					change: '-0.75%',
					buy: submitOrder('SCLR'),
					sell: submitOrder('SCLR')
				},
				amsd: {
					ticker: 'AMSD',
					name: 'Amstrad plc',
					price: (48.0 + Math.random()).toFixed(2),
					change: '+3.10%',
					buy: submitOrder('AMSD'),
					sell: submitOrder('AMSD')
				}
			}
		};

		respond(ctx, { nav, ...body });
	})
	.post('/stocks/:ticker/orders/', async (ctx) => {
		const body = await ctx.request.body().value;
		const data = {
			ticker: ctx.params.ticker,
			...body
		};
		ctx.response.redirect(
			`/stocks/${data.ticker}/currentOrder/?quantity=${data.quantity}`
		);
		ctx.response.status = 303;
	})
	.get('/stocks/:ticker/currentOrder/', (ctx) => {
		const quantity = ctx.request.url.searchParams.get('quantity');
		const body = {
			'#': {
				scripts: ['/order.js']
			},
			ticker: ctx.params.ticker,
			quantity: Number(quantity),
			status: 'submitted'
		};

		respond(ctx, { nav, ...body });
	});

const app = new Application();

// What every HyperMap service sends: CORS for resources and scripts (and
// answers to preflights, which JSON bodies and capabilities trigger), and no
// referrers.
app.use(async (ctx, next) => {
	ctx.response.headers.set('Access-Control-Allow-Origin', '*');
	ctx.response.headers.set('Access-Control-Allow-Methods', '*');
	// The wildcard doesn't cover Authorization, so it's named.
	ctx.response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, *');
	ctx.response.headers.set('Referrer-Policy', 'no-referrer');
	if (ctx.request.method === 'OPTIONS') {
		ctx.response.status = 204;
		return;
	}
	await next();
});

app.use(router.routes());

app.use(async (context, next) => {
	try {
		context.response.type = 'application/javascript';
		await context.send({
			root: `${Deno.cwd()}/example_server/assets`
		});
	} catch {
		await next();
	}
});

await app.listen({ port: 8000 });

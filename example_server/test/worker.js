// Starts the example server in workerd, as `wrangler dev` would, on free
// ports, without persisting Durable Object state between runs: once as it's
// configured, and once with lists that expire within seconds, whose rate
// limit the tests can also use up without affecting the others.
import { unstable_startWorker } from 'wrangler';

const workers = [];

const start = async (bindings) => {
	const worker = await unstable_startWorker({
		config: 'wrangler.jsonc',
		bindings,
		dev: {
			server: { hostname: '127.0.0.1', port: 0 },
			inspector: false,
			persist: false,
			logLevel: 'warn',
		},
	});
	workers.push(worker);
	return (await worker.url).origin;
};

export async function setup({ provide }) {
	provide('origin', await start());
	provide('expiringOrigin', await start({ LIST_LIFETIME_SECONDS: { type: 'json', value: 2 } }));
}

export async function teardown() {
	await Promise.all(workers.map((worker) => worker.dispose()));
}

// Starts the example server in workerd, as `wrangler dev` would, on a free
// port, without persisting Durable Object state between runs.
import { unstable_startWorker } from 'wrangler';

let worker;

export async function setup({ provide }) {
	worker = await unstable_startWorker({
		config: 'wrangler.jsonc',
		dev: {
			server: { hostname: '127.0.0.1', port: 0 },
			inspector: false,
			persist: false,
			logLevel: 'warn',
		},
	});
	provide('origin', (await worker.url).origin);
}

export async function teardown() {
	await worker?.dispose();
}

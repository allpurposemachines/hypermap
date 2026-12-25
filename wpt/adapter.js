// Runs one web-platform-tests file in a script realm, the way a worker would:
// testharness.js, then the file's META scripts and the file itself, in the
// realm's global scope, as importScripts() would. The results go in the
// tree, at /result, for the runner to read.
//
// WPT's server serves this module next to the test (as `<test>.hypermap.js`,
// for `<test>.js`, with the test's variant as its query), so relative URLs in
// the test resolve as they would in a worker loaded from the test's
// directory.
//
// Like WPT's own worker wrappers, this gives the test harness two things the
// realm itself doesn't have: GLOBAL, and a location (realms have none, by
// design) holding the test's URL, which WPT's helpers read variants from.

// How long a file gets, unless the resource says otherwise, in `timeout`.
const TIMEOUT = 20_000;

const load = async (url) => {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`${url} answered ${response.status}`);
	}
	return response.text();
};

// Indirect eval runs in the global scope. Its top-level let, const and class
// declarations stay in that eval, though, so the META scripts and the test,
// which share them, are evaluated together.
const evaluate = (source, url) => (0, eval)(`${source}\n//# sourceURL=${url}`);

const meta = (source) => {
	const lines = [];
	for (const line of source.split('\n')) {
		const match = /^\/\/ META: ?(\w+)=(.*)$/.exec(line.trim());
		if (match) {
			lines.push([match[1], match[2].trim()]);
		} else if (line.trim() !== '' && !line.trim().startsWith('//')) {
			break;
		}
	}
	return lines;
};

const statuses = ['PASS', 'FAIL', 'TIMEOUT', 'NOTRUN', 'PRECONDITION_FAILED'];
const harnessStatuses = ['OK', 'ERROR', 'TIMEOUT', 'PRECONDITION_FAILED'];

export const start = async (h) => {
	const variant = new URL(import.meta.url).search;
	const test = new URL(import.meta.url.replace(/\.hypermap\.js(\?.*)?$/, '.js'));
	const report = (result) => h.root.set('result', result);
	let finished = false;
	const finish = (result) => {
		if (!finished) {
			finished = true;
			report(result);
		}
	};
	const timeout = h.root.at('timeout')?.value ?? TIMEOUT;
	setTimeout(() => finish({ status: 'TIMEOUT', message: `No result after ${timeout} ms`, tests: [] }), timeout);
	try {
		const source = await load(test);
		globalThis.GLOBAL = { isWindow: () => false, isWorker: () => true, isShadowRealm: () => false };
		globalThis.location ??= new URL(variant, test);
		evaluate(await load(new URL('/resources/testharness.js', test)), '/resources/testharness.js');
		// A browser realm is a document, whose load event has already fired;
		// testharness.js waits for it before finishing. In a document, it
		// would also time tests out itself; the runner does that instead.
		if (typeof document !== 'undefined' && document.readyState === 'complete') {
			globalThis.setup({ explicit_timeout: true });
			globalThis.dispatchEvent(new Event('load'));
		}
		globalThis.add_completion_callback((tests, status) =>
			finish({
				status: harnessStatuses[status.status] ?? String(status.status),
				message: status.message ?? null,
				tests: tests.map((t) => ({ name: t.name, status: statuses[t.status] ?? String(t.status), message: t.message ?? null })),
			}),
		);
		const scripts = [];
		for (const [key, value] of meta(source)) {
			if (key === 'script') {
				const url = new URL(value, test);
				scripts.push(`${await load(url)}\n;// ${url.pathname}\n`);
			} else if (key === 'title') {
				globalThis.META_TITLE = value;
			}
		}
		evaluate(scripts.join('') + source, test.pathname);
		globalThis.done();
	} catch (error) {
		finish({ status: 'ERROR', message: `${error?.name}: ${error?.message}`, tests: [] });
	}
};

// A small benchmark runner: warms up, then times batches until enough time
// has passed, and reports the median time per run. Works in Node and in
// browsers.
const now = () => performance.now();

export const suites = [];

export const describe = (name, define) => {
	const suite = { name, benches: [] };
	suites.push(suite);
	define((label, fn) => suite.benches.push({ label, fn }));
};

const measure = async (fn, { warmup = 200, time = 1000, minRuns = 10 } = {}) => {
	const warmupEnd = now() + warmup;
	while (now() < warmupEnd) {
		await fn();
	}
	const samples = [];
	const end = now() + time;
	while (now() < end || samples.length < minRuns) {
		const start = now();
		await fn();
		samples.push(now() - start);
	}
	samples.sort((a, b) => a - b);
	return { median: samples[Math.floor(samples.length / 2)], p90: samples[Math.floor(samples.length * 0.9)], runs: samples.length };
};

export const run = async (options) => {
	const results = [];
	for (const suite of suites) {
		for (const { label, fn } of suite.benches) {
			const result = await measure(fn, options);
			results.push({ suite: suite.name, label, ...result });
		}
	}
	return results;
};

export const format = (results) => {
	const lines = [];
	let suite = null;
	for (const r of results) {
		if (r.suite !== suite) {
			suite = r.suite;
			lines.push('', suite);
		}
		lines.push(`  ${r.label.padEnd(62)} ${r.median.toFixed(3).padStart(10)} ms  (p90 ${r.p90.toFixed(3)} ms, ${r.runs} runs)`);
	}
	return lines.join('\n');
};

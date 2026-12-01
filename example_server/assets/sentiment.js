import Sentiment from 'https://esm.sh/sentiment';

const sentimentAsText = (analyser, input) => {
	const score = analyser.analyze(input).comparative;
	if (score > 0.1) {
		return 'pos';
	} else if (score < -0.1) {
		return 'neg';
	}
	return 'neut';
};

// Updates the sentiment as the client types.
export const start = (hypermap) => {
	const analyser = new Sentiment();
	hypermap.addEventListener('input', () => {
		const text = hypermap.root.at('input').value ?? '';
		hypermap.root.set('sentiment', sentimentAsText(analyser, String(text)));
	});
};

//! A script can't take data to an origin other than the resource's and its
//! own: once its static imports are fetched, it can import only from those,
//! so nothing it knows can end up in another origin's URL. (Its connections
//! are limited from the start: see platform.rs.)

mod common;

use common::{local, page, serve, serve_script, until};
use mech_core::page::Page;
use serde_json::{Value, json};

async fn results(page: &Page) -> Value {
	page.start_scripts().await;
	until(|| page.source("/results").is_some()).await;
	page.source("/results").unwrap()
}

fn paths(seen: &std::sync::Mutex<Vec<common::Seen>>) -> Vec<String> {
	seen.lock().unwrap().iter().map(|seen| seen.line.split(' ').nth(1).unwrap().to_string()).collect()
}

#[test]
fn only_static_imports_reach_other_origins() {
	let (third, seen) = serve();
	let (origin, _) = serve_script(format!(
		r#"import '{third}/scripts/static.js';
		const importing = (url) => import(url).then(() => 'imported', (e) => e.name);
		const attempts = async (phase) => [
			await importing(`{third}/scripts/${{phase}}.js`),
			await importing(new URL(`/redirect?to={third}/scripts/${{phase}}-redirected.js`, import.meta.url)),
			await importing(`data:text/javascript,import '{third}/scripts/${{phase}}-data.js'`),
			await (0, eval)(`import('{third}/scripts/${{phase}}-eval.js')`).then(() => 'imported', (e) => e.name),
			await importing(new URL('/scripts/own.js', import.meta.url)),
			await importing(new URL('/redirect?to=/scripts/own-redirected.js', import.meta.url)),
			await importing('data:text/javascript,1'),
		];
		const evaluating = await attempts('evaluating');
		export const start = async (h) => {{
			h.root.set('results', [evaluating, await attempts('started')]);
		}};"#
	));
	local(async move {
		let page = page(json!({ "#": { "scripts": ["/scripts/script.js"] } }), &format!("{origin}/"));
		let expected = json!(["TypeError", "TypeError", "TypeError", "TypeError", "imported", "imported", "imported"]);
		assert_eq!(results(&page).await, json!([expected, expected]));
		assert_eq!(paths(&seen), vec!["/scripts/static.js"]);
	});
}

#[test]
fn a_script_from_another_origin_reaches_the_resources_origin_and_its_own() {
	let (cdn, _) = serve_script(
		r#"const importing = (url) => import(url).then(() => 'imported', (e) => e.name);
		export const start = async (h) => {
			h.root.set('results', [
				await importing(new URL('/scripts/own.js', import.meta.url)),
				await importing(new URL('/scripts/resource.js', h.url)),
				await importing(h.root.at('third').value + '/scripts/third.js'),
			]);
		};"#,
	);
	let (origin, _) = serve();
	let (third, seen) = serve();
	local(async move {
		let page = page(json!({ "#": { "scripts": [format!("{cdn}/scripts/script.js")] }, "third": third }), &format!("{origin}/"));
		assert_eq!(results(&page).await, json!(["imported", "imported", "TypeError"]));
		assert!(seen.lock().unwrap().is_empty());
	});
}

#[test]
fn static_imports_follow_redirects_to_other_origins() {
	let (third, seen) = serve();
	let (origin, _) = serve_script(format!("import '/redirect?to={third}/scripts/static.js'; export const start = (h) => h.root.set('results', true);"));
	local(async move {
		let page = page(json!({ "#": { "scripts": ["/scripts/script.js"] } }), &format!("{origin}/"));
		assert_eq!(results(&page).await, json!(true));
		assert_eq!(paths(&seen), vec!["/scripts/static.js"]);
	});
}

#[test]
fn load_errors_name_the_script() {
	let (origin, _) = serve_script("export const start = (;");
	local(async move {
		let page = page(json!({ "#": { "scripts": ["/missing.js", "/scripts/script.js"] } }), &format!("{origin}/"));
		let errors = std::rc::Rc::new(std::cell::RefCell::new(vec![]));
		let log = errors.clone();
		page.set_error_handler(Box::new(move |error| log.borrow_mut().push(error.message)));
		page.start_scripts().await;
		until(|| errors.borrow().len() == 2).await;
		for script in ["/missing.js", "/scripts/script.js"] {
			assert!(errors.borrow().iter().any(|error| error.contains(&format!("{origin}{script}"))), "{errors:?}");
		}
		assert!(errors.borrow().iter().all(|error| !error.contains("data:text/javascript")), "{errors:?}");
	});
}

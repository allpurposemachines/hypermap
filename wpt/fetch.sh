#!/bin/sh
# Checks out the pinned WPT commit into checkout/, with only the directories
# the realm runners use (WPT is large). Safe to rerun; after changing COMMIT
# or PATTERNS, it updates the checkout (which takes minutes).
set -euf # -f: the patterns aren't for the shell to expand
COMMIT=fa649586f35119af9032312ef21e300e41d1c3b6 # 2026-11-14
PATTERNS='/* !/*/ /docs/commands.json /resources/ /tools/ /common/ /infrastructure/ /interfaces/
/url/ /urlpattern/ /encoding/ /streams/ /compression/ /fetch/ /WebCryptoAPI/ /FileAPI/
/dom/events/ /dom/abort/ /html/webappapis/ /html/infrastructure/ /html/dom/ /webmessaging/
/web-locks/ /console/ /hr-time/ /user-timing/ /performance-timeline/ /wasm/ /websockets/
/eventsource/ /xhr/ /webidl/ /IndexedDB/ /webstorage/ /storage/'

here=$(cd "$(dirname "$0")" && pwd)
if [ ! -d "$here/checkout/.git" ]; then
	git clone --filter=blob:none --no-checkout https://github.com/web-platform-tests/wpt.git "$here/checkout"
	git -C "$here/checkout" sparse-checkout init --no-cone
fi
cd "$here/checkout"
wanted=$(printf '%s\n' $PATTERNS)
if [ "$(git sparse-checkout list 2>/dev/null)" != "$wanted" ]; then
	git sparse-checkout set $PATTERNS
fi
if [ "$(git rev-parse HEAD 2>/dev/null)" != "$COMMIT" ]; then
	git fetch --filter=blob:none origin "$COMMIT"
	git checkout --quiet "$COMMIT"
fi

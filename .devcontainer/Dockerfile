# Dev container for the whole HyperMap repo:
#   - Rust (mech_posix: the `mech` client; the Servo-based `mechd` isn't
#     supported here, as it's moving to Deno/V8, see issue #30)
#   - Deno (example_server)
#   - Node (www, Eleventy)
#   - uv + Bikeshed (spec)
#   - Caddy (local TLS dev server)
#   - scdoc (mech man page), gh, Jujutsu (jj), Claude Code
FROM mcr.microsoft.com/devcontainers/base:trixie

ARG NODE_MAJOR=26
ARG JJ_VERSION=0.47.1
ARG USERNAME=vscode

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
		build-essential pkg-config git curl ca-certificates gnupg unzip xz-utils \
		scdoc gh jq \
	&& rm -rf /var/lib/apt/lists/*

# Caddy from the official repository (Debian's package lags behind).
RUN curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
		| gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
	&& curl -fsSL 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
		> /etc/apt/sources.list.d/caddy-stable.list \
	&& apt-get update && apt-get install -y --no-install-recommends caddy \
	&& rm -rf /var/lib/apt/lists/*

# Node, matching www/.nvmrc's major version.
RUN set -eux; \
	case "$(dpkg --print-architecture)" in \
		amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo 'unsupported arch'; exit 1 ;; \
	esac; \
	base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"; \
	file="$(curl -fsSL "$base/SHASUMS256.txt" | grep -o "node-v[0-9.]*-linux-$arch.tar.xz" | head -n1)"; \
	curl -fsSLO "$base/$file"; \
	curl -fsSL "$base/SHASUMS256.txt" | grep " $file\$" | sha256sum -c -; \
	tar -xJf "$file" -C /usr/local --strip-components=1 --no-same-owner; \
	rm "$file"; \
	node --version; npm --version

# Deno and uv, system-wide.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y --no-modify-path \
	&& deno --version
RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh \
	&& uv --version

# Jujutsu, from the static (musl) release binary.
RUN set -eux; \
	case "$(dpkg --print-architecture)" in \
		amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; *) echo 'unsupported arch'; exit 1 ;; \
	esac; \
	curl -fsSL "https://github.com/jj-vcs/jj/releases/download/v${JJ_VERSION}/jj-v${JJ_VERSION}-$arch-unknown-linux-musl.tar.gz" \
		| tar -xz -C /usr/local/bin ./jj; \
	jj --version

USER ${USERNAME}
ENV PATH=/home/${USERNAME}/.cargo/bin:/home/${USERNAME}/.local/bin:${PATH}

# Rust via rustup (edition 2024 needs >= 1.85; stable is fine).
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal \
		--component rustfmt,clippy --no-modify-path \
	&& rustc --version

# Bikeshed for the spec (spec/Makefile runs `uv tool run bikeshed`). Pinned to a
# Python that lxml ships wheels for, so it needs no libxml2 headers.
RUN uv tool install --python 3.13 bikeshed && bikeshed --help > /dev/null

# Claude Code (native installer, lands in ~/.local/bin).
# CLAUDE_CONFIG_DIR points at the persisted mount (see devcontainer.json), so
# drop the config the installer leaves in $HOME to avoid confusion.
RUN curl -fsSL https://claude.ai/install.sh | bash && claude --version \
	&& rm -f /home/${USERNAME}/.claude.json

# Mount points for persisted state. Creating them here means named volumes
# inherit vscode ownership, and bind mounts land on existing directories.
RUN mkdir -p \
	/home/${USERNAME}/.claude \
	/home/${USERNAME}/.config/gh \
	/home/${USERNAME}/.config/jj \
	/home/${USERNAME}/.local/share/caddy \
	/home/${USERNAME}/.cargo/registry \
	/home/${USERNAME}/.cargo/git \
	/home/${USERNAME}/.cache/deno \
	/home/${USERNAME}/.cache/ms-playwright

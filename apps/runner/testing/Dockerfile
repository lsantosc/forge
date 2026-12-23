FROM oven/bun:1.4.0
WORKDIR /opt/check
RUN bun add --ignore-scripts "@openai/codex@0.173.0-linux-$(bun -p 'process.arch')" && \
    ln -s "$(find -L /opt/check/node_modules/@openai/codex -name codex -type f -print -quit)" /usr/local/bin/codex && codex --version
USER bun

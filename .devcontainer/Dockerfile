FROM oven/bun:1.4.0 AS bun
FROM postgres:17 AS postgres
FROM buildpack-deps:trixie-scm
COPY --from=node:24.24.0-bookworm-slim /usr/local/bin/node /usr/local/bin/node

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=postgres /usr/lib/postgresql/17 /usr/lib/postgresql/17
COPY --from=postgres /usr/lib/*-linux-gnu/libpq.so.5* /usr/local/lib/
COPY --from=postgres /usr/lib/*-linux-gnu/libldap.so.2* /usr/local/lib/
COPY --from=postgres /usr/lib/*-linux-gnu/liblber.so.2* /usr/local/lib/

ENV PATH="/usr/lib/postgresql/17/bin:${PATH}"
ENV LD_LIBRARY_PATH="/usr/local/lib"

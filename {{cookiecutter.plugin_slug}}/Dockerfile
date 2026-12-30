# Backend workload image: one compiled Bun executable on a distroless glibc base.
# `bun build --compile` embeds the Bun runtime, so the image needs only libc and libstdc++ (distroless/cc,
# no shell or package manager). A scratch image is not possible: the Bun runtime links glibc dynamically.
# Builds natively for the runner's architecture; CI builds linux/amd64 and linux/arm64.
FROM oven/bun@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa AS build
WORKDIR /src/backend
# Install dependencies first so source edits reuse the cached layer. They are build-time only:
# the backend uses Bun's built-in HTTP server, PostgreSQL client and crypto.
COPY backend/package.json backend/bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY backend ./
RUN bun run check && bun build src/main.ts --compile --outfile /fp-plugin-api

# Unit tests: `docker build --target test .` reuses the cached layers above.
FROM build AS test
RUN bun test

FROM gcr.io/distroless/cc-debian13@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd AS runtime
COPY --from=build /fp-plugin-api /usr/local/bin/fp-plugin-api
COPY backend/migrations /usr/share/fp-plugin/migrations
COPY LICENSE THIRD_PARTY_LICENSES.md THIRD-PARTY-NOTICES.txt /usr/share/licenses/plugin/
{%- if cookiecutter.example != "none" %}
COPY backend/src/sdk/LICENSE backend/src/sdk/NOTICE /usr/share/licenses/fuzzypeanut-sdk/
{%- endif %}
USER 999:999
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/fp-plugin-api"]

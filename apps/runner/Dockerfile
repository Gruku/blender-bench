# User intent: run the bench-runner hub on the VPS as a container behind the host Caddy.
FROM rust:1.93-slim AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --bin bench-runner

# Same Debian release as rust:1.93-slim, so the binary's glibc matches.
FROM debian:trixie-slim
COPY --from=build /src/target/release/bench-runner /usr/local/bin/bench-runner
WORKDIR /data
# /data holds hub.toml and updates/ (mounted).
CMD ["bench-runner", "hub", "--config", "/data/hub.toml"]

FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends tigervnc-standalone-server tigervnc-tools xterm xfonts-base ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && usermod --login workspace --home /workspace --move-home --shell /bin/bash node \
 && groupmod --new-name workspace node \
 && mkdir -p /run/hitchlet /workspace \
 && chown workspace:workspace /workspace

COPY --chmod=0755 entrypoint.sh /usr/local/bin/hitchlet-entrypoint
EXPOSE 5900
ENTRYPOINT ["/usr/local/bin/hitchlet-entrypoint"]

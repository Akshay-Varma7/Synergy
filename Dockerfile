# Isolated worker slot runtime for Synergy (Phase 1 v0.2+).
# Uses Debian Bookworm (glibc) because the `agy` Linux binary is dynamically linked against glibc.
#
# Build:
#   docker build -t synergy-agy:local .
#
# Mount your host `agy` binary read-only (no 375MB binary committed to image):
#   synergy slot add slot-b \
#     --image synergy-agy:local \
#     --home ~/.synergy-slots/slot-b \
#     --runtime docker \
#     --concurrency 1
#
# Note: Pass `-v $(which agy):/usr/local/bin/agy:ro` (and for git worktrees, the repo's `.git`
# path) in container extraArgs when launching real chunks against a host worktree.
FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
    && rm -rf /var/lib/apt/lists/*

# Reuse UID/GID 1000 (`node`) as `synergy` so host bind-mounted worktrees & slot homes stay writable.
RUN usermod -l synergy -d /home/synergy -m node \
    && groupmod -n synergy node \
    && mkdir -p /workspace /home/synergy/.local/bin \
    && chown -R synergy:synergy /workspace /home/synergy

ENV HOME=/home/synergy
ENV PATH="/home/synergy/.local/bin:${PATH}"

WORKDIR /workspace
USER synergy

CMD ["bash"]

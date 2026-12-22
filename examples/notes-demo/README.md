# Notes Demo (Phase 1 Benchmark Target)

A minimal 3-module target layout for benchmarking:
1. Monolithic single-session `agy` baseline
2. Synergy Phase 1 chunked `SERIAL`
3. Synergy Phase 1 contracted `PARALLEL` (with simulated mid-chunk exhaustion failover)

Suggested module ownership split:
- `src/shared/**` — shared `Note` type & validation rules (frozen contract)
- `src/server/**` — HTTP API (`GET /notes`, `POST /notes`, `DELETE /notes/:id`)
- `src/client/**` — CLI or client module consuming `notes-api@1.0.0`

Quick start with Synergy's built-in deterministic walking skeleton:
```bash
npm run demo
```

Right now in v0.1, you have two ways to use it: try the built-in simulation, or run it inside any real Git repo using your
  local agy install.

  1. First, see it work (no tokens burned)

  From /home/akshay/Desktop/synergy:

    npm run demo

  That creates a temporary Git repo, simulates two slots (slot-a exhausting mid-chunk, slot-b resuming from the git
  checkpoint), triggers a MISSING_DEPENDENCY_TASK, and queues all 3 chunks for manual merge.

  2. Optional: make synergy a global command

  Run once inside /home/akshay/Desktop/synergy:

    npm run build && npm link

  (Or skip npm link and run node /home/akshay/Desktop/synergy/dist/src/cli.js <cmd> instead.)

  3. Use it inside any Git project

  Go to a project folder (it must be a Git repo with at least one commit):

    # 1. Create .synergy/ state folder in this repo
    synergy init
    
    # 2. Generate a plan + hybrid contracts (contract.json + CONTRACT.md) without running workers
    synergy plan "Build a REST API for notes with tests"

    # 3. Or plan AND run (pauses for [y/N] approval before spending tokens)
    synergy run "Build a REST API for notes with tests"

  Useful flags for synergy run:

  • --dry-run — saves the plan and contracts, skips launching worker sessions
  • --auto — skips the [y/N] plan approval prompt
  • --auto-merge — auto-merges passing chunks into synergy/main instead of queueing them

  4. Inspect, handle flags, and merge

    synergy status              # slots, quotas, tasks, pending merges, flags
    synergy flags               # full JSON details of claims / amendments / missing deps
    synergy approve <flag-id>   # approve a pending contract amendment & bump version
    synergy merge               # merge all passing chunks into synergy/main
    synergy merge <task-id>     # merge just one chunk

  5. Benchmark & v0.2 Docker/Podman slots

    synergy bench               # 3-mode mock benchmark (monolithic vs SERIAL vs PARALLEL)
    synergy bench --real        # run the 3-mode benchmark against live local agy

    # Build the isolated glibc worker image and register a Docker/Podman slot (never touches host keyring)
    docker build -t synergy-agy:local .
    synergy slot add slot-b --image synergy-agy:local --home ~/.synergy-slots/slot-b --agy-bin "$(which agy)" --runtime auto --concurrency 1
    synergy slot list

  6. Phase 2–3 Kingdom Relay, Visual Dashboard & Git Sync

    synergy relay --port 4177 --goal "Hackathon MVP"      # start Express + WS relay + dashboard at http://127.0.0.1:4177/
    synergy join http://localhost:4177 --name alice --skills backend
    synergy next                                          # pull next assigned task + contracts (falls back to Git-only if offline)
    synergy submit <task-id>                              # ownership gate + push branch + notify relay
    synergy issue "Add /health endpoint" --files src/health/** --tags backend [--semantic]
    synergy resolve <issue-id> --approve --auto           # auto-assigns idle teammate with quota headroom
    synergy sync                                          # fetch & fast-forward synergy/main from remote
    synergy watch                                         # WS-driven auto-sync with polling fallback



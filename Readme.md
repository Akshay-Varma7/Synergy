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


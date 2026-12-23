/**
 * Self-contained, zero-dependency single-page Kingdom dashboard served by relay-server.ts.
 * Strict DOM construction (textContent only, no innerHTML with untrusted data) prevents XSS.
 */
export function renderKingdomDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Synergy — Kingdom Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f14;
      --panel: #121821;
      --panel-2: #171f2b;
      --border: #263244;
      --text: #e6edf3;
      --muted: #8b9bb0;
      --accent: #58a6ff;
      --green: #3fb950;
      --yellow: #d29922;
      --orange: #f0883e;
      --red: #f85149;
      --purple: #a371f7;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.45;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      background: rgba(11, 15, 20, 0.92);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand h1 { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
    .goal { color: var(--muted); font-size: 13px; }
    .header-actions { display: flex; align-items: center; gap: 8px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--mono);
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--muted);
      white-space: nowrap;
    }
    .pill.live { color: var(--green); border-color: rgba(63,185,80,.4); background: rgba(63,185,80,.1); }
    .pill.offline { color: var(--red); border-color: rgba(248,81,73,.4); background: rgba(248,81,73,.1); }
    .pill.high { color: var(--green); border-color: rgba(63,185,80,.4); }
    .pill.med { color: var(--yellow); border-color: rgba(210,153,34,.4); }
    .pill.low { color: var(--orange); border-color: rgba(240,136,62,.4); }
    .pill.exhausted, .pill.contract_breaking, .pill.failed { color: var(--red); border-color: rgba(248,81,73,.5); background: rgba(248,81,73,.08); }
    .pill.low_overlap, .pill.goal_conflict, .pill.paused_flag { color: var(--yellow); border-color: rgba(210,153,34,.45); }
    .pill.none, .pill.approved, .pill.merged, .pill.ready_to_merge { color: var(--green); border-color: rgba(63,185,80,.45); }
    .pill.in_progress, .pill.queued { color: var(--accent); border-color: rgba(88,166,255,.45); }
    .pill.version { color: var(--purple); border-color: rgba(163,113,247,.45); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    button {
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--text);
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
    button.primary:hover { background: #388bfd; }
    button.approve { background: rgba(63,185,80,.15); border-color: rgba(63,185,80,.5); color: var(--green); }
    button.defer { background: rgba(210,153,34,.12); border-color: rgba(210,153,34,.5); color: var(--yellow); }
    button.reject { background: rgba(248,81,73,.12); border-color: rgba(248,81,73,.5); color: var(--red); }
    main { max-width: 1440px; margin: 0 auto; padding: 16px 20px 40px; display: flex; flex-direction: column; gap: 16px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
    .stat {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .stat .label { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    .stat .value { font-size: 22px; font-weight: 700; font-family: var(--mono); margin-top: 2px; }
    .alerts { display: flex; flex-direction: column; gap: 6px; }
    .alert {
      padding: 8px 12px;
      border-radius: 6px;
      border: 1px solid rgba(210,153,34,.45);
      background: rgba(210,153,34,.08);
      color: #f2cc60;
      font-size: 13px;
    }
    .grid { display: grid; grid-template-columns: 1.15fr 1fr; gap: 16px; align-items: start; }
    @media (max-width: 980px) { .grid { grid-template-columns: 1fr; } }
    .col { display: flex; flex-direction: column; gap: 16px; }
    section {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    section > h2 {
      margin: 0;
      padding: 10px 14px;
      font-size: 13px;
      font-weight: 650;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: var(--panel-2);
    }
    .body { padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; max-height: 460px; overflow-y: auto; }
    .card {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: rgba(255,255,255,0.015);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .mono { font-family: var(--mono); font-size: 12px; }
    .muted { color: var(--muted); font-size: 12px; }
    .empty { color: var(--muted); font-size: 13px; padding: 8px 0; }
    .chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .chip {
      font-family: var(--mono);
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 4px; }
    select, input, textarea {
      font: inherit;
      font-size: 12px;
      padding: 5px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    .event-line {
      font-family: var(--mono);
      font-size: 11.5px;
      padding: 5px 8px;
      border-left: 3px solid var(--accent);
      background: rgba(255,255,255,0.02);
      border-radius: 0 4px 4px 0;
    }
    .event-line.issue_created, .event-line.contract_bumped { border-left-color: var(--yellow); }
    .event-line.issue_resolved, .event-line.sync_push { border-left-color: var(--green); }
    dialog {
      width: min(520px, 92vw);
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0;
    }
    dialog::backdrop { background: rgba(0,0,0,0.65); }
    .dialog-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      font-weight: 650;
    }
    form.issue-form { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    label.field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
    .check-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text); }
    .error-banner {
      padding: 6px 10px;
      border-radius: 6px;
      border: 1px solid rgba(248,81,73,.5);
      background: rgba(248,81,73,.1);
      color: var(--red);
      font-size: 12px;
      display: none;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>Synergy Kingdom</h1>
      <span id="goal-label" class="goal">Loading...</span>
    </div>
    <div class="header-actions">
      <span id="ws-status" class="pill offline"><span class="dot"></span>CONNECTING</span>
      <button id="btn-new-issue" class="primary" type="button">+ New Issue</button>
      <button id="btn-refresh" type="button">Refresh</button>
    </div>
  </header>

  <main>
    <div id="error-bar" class="error-banner" role="alert"></div>
    <div class="stats" id="stats"></div>
    <div class="alerts" id="alerts"></div>

    <div class="grid">
      <div class="col">
        <section>
          <h2><span>Teammates</span><span id="teammate-count" class="muted mono">0</span></h2>
          <div id="teammates" class="body"></div>
        </section>
        <section>
          <h2><span>Tasks</span><span id="task-count" class="muted mono">0</span></h2>
          <div id="tasks" class="body"></div>
        </section>
        <section>
          <h2><span>Contracts</span><span id="contract-count" class="muted mono">0</span></h2>
          <div id="contracts" class="body"></div>
        </section>
      </div>

      <div class="col">
        <section>
          <h2><span>Issues &amp; Conflicts</span><span id="issue-count" class="muted mono">0</span></h2>
          <div id="issues" class="body"></div>
        </section>
        <section>
          <h2><span>Live WS Events</span><button id="btn-clear-events" type="button">Clear</button></h2>
          <div id="events" class="body"></div>
        </section>
      </div>
    </div>
  </main>

  <dialog id="issue-dialog" closedby="any" aria-labelledby="issue-dialog-title">
    <div class="dialog-head">
      <span id="issue-dialog-title">Propose Issue / Change</span>
      <button id="btn-close-dialog" type="button" aria-label="Close">Close</button>
    </div>
    <form id="issue-form" class="issue-form">
      <label class="field">Title *
        <input name="title" required placeholder="e.g. Add /health endpoint" />
      </label>
      <label class="field">Description
        <textarea name="description" rows="2" placeholder="Why this matters and expected behavior"></textarea>
      </label>
      <div class="row">
        <label class="field" style="flex:1">Author
          <input name="author" value="dashboard-admin" />
        </label>
        <label class="field" style="flex:1">Target paths (comma-separated)
          <input name="targetPaths" placeholder="src/health/**, src/api.ts" />
        </label>
      </div>
      <div class="row">
        <label class="field" style="flex:1">Contract (optional)
          <select name="contractId" id="contract-select">
            <option value="">None</option>
          </select>
        </label>
        <label class="field" style="flex:1">Tags (comma-separated)
          <input name="tags" placeholder="backend, api" />
        </label>
      </div>
      <label class="field">Proposed contract change (optional)
        <input name="proposedContractChange" placeholder="e.g. Add GET /health returning { ok: true }" />
      </label>
      <label class="check-row">
        <input type="checkbox" name="breaking" />
        Breaking change against locked contract
      </label>
      <label class="check-row">
        <input type="checkbox" name="semantic" />
        Run Layer 2 semantic conflict check (small agy call)
      </label>
      <div class="row" style="justify-content:flex-end; margin-top:4px;">
        <button id="btn-cancel-dialog" type="button">Cancel</button>
        <button class="primary" type="submit">Submit &amp; Check Conflicts</button>
      </div>
    </form>
  </dialog>

  <script>
    (() => {
      const $ = (id) => document.getElementById(id);
      const events = [];
      let currentState = null;

      function el(tag, props, ...children) {
        const node = document.createElement(tag);
        if (props) {
          for (const [k, v] of Object.entries(props)) {
            if (v === undefined || v === null) continue;
            if (k === "class") node.className = v;
            else if (k === "text") node.textContent = String(v);
            else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
            else node.setAttribute(k, String(v));
          }
        }
        for (const c of children) {
          if (c === undefined || c === null || c === false) continue;
          node.append(typeof c === "string" ? document.createTextNode(c) : c);
        }
        return node;
      }

      function showError(msg) {
        const bar = $("error-bar");
        if (!msg) {
          bar.style.display = "none";
          bar.textContent = "";
          return;
        }
        bar.textContent = msg;
        bar.style.display = "block";
      }

      function relTime(iso) {
        const ms = Date.parse(iso || "");
        if (!Number.isFinite(ms)) return "n/a";
        const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
        if (diffSec < 60) return diffSec + "s ago";
        const diffMin = Math.round(diffSec / 60);
        if (diffMin < 60) return diffMin + "m ago";
        return Math.round(diffMin / 60) + "h ago";
      }

      function badge(label, tone) {
        return el("span", { class: "pill " + (tone || "").toLowerCase(), text: label });
      }

      function renderStats(state, alerts) {
        const teammates = Object.values(state.teammates || {});
        const tasks = Object.values(state.tasks || {});
        const contracts = Object.values(state.contracts || {});
        const openIssues = (state.issues || []).filter((i) => i.status === "PENDING_ADMIN").length;
        const container = $("stats");
        container.replaceChildren(
          el("div", { class: "stat" }, el("div", { class: "label", text: "Teammates" }), el("div", { class: "value", text: teammates.length })),
          el("div", { class: "stat" }, el("div", { class: "label", text: "Tasks" }), el("div", { class: "value", text: tasks.length })),
          el("div", { class: "stat" }, el("div", { class: "label", text: "Contracts" }), el("div", { class: "value", text: contracts.length })),
          el("div", { class: "stat" }, el("div", { class: "label", text: "Pending Issues" }), el("div", { class: "value", text: openIssues })),
          el("div", { class: "stat" }, el("div", { class: "label", text: "Alerts" }), el("div", { class: "value", text: alerts.length })),
        );
      }

      function renderAlerts(alerts) {
        const box = $("alerts");
        box.replaceChildren(...alerts.map((a) =>
          el("div", { class: "alert" }, el("strong", { text: "[" + a.kind + "] " }), a.message)
        ));
      }

      function renderTeammates(state) {
        const list = Object.values(state.teammates || {});
        $("teammate-count").textContent = String(list.length);
        const box = $("teammates");
        if (list.length === 0) {
          box.replaceChildren(el("div", { class: "empty", text: "No teammates joined yet. Run: synergy join <relay-url>" }));
          return;
        }
        box.replaceChildren(...list.map((tm) =>
          el("div", { class: "card" },
            el("div", { class: "row" },
              el("div", null, el("strong", { text: tm.displayName }), " ", el("span", { class: "muted mono", text: "(" + tm.teammateId + ")" })),
              badge("QUOTA: " + tm.quotaTier, tm.quotaTier),
            ),
            el("div", { class: "row muted" },
              el("span", { text: "Active tasks: " + (tm.activeTaskIds.length ? tm.activeTaskIds.join(", ") : "idle") }),
              el("span", { class: "mono", text: "hb " + relTime(tm.lastHeartbeatAt) }),
            ),
            tm.skills.length ? el("div", { class: "chips" }, ...tm.skills.map((s) => el("span", { class: "chip", text: s }))) : null,
          )
        ));
      }

      function renderTasks(state) {
        const list = Object.values(state.tasks || {});
        $("task-count").textContent = String(list.length);
        const box = $("tasks");
        if (list.length === 0) {
          box.replaceChildren(el("div", { class: "empty", text: "No tasks queued in this Kingdom yet." }));
          return;
        }
        box.replaceChildren(...list.map((t) =>
          el("div", { class: "card" },
            el("div", { class: "row" },
              el("div", null, el("span", { class: "mono", text: t.taskId }), " — ", el("strong", { text: t.title })),
              badge(t.state, t.state),
            ),
            el("div", { class: "row muted" },
              el("span", { text: "Assignee: " + (t.assignee || "unassigned") }),
              el("span", { class: "mono", text: t.modelTier + "/" + t.effortLevel }),
            ),
            el("div", { class: "chips" },
              ...(t.ownershipGlobs || []).map((g) => el("span", { class: "chip", text: "owns:" + g })),
              ...(t.contractRefs || []).map((r) => el("span", { class: "chip", text: "contract:" + r })),
            ),
          )
        ));
      }

      function renderContracts(state) {
        const list = Object.values(state.contracts || {});
        $("contract-count").textContent = String(list.length);
        const box = $("contracts");
        const select = $("contract-select");
        const prev = select.value;
        select.replaceChildren(el("option", { value: "", text: "None" }), ...list.map((c) => el("option", { value: c.contractId, text: c.contractId + " (v" + c.version + ")" })));
        if (prev) select.value = prev;

        if (list.length === 0) {
          box.replaceChildren(el("div", { class: "empty", text: "No contracts registered yet." }));
          return;
        }
        box.replaceChildren(...list.map((c) =>
          el("div", { class: "card" },
            el("div", { class: "row" },
              el("div", null, el("strong", { class: "mono", text: c.contractId }), " — ", c.title),
              badge("v" + c.version, "version"),
            ),
            el("div", { class: "muted", text: "Owner: " + c.ownerTaskId + " · Consumers: " + (c.consumers.join(", ") || "none") }),
            el("div", { class: "chips" }, ...c.ownershipGlobs.map((g) => el("span", { class: "chip", text: g }))),
            c.interfaceSummary.length ? el("div", { class: "muted mono", text: c.interfaceSummary.slice(0, 3).join(" | ") }) : null,
          )
        ));
      }

      async function resolveIssue(issueId, payload) {
        showError("");
        try {
          const res = await fetch("/issues/" + encodeURIComponent(issueId) + "/resolve", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || data.message || "Failed to resolve issue");
          await fetchState();
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
        }
      }

      function renderIssues(state) {
        const list = [...(state.issues || [])].reverse();
        $("issue-count").textContent = String(list.length);
        const box = $("issues");
        if (list.length === 0) {
          box.replaceChildren(el("div", { class: "empty", text: "No issues proposed yet. Click '+ New Issue' to test the 0-token Conflict Detector." }));
          return;
        }
        const teammates = Object.values(state.teammates || {});
        box.replaceChildren(...list.map((issue) => {
          const cr = issue.conflictReport || { severity: "NONE", summary: "", overlappingPaths: [], affectedTasks: [], suggestedResolutions: [] };
          const assigneeSelect = el("select", { "aria-label": "Assignee" },
            el("option", { value: "", text: "Manual assignee..." }),
            ...teammates.map((tm) => el("option", { value: tm.teammateId, text: tm.displayName + " (" + tm.quotaTier + ")" }))
          );
          const actions = issue.status === "PENDING_ADMIN"
            ? el("div", { class: "actions" },
                el("button", { class: "approve", type: "button", text: "Approve + Auto-Assign", onclick: () => resolveIssue(issue.issueId, { decision: "APPROVE", autoAssign: true }) }),
                assigneeSelect,
                el("button", { class: "approve", type: "button", text: "Approve", onclick: () => resolveIssue(issue.issueId, { decision: "APPROVE", assignTo: assigneeSelect.value || undefined }) }),
                el("button", { class: "defer", type: "button", text: "Defer", onclick: () => resolveIssue(issue.issueId, { decision: "DEFER" }) }),
                el("button", { class: "reject", type: "button", text: "Reject", onclick: () => resolveIssue(issue.issueId, { decision: "REJECT" }) }),
              )
            : el("div", { class: "muted", text: "Decision: " + issue.status + (issue.assignedTo ? " -> " + issue.assignedTo : "") + (issue.spawnedTaskId ? " (" + issue.spawnedTaskId + ")" : "") });

          return el("div", { class: "card" },
            el("div", { class: "row" },
              el("div", null, el("span", { class: "mono muted", text: issue.issueId }), " ", el("strong", { text: issue.title })),
              el("div", { class: "chips" }, badge(cr.severity, cr.severity), badge(issue.status, issue.status)),
            ),
            el("div", { class: "muted", text: "By " + issue.author + " · " + cr.summary }),
            issue.targetPaths && issue.targetPaths.length
              ? el("div", { class: "chips" }, ...issue.targetPaths.map((p) => el("span", { class: "chip", text: p })))
              : null,
            cr.affectedTasks && cr.affectedTasks.length
              ? el("div", { class: "muted mono", text: "Affected tasks: " + cr.affectedTasks.join(", ") })
              : null,
            cr.suggestedResolutions && cr.suggestedResolutions.length && issue.status === "PENDING_ADMIN"
              ? el("div", { class: "muted", text: "Suggestion: " + cr.suggestedResolutions[0] })
              : null,
            actions,
          );
        }));
      }

      function pushEvent(evt) {
        events.unshift(evt);
        if (events.length > 60) events.length = 60;
        const box = $("events");
        if (events.length === 0) {
          box.replaceChildren(el("div", { class: "empty", text: "Waiting for WebSocket events..." }));
          return;
        }
        box.replaceChildren(...events.map((e) => {
          const ts = e.timestamp ? e.timestamp.slice(11, 19) : "";
          let detail = "";
          if (e.type === "hello") detail = e.kingdomGoal;
          else if (e.type === "heartbeat") detail = e.teammate.teammateId + " quota=" + e.teammate.quotaTier;
          else if (e.type === "task_assigned") detail = e.taskId + " -> " + e.assignee;
          else if (e.type === "task_updated") detail = e.taskId + " [" + e.state + "]";
          else if (e.type === "contract_bumped") detail = e.contractId + "@" + e.version;
          else if (e.type === "issue_created") detail = e.issue.issueId + " (" + e.issue.conflictReport.severity + ") " + e.issue.title;
          else if (e.type === "issue_resolved") detail = e.issue.issueId + " -> " + e.issue.status;
          else if (e.type === "sync_push") detail = e.author + " pushed " + e.branch;
          return el("div", { class: "event-line " + e.type }, ts + "  [" + e.type + "]  " + detail);
        }));
      }

      async function fetchState() {
        try {
          const res = await fetch("/state", { cache: "no-store" });
          if (!res.ok) throw new Error("HTTP " + res.status);
          const data = await res.json();
          currentState = data.state;
          $("goal-label").textContent = currentState.goal + " · " + currentState.integrationBranch;
          renderStats(currentState, data.alerts || []);
          renderAlerts(data.alerts || []);
          renderTeammates(currentState);
          renderTasks(currentState);
          renderContracts(currentState);
          renderIssues(currentState);
          showError("");
        } catch (err) {
          showError("Failed to load relay state: " + (err instanceof Error ? err.message : String(err)));
        }
      }

      function connectWs() {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(proto + "//" + location.host + "/ws");
        const pill = $("ws-status");
        ws.addEventListener("open", () => {
          pill.className = "pill live";
          pill.replaceChildren(el("span", { class: "dot" }), "LIVE");
        });
        ws.addEventListener("message", (msg) => {
          try {
            const evt = JSON.parse(msg.data);
            pushEvent(evt);
            fetchState();
          } catch {}
        });
        ws.addEventListener("close", () => {
          pill.className = "pill offline";
          pill.replaceChildren(el("span", { class: "dot" }), "OFFLINE");
          setTimeout(connectWs, 2000);
        });
      }

      const dialog = $("issue-dialog");
      $("btn-new-issue").addEventListener("click", () => dialog.showModal());
      $("btn-close-dialog").addEventListener("click", () => dialog.close());
      $("btn-cancel-dialog").addEventListener("click", () => dialog.close());
      $("btn-refresh").addEventListener("click", () => fetchState());
      $("btn-clear-events").addEventListener("click", () => { events.length = 0; $("events").replaceChildren(el("div", { class: "empty", text: "Cleared." })); });

      $("issue-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const splitCsv = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
        const change = String(fd.get("proposedContractChange") || "").trim();
        const body = {
          author: String(fd.get("author") || "dashboard-admin").trim(),
          title: String(fd.get("title") || "").trim(),
          description: String(fd.get("description") || "").trim(),
          targetPaths: splitCsv(fd.get("targetPaths")),
          contractId: String(fd.get("contractId") || "").trim() || undefined,
          proposedContractChanges: change ? [change] : [],
          breaking: fd.get("breaking") === "on",
          semantic: fd.get("semantic") === "on",
          tags: splitCsv(fd.get("tags")),
        };
        try {
          const res = await fetch("/issues", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Failed to create issue");
          e.target.reset();
          dialog.close();
          await fetchState();
        } catch (err) {
          showError(err instanceof Error ? err.message : String(err));
        }
      });

      fetchState();
      connectWs();
    })();
  </script>
</body>
</html>
`;
}

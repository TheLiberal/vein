import { importSecret, openPayload, sealPayload } from "./payload.js";
let secret, clear;
export function forget() {
  secret = undefined;
  clear?.();
  clear = undefined;
}
window.addEventListener("pagehide", forget);
function el(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}
const row = (...children) => {
  const n = el("div", ...children);
  n.className = "row";
  return n;
};
const pretty = (v) => JSON.stringify(v, null, 2);
const json = (v) => el("pre", pretty(v));
const at = (ms) => (ms ? new Date(ms).toLocaleString() : "—");
const duration = (r) =>
  r.startedAtMs ? Math.max(0, (r.endedAtMs || Date.now()) - r.startedAtMs) : 0;
const context = (e) => ["event.data", e.name, e.id];
function input(label, value = "", type = "text") {
  const n = el(type === "textarea" ? "textarea" : "input");
  if (type !== "textarea") n.type = type;
  n.placeholder = label;
  n.setAttribute("aria-label", label);
  n.value = value;
  n.autocomplete = "off";
  return n;
}
export function inspectTenant(root, page, tenant, api) {
  const status = el("p"),
    area = el("div"),
    filters = el("form"),
    tools = row();
  status.setAttribute("role", "status");
  root.append(tools, filters, status, area);
  const call = async (path, b) => {
    const result = await api("tenant/" + tenant + "/v1/" + path, b);
    if (result.wakePending)
      status.textContent =
        "Saved. The cell may take up to a minute to dispatch.";
    return result;
  };
  let revision = 0;
  function scrub() {
    revision++;
    area.replaceChildren();
    root.querySelectorAll("dialog").forEach((d) => d.remove());
    unlock.textContent = "Decrypt payloads";
  }
  clear = scrub;
  function button(label, fn, primary = false) {
    const btn = el("button", label);
    btn.type = "button";
    if (!primary) btn.className = "quiet";
    btn.onclick = async () => {
      btn.disabled = true;
      status.textContent = "";
      try {
        await fn();
      } catch (e) {
        status.textContent = e.message;
      } finally {
        btn.disabled = false;
      }
    };
    return btn;
  }
  function modal(title, nodes, label, submit) {
    if (!root.isConnected) return;
    const error = el("p"),
      d = el("dialog", el("h2", title), ...nodes, error);
    error.setAttribute("role", "alert");
    const close = button("Close", () => d.close());
    const action = button(
      label,
      async () => {
        close.disabled = true;
        d.oncancel = (e) => e.preventDefault();
        try {
          await submit();
          d.close();
        } catch (e) {
          error.textContent = e.message;
        } finally {
          close.disabled = false;
          d.oncancel = null;
        }
      },
      true,
    );
    d.append(el("footer", close, action));
    root.append(d);
    d.onclose = () => d.remove();
    d.showModal();
  }
  const unlock = button(secret ? "Forget key" : "Decrypt payloads", () => {
    if (secret) {
      forget();
      unlock.textContent = "Decrypt payloads";
      return refresh();
    }
    const field = input("AES-256 key", "", "password");
    modal(
      "Decrypt in this browser",
      [
        el(
          "p",
          "Paste a hex or base64 SDK key. It stays in memory for this tenant until cleared or reloaded.",
        ),
        field,
      ],
      "Unlock",
      async () => {
        const key = await importSecret(field.value);
        field.value = "";
        if (!root.isConnected) return;
        clear = scrub;
        secret = key;
        unlock.textContent = "Forget key";
        await refresh();
      },
    );
  });
  tools.append(
    button("Refresh", () => refresh()),
    unlock,
  );
  const search = input("Search payloads or functions"),
    fn = input("Function ID"),
    env = input("Environment"),
    min = input("Minimum ms", "", "number"),
    error = input("Error contains");
  const state = el("select");
  state.setAttribute("aria-label", "Run status");
  for (const s of [
    "",
    "QUEUED",
    "RUNNING",
    "WAITING",
    "SLEEPING",
    "DEBOUNCING",
    "BATCHING",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ])
    state.append(
      Object.assign(el("option", s || "All statuses"), { value: s }),
    );
  if (page === "runs") filters.append(state, fn, env, search, min, error);
  if (page === "events") filters.append(inputName(), env);
  function inputName() {
    search.placeholder = "Event name";
    search.setAttribute("aria-label", "Event name");
    return search;
  }
  if (page === "dlq") {
    root.insertBefore(
      el(
        "p",
        "Preview up to 10,000 runs using an exact function ID and environment. Linked invocations and singleton replays require native engine handling.",
      ),
      filters,
    );
    env.value = "prod";
    filters.append(fn, env);
    tools.append(
      button("Replay failed", () => bulk("replay-failed")),
      button("Cancel active", () => bulk("cancel-fn")),
    );
  }
  if (filters.children.length) {
    filters.append(el("button", "Apply"));
  }
  async function bulk(action) {
    const scope = { env: env.value.trim(), functionId: fn.value.trim() };
    if (!scope.env || !scope.functionId)
      throw Error("Enter an exact function ID and environment first.");
    const path = "bulk/" + action;
    const { affectedRuns, confirmation, snapshot } = await call(path, {
      ...scope,
      dryRun: true,
    });
    if (!affectedRuns) {
      status.textContent = "No eligible runs.";
      return;
    }
    modal(
      action === "cancel-fn" ? "Cancel active runs" : "Replay failed runs",
      [
        el(
          "p",
          scope.env +
            " / " +
            scope.functionId +
            " · " +
            affectedRuns +
            " eligible runs. The count is checked again on submit.",
        ),
      ],
      "Confirm " + affectedRuns,
      async () => {
        const result = await call(path, {
          ...scope,
          affectedRuns,
          confirmation,
          snapshot,
          dryRun: false,
        });
        await refresh();
        if (!result.wakePending)
          status.textContent = result.count + " runs " + result.status;
      },
    );
  }
  function send(wait, environment) {
    const name = input("Event name", wait?.name || ""),
      target = input("Environment", environment || env.value || "prod"),
      data = input("JSON data", wait ? '{"approved": true}' : "{}", "textarea");
    if (wait) name.readOnly = target.readOnly = true;
    const id = crypto.randomUUID();
    modal(
      wait ? "Approve / resume" : "Send test event",
      [
        name,
        target,
        ...(wait
          ? [
              el(
                "p",
                "All matching waiters will receive this event. Filter · " +
                  (wait.filter || "none"),
              ),
            ]
          : []),
        el("label", "JSON data", data),
        el(
          "p",
          secret
            ? "Data will be encrypted locally. Filters cannot inspect encrypted fields."
            : "This sends unencrypted data directly to the live cell.",
        ),
      ],
      "Send event",
      async () => {
        const event = {
          id,
          name: name.value.trim(),
          env: target.value.trim(),
          data: JSON.parse(data.value),
        };
        if (secret)
          event.data = await sealPayload(secret, event.data, context(event));
        await call("events/send", event);
        await refresh();
        status.textContent = "Event sent. Only matching filters resume.";
      },
    );
  }
  let live = false;
  if (page === "events") {
    const toggle = button("Start live updates", () => {
      live = !live;
      toggle.textContent = live ? "Stop live updates" : "Start live updates";
      if (live) stream();
    });
    let polling = false;
    async function stream() {
      if (polling) return;
      polling = true;
      while (live && root.isConnected) {
        if (
          !document.hidden &&
          !current &&
          !root.querySelector("dialog") &&
          !root.querySelector(".more:disabled")
        )
          await safeRefresh();
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      polling = false;
    }
    tools.append(
      toggle,
      button("Send test event", () => send(), true),
      button("Awaiting approval", () => {
        if (live) toggle.click();
        return loadWaits();
      }),
    );
  }
  async function loadWaits() {
    current = null;
    const v = ++revision;
    const { data } = await call("runs", { status: "WAITING", env: env.value });
    if (v !== revision) return;
    area.replaceChildren(el("h2", "Waiting runs"));
    for (const r of data)
      area.append(
        row(
          button(r.functionId, () => detail(r.id)),
          el("code", r.id),
          button("Check wait", () => diagnose(r.id, area)),
        ),
      );
    if (!data.length) area.append(el("p", "No waiting runs."));
  }
  async function read(value, aad) {
    if (value?.__vein_enc_v1 !== true) return value;
    if (!secret) throw Error("Encrypted · unlock with the SDK key");
    try {
      return await openPayload(secret, value, aad);
    } catch {
      throw Error("Cannot authenticate payload. Check the key and identity.");
    }
  }
  async function eventCard(e) {
    let content;
    try {
      content = json(await read(e.data, context(e)));
    } catch (err) {
      content = el("p", err.message);
    }
    return el(
      "article",
      row(
        el("h2", e.name),
        button("Replay event", async () => {
          const event = {
            id: crypto.randomUUID(),
            env: e.env,
            name: e.name,
            data: e.data,
          };
          if (e.data?.__vein_enc_v1)
            event.data = await sealPayload(
              secret,
              await read(e.data, context(e)),
              context(event),
            );
          await call("events/send", event);
          await refresh();
        }),
      ),
      el("code", e.env + " · " + at(e.receivedAtMs || e.ts) + " · " + e.id),
      content,
    );
  }
  function functionCard(f) {
    const card = el(
      "article",
      row(
        el("h2", f.name),
        !f.paused && (f.debounce || f.batchEvents)
          ? el("small", "Pause unavailable for grouped runs")
          : button(
              f.paused ? "Resume dispatch" : "Pause dispatch",
              async () => {
                await call("functions/" + (f.paused ? "unpause" : "pause"), {
                  env: f.env,
                  functionId: f.id,
                });
                await refresh();
              },
            ),
      ),
      el("code", f.env + " / " + f.id),
      el("p", f.triggers.map((t) => t.event || t.cron).join(" · ")),
    );
    for (const c of f.crons)
      card.append(el("p", c.expression + " · Next fire " + at(c.nextFireMs)));
    if (f.paused)
      card.append(
        el(
          "p",
          "Dispatch paused. New triggers still queue and timeouts continue.",
        ),
      );
    const {
      concurrency,
      throttle,
      debounce,
      batchEvents,
      rateLimit,
      retries,
      hasOnFailure,
    } = f;
    card.append(
      el(
        "details",
        el("summary", "Scheduling and retries"),
        json({
          concurrency,
          throttle,
          debounce,
          batchEvents,
          rateLimit,
          retries,
          hasOnFailure,
        }),
      ),
    );
    return card;
  }
  const link = (id) => button(id, () => detail(id));
  async function diagnose(id, container) {
    const d = await call("runs/" + id + "/why");
    const panel = el("article", el("h2", "Why is this waiting?"));
    if (d.paused) panel.append(el("p", "Function dispatch paused"));
    if (d.wait)
      panel.append(
        el(
          "p",
          "Waiting for " +
            d.wait.name +
            " · " +
            (d.wait.filter || "any payload") +
            " · expires " +
            at(d.wait.expiresAtMs),
        ),
        button("Approve / resume", () => send(d.wait, d.env), true),
      );
    if (d.child) panel.append("Waiting for child ", link(d.child));
    if (d.throttleResetMs)
      panel.append(el("p", "Throttle resets " + at(d.throttleResetMs)));
    for (const b of d.blocking)
      panel.append(
        el(
          "p",
          b.rule +
            " · " +
            (b.key ?? "all keys") +
            " · limit " +
            b.limit +
            " · active holders",
        ),
        ...b.holders.map(link),
      );
    if (panel.children.length === 1)
      panel.append(
        el(
          "p",
          d.status +
            " · eligible " +
            at(d.due) +
            " · no active blocker observed",
        ),
      );
    container.append(panel);
  }
  let current;
  async function detail(id) {
    current = id;
    const v = ++revision,
      path = "runs/" + id;
    const r = await call(path);
    if (v !== revision) return;
    const box = el(
      "div",
      row(
        button("← Back", () => {
          current = null;
          return refresh();
        }),
        ...(r.endedAtMs && !r.parentRunId
          ? [
              button(
                "Replay run",
                () =>
                  modal(
                    "Replay this run?",
                    [
                      el(
                        "p",
                        "This clears memoized steps. External effects may repeat.",
                      ),
                    ],
                    "Replay",
                    async () => {
                      await call(path + "/replay", { endedAtMs: r.endedAtMs });
                      await detail(id);
                    },
                  ),
                true,
              ),
            ]
          : []),
      ),
      el("h2", r.functionId),
      el(
        "code",
        r.status +
          " · " +
          id +
          " · " +
          duration(r) +
          " ms · attempt " +
          (r.attempt + 1),
      ),
    );
    area.replaceChildren(box);
    if (r.parentRunId)
      box.append(
        row(
          r.isFailureHandler ? "onFailure for" : "Parent",
          link(r.parentRunId),
        ),
      );
    for (const [index, child] of r.childRunIds.entries()) {
      const childLink = link(child);
      box.append(row("↳", childLink));
      if (index >= 12) continue;
      call("runs/" + child)
        .then((c) => {
          childLink.textContent =
            (c.isFailureHandler ? "onFailure · " : "Child · ") +
            c.functionId +
            " · " +
            child;
        })
        .catch(() => {});
    }
    if (
      ["WAITING", "SLEEPING", "QUEUED", "BATCHING", "DEBOUNCING"].includes(
        r.status,
      )
    )
      box.append(button("Why is this waiting?", () => diagnose(id, box)));
    if (r.error) box.append(el("h2", "Error and cause"), json(r.error));
    const trace = r.stepTelemetry;
    const start = trace.reduce(
      (a, t) => Math.min(a, t.startedAtMs),
      r.startedAtMs || Infinity,
    );
    const end = trace.reduce(
      (a, t) => Math.max(a, t.endedAtMs),
      r.endedAtMs || 0,
    );
    box.append(el("h2", "Step waterfall"));
    for (const t of trace) {
      const bar = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      bar.setAttribute("viewBox", "0 0 1000 10");
      bar.setAttribute("preserveAspectRatio", "none");
      const rect = document.createElementNS(bar.namespaceURI, "rect");
      const scale = 1000 / Math.max(1, end - start);
      rect.setAttribute("x", Math.min(997, (t.startedAtMs - start) * scale));
      rect.setAttribute("width", Math.max(3, t.durationMs * scale));
      rect.setAttribute("height", 10);
      bar.append(rect);
      const step = el(
        "details",
        el(
          "summary",
          t.name || t.id,
          " · ",
          t.op,
          " · attempt ",
          t.attempt + 1,
          " · ",
          t.durationMs,
          " ms",
        ),
        json(t),
      );
      box.append(step, bar);
    }
    if (!trace.length) box.append(el("p", "No step timings recorded."));
    for (const [key, s] of Object.entries(r.steps)) {
      const aad = ["step.data", r.functionId, id, key];
      const card = el("article", el("code", key));
      box.append(card);
      try {
        const nested = s.data?.data?.__vein_enc_v1 === true;
        const value = nested
          ? { ...s.data, data: await read(s.data.data, context(s.data)) }
          : await read(s.data, aad);
        const usage = value?.usage ?? value?.response?.usage;
        if (usage || value?.cost != null)
          card.append(
            el(
              "p",
              (usage?.totalTokens ?? usage?.total_tokens ?? "—") +
                " tokens · cost " +
                (usage?.cost ?? value.cost ?? "—"),
            ),
          );
        card.append(json(s.error ?? value));
        if (!nested && r.endedAtMs && !r.parentRunId)
          card.append(
            button("Replay from step", () => {
              const edit = input(
                "Replacement JSON",
                pretty(value ?? null),
                "textarea",
              );
              modal(
                "Replay from this step",
                [
                  el(
                    "p",
                    "Replace this result and discard all later results. The same run ID will be reused. Downstream effects may repeat.",
                  ),
                  edit,
                ],
                "Replace and replay",
                async () => {
                  const data = JSON.parse(edit.value);
                  await call(path + "/step", {
                    stepId: key,
                    endedAtMs: r.endedAtMs,
                    data: s.data?.__vein_enc_v1
                      ? await sealPayload(secret, data, aad)
                      : data,
                  });
                  await detail(id);
                },
              );
            }),
          );
      } catch (e) {
        card.append(el("p", e.message));
      }
    }
    box.append(el("h2", "Output"), json(r.output), el("h2", "Trigger"));
    if (r.event?.name) box.append(await eventCard({ ...r.event, env: r.env }));
  }
  function refresh() {
    return current ? detail(current) : list();
  }
  async function list(cursor) {
    const v = ++revision;
    const result = await call(page, {
      env: env.value.trim(),
      functionId: fn.value.trim(),
      status: state.value,
      ...(page === "events"
        ? { name: search.value.trim() }
        : { query: search.value.trim() }),
      cursor,
    });
    const cards = [];
    for (const r of result.data) {
      if (page === "events") {
        if (r.name === "vein/console.wake" && r.env === "console-" + r.id)
          continue;
        cards.push(await eventCard(r));
      } else if (page === "functions") cards.push(functionCard(r));
      else if (
        duration(r) >= Number(min.value) &&
        (!error.value ||
          pretty(r.error).toLowerCase().includes(error.value.toLowerCase()))
      ) {
        const card = el(
          "article",
          row(
            button(r.functionId, () => detail(r.id)),
            el("code", r.status + " · " + duration(r) + " ms"),
          ),
          el("p", r.env + " · " + at(r.createdAtMs) + " · " + r.id),
        );
        if (r.error) card.append(el("code", pretty(r.error).slice(0, 200)));
        cards.push(card);
      }
    }
    if (v !== revision) return;
    if (!cursor) area.replaceChildren();
    area.querySelector(".more")?.remove();
    area.append(...cards);
    if (!cards.length) area.append(el("p", "No matches on this page."));
    if (result.nextCursor) {
      const more = button("Load older", () => list(result.nextCursor));
      more.className = "quiet more";
      area.append(more);
    }
  }
  const safeRefresh = () =>
    refresh().catch((e) => (status.textContent = e.message));
  filters.onsubmit = (e) => {
    e.preventDefault();
    current = null;
    safeRefresh();
  };
  safeRefresh();
}

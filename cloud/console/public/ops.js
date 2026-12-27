const $ = (id) => document.getElementById(id);
const storage = "vein-ops-token";
const origin =
  location.origin === "http://127.0.0.1:4317"
    ? ""
    : "https://vein-cloud-control.fly.dev";
const time = (n) => (n ? new Date(n).toLocaleString() : "—");
const bytes = (n) =>
  n == null
    ? "—"
    : n < 1048576
      ? Math.round(n / 1024) + " KiB"
      : n < 1073741824
        ? (n / 1048576).toFixed(1) + " MiB"
        : (n / 1073741824).toFixed(1) + " GiB";
const duration = (n) =>
  n == null
    ? "—"
    : n < 60
      ? Math.floor(n) + "s"
      : n < 3600
        ? Math.floor(n / 60) + "m"
        : n < 86400
          ? Math.floor(n / 3600) + "h"
          : Math.floor(n / 86400) + "d";
function node(tag, text, style) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (style) el.className = style;
  return el;
}
function row(id, ...items) {
  const tr = node("tr");
  for (const item of items) {
    const cell = node("td");
    cell.append(item ?? "—");
    tr.append(cell);
  }
  $(id).append(tr);
}
function bar(ratio, title) {
  if (!Number.isFinite(ratio)) return "—";
  const box = node("span"),
    meter = node("meter");
  meter.value = ratio;
  meter.high = 0.85;
  meter.optimum = 0.4;
  box.title = title;
  box.append(meter, Math.round(ratio * 100) + "%");
  return box;
}
function render(o, hosts) {
  for (const id of ["cards", "hosts", "cells", "voters"])
    $(id).replaceChildren();
  const runtime = new Map();
  for (const h of hosts) {
    const status = node(
      "span",
      h.status,
      "badge " + (h.status === "healthy" ? "good" : "error"),
    );
    if (!h.cells) {
      row("hosts", h.host, "—", "—", "—", "—", "—", "—", status);
      continue;
    }
    const name = node("div", h.host);
    name.append(node("small", h.hostname));
    name.title =
      "RSS " +
      bytes(h.rss) +
      " · heap " +
      bytes(h.heap) +
      " · FDs " +
      (h.fds ?? "—");
    row(
      "hosts",
      name,
      h.region,
      bar(h.load[0] / h.cores, h.load.map((n) => n.toFixed(2)).join(" / ")),
      bar(1 - h.free / h.total, bytes(h.free) + " free of " + bytes(h.total)),
      h.diskTotal
        ? bar(
            1 - h.diskFree / h.diskTotal,
            bytes(h.diskFree) + " free of " + bytes(h.diskTotal),
          )
        : "—",
      h.active,
      duration(h.uptime),
      status,
    );
    for (const c of h.cells)
      runtime.set([h.host, c.tenantId, c.epoch].join("/"), c);
  }
  const reachable = o.voters.filter((v) => v.reachable).length;
  for (const v of o.voters)
    $("voters").append(
      node(
        "span",
        "Voter " +
          v.id +
          " · " +
          (v.reachable
            ? v.live +
              "/" +
              v.votes +
              " live votes · " +
              v.epochs +
              " distinct epochs"
            : "unreachable"),
        v.reachable ? "" : "error",
      ),
    );
  let backed = 0,
    expected = 0,
    missing = 0;
  for (const c of o.cells) {
    const r = runtime.get([c.host, c.tenant, c.epoch].join("/"));
    if (!c.archived) {
      expected++;
      if (
        r?.replicating &&
        r.lastSnapshot &&
        r.lagSeconds != null &&
        r.lagSeconds <= 120
      )
        backed++;
      if (!r || !c.expires) missing++;
    }
    const ttl = node("span", "—");
    if (c.expires) ttl.dataset.expires = c.expires;
    row(
      "cells",
      c.tenant,
      c.host,
      c.epoch,
      c.votes,
      ttl,
      c.archived
        ? "archived"
        : r
          ? r.state + " / " + (r.pid ?? "—")
          : "unknown",
      bytes(r?.dbBytes) + " / " + bytes(r?.walBytes),
      r
        ? node(
            "span",
            r.replicating ? "running" : "stopped",
            r.replicating ? "" : "error",
          )
        : "unknown",
      duration(r?.lagSeconds),
      time(r?.lastReplica),
      time(r?.lastSnapshot),
      time(c.backupAt),
      time(r?.heartbeat),
    );
  }
  if (!o.cells.length) row("cells", "No placements");
  const card = (label, value, style) => {
    const a = node("article");
    a.append(node("small", label), node("strong", value, style));
    $("cards").append(a);
  };
  const degraded =
    o.pools.degraded ||
    reachable !== o.voters.length ||
    missing ||
    backed < expected;
  card(
    "Fleet health",
    degraded ? "Degraded" : !o.voters.length ? "Unverified" : "Healthy",
    degraded ? "error" : !o.voters.length ? "warn" : "good",
  );
  card("Pool hosts", o.pools.healthy + " / " + o.pools.total);
  card("Active cells", o.active);
  card("Quorum voters", reachable + " / " + o.voters.length);
  card("Active leases", o.leases.active);
  card(
    "Litestream backups",
    backed + " / " + expected,
    backed < expected ? "warn" : "",
  );
  card(
    "HTTP 5xx rate",
    o.traffic.requests
      ? ((100 * o.traffic.errors) / o.traffic.requests).toFixed(2) + "%"
      : "—",
  );
  $("usage").textContent =
    o.tenants +
    " tenants · " +
    o.archived +
    " archived · Last 24h: " +
    o.usage.runs +
    " runs, " +
    o.usage.steps +
    " steps, " +
    bytes(Number(o.usage.egress)) +
    " egress · " +
    o.traffic.errors +
    " errors / " +
    o.traffic.requests +
    " requests since process start (reporting hosts and this control instance)";
  $("audit").textContent = [
    "Promotions",
    ...o.failovers.map((e) => time(e.at) + "  " + e.tenant),
    "",
    "Audit",
    ...o.audit.map((e) => time(e.at) + "  " + e.action),
  ].join("\n");
  tick();
}
function tick() {
  for (const el of document.querySelectorAll("[data-expires]"))
    el.textContent = duration(
      Math.max(0, (Number(el.dataset.expires) - Date.now()) / 1000),
    );
}
export function start(session, endSession) {
  let token = session || sessionStorage.getItem(storage),
    paused = false,
    timer,
    sequence = 0,
    controller;
  async function logout() {
    sequence++;
    controller?.abort();
    clearTimeout(timer);
    token = "";
    sessionStorage.removeItem(storage);
    if (session) await endSession().catch(() => {});
    location.replace("/ops");
  }
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) location.reload();
  });
  $("out").onclick = logout;
  function schedule() {
    clearTimeout(timer);
    const delay = Number($("interval").value);
    if (delay && token) timer = setTimeout(refresh, delay * 1000);
  }
  async function refresh() {
    if (!token) return;
    const current = ++sequence;
    clearTimeout(timer);
    controller?.abort();
    controller = new AbortController();
    const params = new URLSearchParams();
    for (const el of $("filters").children)
      if (el.value.trim()) params.set(el.id, el.value.trim());
    async function api(path) {
      const res = await fetch(origin + "/ops/" + path, {
        headers: { Authorization: "Bearer " + token },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10000),
        ]),
      });
      if (!res.ok) throw res.status;
      return res.json();
    }
    try {
      const [overview, hosts, logs] = await Promise.all([
        api("overview"),
        api("hosts"),
        paused ? null : api("logs?" + params),
      ]);
      if (current !== sequence) return;
      if (!session) sessionStorage.setItem(storage, token);
      $("key").value = "";
      $("gate").hidden = true;
      $("out").hidden = $("fleet").hidden = false;
      $("error").textContent = "";
      render(overview, hosts);
      if (logs && !paused) {
        $("tail").replaceChildren(
          ...logs.map((e) =>
            node(
              "div",
              [
                new Date(e.timestamp).toISOString(),
                e.level.padEnd(5),
                e.component.padEnd(13),
                e.host,
                e.tenantId ?? "—",
                e.message,
              ].join("  "),
              e.level,
            ),
          ),
        );
        if (!logs.length) $("tail").textContent = "No matching entries";
      }
      $("asof").textContent = "Updated " + new Date().toLocaleTimeString();
    } catch (status) {
      if (current !== sequence) return;
      if ([401, 403, 503].includes(status)) {
        sessionStorage.removeItem(storage);
        token = "";
        $("key").value = "";
        $("gate").hidden = false;
        $("out").hidden = $("fleet").hidden = true;
        $("error").textContent =
          status === 503 ? "Operator service unavailable." : "Access denied.";
      } else
        $("error").textContent = "Refresh failed. Displayed data may be stale.";
    } finally {
      if (current === sequence) schedule();
    }
  }
  $("access").onsubmit = (e) => {
    e.preventDefault();
    session = null;
    token = $("key").value.trim();
    refresh();
  };
  $("interval").onchange = schedule;
  $("refresh").onclick = refresh;
  $("pause").onclick = () => {
    paused = !paused;
    $("pause").textContent = paused ? "Resume" : "Pause";
    if (!paused) refresh();
  };
  $("filters").onchange = () => {
    if (!paused) refresh();
  };
  setInterval(tick, 1000);
  refresh();
}
if ($("fleet")) start();

import { inspectTenant, forget } from "./inspect.js";
import { begin, callback } from "./login.js";
let org;
const $ = (s) => document.querySelector(s);
const local = location.origin === "http://127.0.0.1:4317";
const view = $("#view"),
  dialog = $("dialog"),
  form = $("form");
let token = "",
  state,
  selected;
const money = (c) =>
  (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const operation = () => crypto.randomUUID();
async function api(path, body = {}) {
  const res = await fetch(
    (local ? "" : "https://vein-cloud-control.fly.dev") + "/" + path,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({ org, ...body }),
    },
  );
  if (!res.ok)
    throw Error(
      {
        401: "Check your organization token.",
        403: "Access denied. For an existing account, sign in by email before linking a provider.",
        429: "Too many attempts. Try again in ten minutes.",
        402: "Top up your balance before provisioning.",
        409: path.startsWith("tenant/")
          ? "State changed or operation unsupported for this run. Refresh and retry."
          : "That name is already in use.",
        413: "Request or result too large. Narrow the scope or reduce the payload.",
        425: "This action needs a live cell. Local demo tenants have no engine.",
      }[res.status] ?? "Could not confirm the change. Refresh and retry.",
    );
  return res.json();
}
function report(e) {
  $("#error").textContent = e.message;
}
function modal(title, content, action, submit) {
  $("dialog h2").textContent = title;
  $("#fields").innerHTML = content;
  const button = $("footer button:last-child");
  button.hidden = !action;
  button.textContent = action;
  const op = operation();
  dialog.showModal();
  form.onsubmit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    try {
      const result = await submit(new FormData(form), op);
      dialog.close();
      await load();
      if (result?.key)
        modal(
          "Save your event key",
          "<p>Copy this key now. You won’t see it again.</p><code>" +
            result.key +
            "</code>",
        );
      if (result?.url) location.assign(result.url);
    } catch (e) {
      dialog.close();
      report(e);
    } finally {
      button.disabled = false;
    }
  };
}
$("footer .quiet").onclick = () => dialog.close();
dialog.onclose = () => {
  if (!dialog.open) $("#fields").replaceChildren();
};
function switchWorkspace(next) {
  forget();
  selected = state = undefined;
  view.replaceChildren();
  org = next;
  return load();
}
async function load() {
  const workspace = org;
  $("#error").textContent = "";
  if (!local && !token) {
    view.innerHTML =
      '<h1>Sign in</h1><p>Use an organization token, email link, or connected provider.</p><form id="login"><input type="password" aria-label="Organization token" required><button>Connect</button></form>';
    view.insertAdjacentHTML(
      "beforeend",
      `<form id="magic"><input type="email" placeholder="Email address" aria-label="Email" required><button>Email a sign-in link</button></form>
    <button id="github">Continue with GitHub</button> <button id="google">Continue with Google</button>`,
    );
    $("#magic").onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api("auth/magic", { email: $("#magic input").value });
        $("#error").textContent =
          "Check your email for a link valid for ten minutes.";
      } catch (e) {
        report(e);
      }
    };
    for (const name of ["google", "github"])
      $("#" + name).onclick = () => begin(name, api).catch(report);
    $("#login").onsubmit = (e) => {
      e.preventDefault();
      token = $("#login input").value;
      load();
    };
    return;
  }
  try {
    const overview = await api("overview");
    if (org !== workspace) return;
    state = overview;
    if (token.startsWith("vs.") && !$("#join")) {
      $("header div").insertAdjacentHTML(
        "beforeend",
        '<button id="join">Join team</button> <button id="link">Link provider</button> <button id="logout">Sign out</button>',
      );
      $("#join").onclick = async () => {
        const code = prompt("Invitation code");
        if (!code) return;
        try {
          const next = (await api("team/accept", { token: code })).org;
          $("header select").add(new Option(next, next, false, true));
          await switchWorkspace(next);
        } catch (e) {
          report(e);
        }
      };
      $("#link").onclick = () => {
        const name = prompt("Provider (github or google)");
        if (["github", "google"].includes(name)) begin(name, api).catch(report);
      };
      $("#logout").onclick = () => {
        forget();
        api("auth/logout")
          .then(() => location.replace("/"))
          .catch(report);
      };
      const picker = document.createElement("select");
      picker.setAttribute("aria-label", "Workspace");
      for (const row of await api("auth/orgs"))
        picker.add(
          new Option(
            row.org + " (" + row.role + ")",
            row.org,
            false,
            row.org === org,
          ),
        );
      picker.onchange = () => {
        switchWorkspace(picker.value);
      };
      $("header div").prepend(picker);
    }
    render();
  } catch (e) {
    if (org !== workspace) return;
    token = "";
    state = undefined;
    forget();
    org = undefined;
    document
      .querySelectorAll("header button,header select")
      .forEach((el) => el.remove());
    if (!local) await load();
    report(e);
  }
}
// Keep the signed-in session in memory, including when opening operations.
async function openOperations() {
  const { start } = await import("/ops.js");
  const response = await fetch("/ops");
  const page = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  if (!page.getElementById("fleet")) throw Error("Operations unavailable");
  if (location.hash !== "#ops") return;
  window.onhashchange = () => location.reload();
  forget();
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = "/ops.css";
  document.head.append(css);
  document.title = page.title;
  document.body.replaceWith(page.body);
  start(token, () => api("auth/logout"));
}
function render() {
  if (!state) return;
  const page = location.hash.slice(1) || "overview";
  if (page === "ops" && token) {
    void openOperations().catch(report);
    return;
  }
  document
    .querySelectorAll("nav a")
    .forEach((a) => a.toggleAttribute("aria-current", a.hash === "#" + page));
  $("#mode").textContent = local ? "Local demo" : "Stripe test mode";
  const { tenants, keys, balance, ledger } = state;
  const tenant = tenants.find((t) => t.id === selected) ?? tenants[0];
  selected = tenant?.id;
  const run =
    /^\/tenants\/([a-f0-9-]+)\/([\w-]+)\/runs\/([\w-]+)(?:\?replay=1)?$/.exec(
      page,
    );
  if (run && tenants.some((t) => t.id === run[1])) {
    const args = { id: run[1], run: run[3] };
    view.innerHTML =
      "<h1>Run inspector</h1><pre></pre><button disabled>Replay run</button>";
    const output = view.querySelector("pre"),
      button = view.querySelector("button");
    api("inspect", args)
      .then((data) => {
        output.textContent = JSON.stringify(data, null, 2);
        button.disabled = false;
        button.onclick = async () => {
          button.disabled = true;
          try {
            output.textContent = JSON.stringify(
              await api("replay", args),
              null,
              2,
            );
          } catch (e) {
            report(e);
          }
        };
      })
      .catch(report);
    return;
  }
  const picker = tenant
    ? "<label>Tenant<select>" +
      tenants
        .map(
          (t) =>
            '<option value="' +
            t.id +
            '" ' +
            (t === tenant ? "selected" : "") +
            ">" +
            t.name +
            "</option>",
        )
        .join("") +
      "</select></label>"
    : "<p>Create a tenant in Overview first.</p>";
  if (["runs", "events", "functions", "dlq"].includes(page)) {
    view.innerHTML =
      '<div class="row"><h1></h1><div>' +
      picker +
      '</div></div><div id="inspector"></div>';
    $("main h1").textContent = {
      runs: "Runs",
      events: "Events",
      functions: "Functions & crons",
      dlq: "Dead letters & bulk actions",
    }[page];
    if (tenant) inspectTenant($("#inspector"), page, tenant.id, api);
  } else if (page === "billing") {
    view.innerHTML =
      '<h1>Billing</h1><article class="row"><div><p>Prepaid balance</p><h1>' +
      money(balance) +
      '</h1></div><button id="pay">Top up</button></article><p>' +
      (local
        ? "Simulated payments only. No card is charged."
        : "Checkout uses the Vein Stripe sandbox.") +
      "</p><article><h2>Recent activity</h2>" +
      ledger
        .map(
          (l) =>
            '<p class="row">' +
            ({
              reserve: "Cell reservation",
              release: "Reservation released",
              adjust: "Payment adjustment",
            }[l.kind] ?? "Top-up") +
            " · " +
            new Date(l.created_at).toLocaleString() +
            "<code>" +
            money(l.cents) +
            "</code></p>",
        )
        .join("") +
      "</article>";
    $("#pay").onclick = () =>
      modal(
        "Top up credits",
        '<label>Amount<select name="amount"><option value="2900">$29</option><option value="5800">$58</option><option value="14500">$145</option></select></label>',
        local ? "Simulate payment" : "Open Checkout",
        (f, operation) =>
          api("checkout", {
            cents: Number(f.get("amount")),
            operation,
          }),
      );
  } else if (page === "keys") {
    view.innerHTML =
      "<h1>API keys</h1><article>" +
      picker +
      (tenant
        ? '<button id="issue">Create key</button>' +
          keys
            .filter((k) => k.tenant === selected)
            .map(
              (k) =>
                '<p class="row"><code>' +
                k.id +
                "</code>" +
                (k.revoked_at
                  ? "Revoked"
                  : '<button class="quiet" data-id="' +
                    k.id +
                    '">Revoke</button>') +
                "</p>",
            )
            .join("")
        : "") +
      "</article>";
    if (tenant)
      $("#issue").onclick = () =>
        modal(
          "Create event key",
          "<p>Allow event ingestion for " + tenant.name + ".</p>",
          "Create",
          () => api("issue", { id: tenant.id }),
        );
    document
      .querySelectorAll("[data-id]")
      .forEach(
        (b) =>
          (b.onclick = () =>
            modal(
              "Revoke key?",
              "<p>Clients using this key will lose access immediately.</p>",
              "Revoke key",
              () => api("revoke", { id: tenant.id, keyId: b.dataset.id }),
            )),
      );
  } else if (page === "quickstart") {
    view.innerHTML =
      '<h1>Quickstart</h1><p>Install the SDK and set VEIN_EVENT_KEY to a key from API keys. Reuse the same event ID on retries.</p><pre>bun add @vein-dev/sdk</pre><pre>import { Inngest } from "@vein-dev/sdk"\n\nconst app = new Inngest({\n  id: "store",\n  baseUrl: "https://api.vein.run",\n  eventKey: process.env.VEIN_EVENT_KEY\n})\n\nawait app.send({\n  id: "order-42",\n  name: "order/placed",\n  data: { order: 42 }\n})</pre>';
  } else {
    view.innerHTML =
      '<div class="row"><h1>Tenants</h1><button id="new">New tenant</button></div><p>Local durability · Asynchronous disaster recovery</p>' +
      (tenants
        .map(
          (t) =>
            "<article><h2>" +
            t.name +
            "</h2><code>" +
            t.id +
            "</code><dl>" +
            Object.entries({
              Cell: t.host.toUpperCase(),
              Epoch: t.epoch,
              Lease: t.active ? "Active" : "Pending",
              Backup: t.backup_at
                ? new Date(t.backup_at).toLocaleString()
                : "Unverified",
              Credentials: "v" + t.credential_version,
            })
              .map(
                ([k, v]) => "<div><dt>" + k + "</dt><dd>" + v + "</dd></div>",
              )
              .join("") +
            "</dl></article>",
        )
        .join("") ||
        "<article><h2>No tenants yet</h2><p>Create your first isolated workflow engine. Each tenant has a private database and credentials.</p></article>");
    $("#new").onclick = () =>
      modal(
        "New tenant",
        '<label>Name<input name="name" required maxlength="48" pattern="[a-zA-Z0-9_ \\-]+" placeholder="Production"></label><label>Region<select name="region">' +
          state.regions.map((r) => "<option>" + r + "</option>").join("") +
          "</select></label>" +
          (state.tier === "prepaid"
            ? "<p>Reserve $29 from your " + money(balance) + " balance.</p>"
            : "<p>Uses one cell from your " + state.tier + " plan.</p>"),
        state.tier === "prepaid" ? "Reserve $29" : "Create cell",
        (f, operation) =>
          api("provision", {
            name: f.get("name"),
            region: f.get("region"),
            operation,
          }),
      );
  }
  if ($("main select"))
    $("main select").onchange = (e) => {
      forget();
      selected = e.target.value;
      render();
    };
}
window.onhashchange = render;
try {
  const result = local ? null : await callback(api);
  if (result?.verifyEmail) {
    await load();
    $("#error").textContent =
      "Check your email to finish signing up, then choose Link provider.";
  } else if (result) {
    token = result.token;
    org = result.org;
  }
  if (!result?.verifyEmail) await load();
} catch (e) {
  await load();
  report(e);
}

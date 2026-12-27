import type { Teams } from "./teams";
import { audit } from "./audit";
import { isId, requireThat, type Service, uuid } from "./service";
import { cellToken, digest } from "../route";

type Input = Record<string, any>;
const scope = (s: unknown) =>
  typeof s === "string" &&
  s.length <= 256 &&
  s.trim() === s &&
  !!s &&
  !/[\x00-\x1f\x7f]/.test(s);
export function command(path: string, b: Input) {
  requireThat(b && typeof b === "object" && !Array.isArray(b), 400);
  if (["runs", "dlq", "events", "functions"].includes(path)) {
    const params = new URLSearchParams({ limit: "40" });
    for (const k of [
      "cursor",
      "functionId",
      "status",
      "query",
      "env",
      "name",
      "eventId",
    ])
      if (b[k]) {
        requireThat(scope(b[k]), 400);
        params.set(k, b[k]);
      }
    if (path === "dlq") params.set("status", "FAILED");
    return { path: path === "dlq" ? "runs" : path, query: params.toString() };
  }
  if (/^runs\/[a-zA-Z0-9_-]{1,128}\/logs$/.test(path)) {
    const params = new URLSearchParams();
    for (const k of ["cursor", "stepId", "level", "q"]) {
      if (!b[k]) continue;
      requireThat(scope(b[k]), 400);
      params.set(k, b[k]);
    }
    return { path, query: params.toString().replaceAll("+", "%20") };
  }
  const match =
    /^runs\/([a-zA-Z0-9_-]{1,128})(?:\/(replay|cancel|why|step))?$/.exec(path);
  if (match) {
    if (match[2] === "replay") {
      requireThat(Number.isSafeInteger(b.endedAtMs) && b.endedAtMs > 0, 400);
      return { path, body: { endedAtMs: b.endedAtMs } };
    }
    if (match[2] === "step") {
      requireThat(
        scope(b.stepId) &&
          Object.hasOwn(b, "data") &&
          Number.isSafeInteger(b.endedAtMs),
        400,
      );
      return {
        path,
        body: { stepId: b.stepId, data: b.data, endedAtMs: b.endedAtMs },
      };
    }
    return { path, body: match[2] && match[2] !== "why" ? {} : undefined };
  }
  if (path === "events/send") {
    requireThat(
      scope(b.name) &&
        scope(b.env) &&
        /^[!-~]+$/.test(b.env) &&
        isId(b.id) &&
        Object.hasOwn(b, "data"),
      400,
    );
    return { path, env: b.env, body: { name: b.name, id: b.id, data: b.data } };
  }
  requireThat(
    [
      "functions/pause",
      "functions/unpause",
      "bulk/replay-failed",
      "bulk/cancel-fn",
    ].includes(path),
    404,
  );
  requireThat(scope(b.env) && scope(b.functionId), 400);
  return { path, body: { env: b.env, functionId: b.functionId } };
}

// Bound decoded bytes even for chunked or compressed upstream responses.
export async function readCellJSON(response: Response) {
  const stream = response.body?.getReader();
  requireThat(stream, 502);
  const decoder = new TextDecoder();
  let raw = "",
    size = 0;
  for (;;) {
    const { done, value } = await stream.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8 * 1024 * 1024) {
      await stream.cancel();
      throw new Response(null, { status: 413 });
    }
    raw += decoder.decode(value, { stream: true });
  }
  return JSON.parse(raw + decoder.decode());
}

export async function tenantProxy(
  service: Service,
  teams: Teams,
  token: string,
  url: string,
  b: Input,
  ip?: string,
  send: typeof fetch = fetch,
) {
  const [, , id, version, ...parts] = url.split("/");
  requireThat(isId(id) && version === "v1", 404);
  const path = parts.join("/");
  const cmd = command(path, b);
  const permission = !cmd.body
    ? "/console/read"
    : path === "events/send" || path.startsWith("runs/")
      ? "/console/operate"
      : "/console/manage";
  const { org: owner, actor } = await teams.authorize(
    service.db.query,
    permission,
    token,
    b.org,
    ip,
  );
  const [cell] = await service.db.query(
    `select e.host,p.epoch,l.session,l.ready from tenants t
 join cell_placement p on t.id=p.tenant join epochs e using(tenant,epoch)
 left join leases l using(tenant,epoch) where t.owner=$1 and t.id=$2 and t.reservation='captured'
 and not exists(select 1 from environments v where v.cell=t.id
   and (v.archived is not null or v.expires<=clock_timestamp()))
 and not exists(select 1 from recovery r where r.tenant=t.id and r.epoch=p.epoch)`,
    [owner, id],
  );
  requireThat(cell, 404);
  requireThat(
    cell.ready &&
      cell.session &&
      service.quorum &&
      Object.hasOwn(service.hosts, cell.host),
    425,
  );
  const { epoch, host, session } = cell;
  const origin = new URL(service.hosts[host]);
  requireThat(
    origin.protocol === "https:" && !origin.username && !origin.password,
    503,
  );
  const admin = service.derive("admin:" + epoch + ":" + id);
  async function call(route: string) {
    await service.quorum!.verify(id, epoch, host, session);
    if (cmd.body && !route.startsWith("preview/") && !route.startsWith("bulk/"))
      await audit(
        service.db.query,
        owner,
        actor,
        "console." + route + ".request",
        id,
      );
    const r = await send(new URL("/console/" + id, origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: "Bearer " + admin,
        "x-vein-cell-epoch": String(epoch),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        route,
        input:
          route === "events/send"
            ? { ...cmd.body, env: cmd.env }
            : route.startsWith("bulk/")
              ? { ...cmd.body, snapshot: b.snapshot }
              : (cmd.body ??
                Object.fromEntries(new URLSearchParams(cmd.query))),
      }),
    });
    requireThat(
      r.ok,
      [400, 404, 409, 413, 425].includes(r.status) ? r.status : 503,
    );
    const result = await readCellJSON(r);
    const raw = JSON.stringify(result);
    const internal = [
      admin,
      service.derive("event:" + epoch + ":" + id),
      await cellToken(id, epoch, service.signer),
    ];
    requireThat(!internal.some((value) => raw.includes(value)), 502);
    return result;
  }
  if (!path.startsWith("bulk/")) return Response.json(await call(path));
  requireThat(typeof b.dryRun === "boolean", 400);
  const preview = path.replace("bulk/", "preview/");
  const fingerprint = async (nonce: string, count: number, snapshot: string) =>
    digest(
      JSON.stringify([
        id,
        epoch,
        session,
        path,
        cmd.body,
        count,
        snapshot,
        nonce,
      ]),
    );
  if (b.dryRun) {
    const result = await call(preview);
    requireThat(
      result.dryRun === true &&
        Number.isSafeInteger(result.affectedRuns) &&
        result.affectedRuns >= 0 &&
        typeof result.snapshot === "string",
      502,
    );
    const nonce = uuid();
    const [row] = await service.db.query(
      "insert into audit_logs(owner,action,subject,actor) values($1,'console.preview',$2,$3) returning id::text",
      [
        owner,
        await fingerprint(nonce, result.affectedRuns, result.snapshot),
        actor,
      ],
    );
    return Response.json({ ...result, confirmation: row.id + "." + nonce });
  }
  const [key, nonce] = String(b.confirmation).split(".");
  requireThat(
    /^\d{1,19}$/.test(key) &&
      isId(nonce) &&
      Number.isSafeInteger(b.affectedRuns) &&
      b.affectedRuns > 0 &&
      typeof b.snapshot === "string",
    409,
  );
  // Consume once across all control replicas, even on ambiguous delivery.
  const used = await service.db.query(
    `update audit_logs set action=$4 where actor=$5 and id=$1 and owner=$2 and subject=$3
 and action='console.preview' and created_at>clock_timestamp()-interval '2 minutes' returning id`,
    [
      key,
      owner,
      await fingerprint(nonce, b.affectedRuns, b.snapshot),
      path,
      actor,
    ],
  );
  requireThat(used.length === 1, 409);
  return Response.json(await call(path));
}

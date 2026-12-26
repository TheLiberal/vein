import type { Query } from "./db";
import { requireThat } from "./service";

export function audit(
  q: Query,
  owner: string,
  actor: string,
  action: string,
  subject: string,
) {
  return q(
    "insert into audit_logs(owner,actor,action,subject) values($1,$2,$3,$4)",
    [owner, actor, action, subject],
  );
}

function cell(value: string) {
  const safe = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export async function exportAudit(
  q: Query,
  org: string,
  { before, limit = 100 }: Record<string, any>,
  csv: boolean,
) {
  requireThat(Number.isInteger(limit) && limit > 0 && limit <= 500, 400);
  if (before !== undefined)
    requireThat(
      typeof before === "string" &&
        /^[1-9]\d{0,18}$/.test(before) &&
        BigInt(before) <= 9223372036854775807n,
      400,
    );
  const rows = await q(
    `select id::text,created_at,actor,action,subject from audit_logs
 where owner=$1 and ($2::bigint is null or id<$2) order by audit_logs.id desc limit $3`,
    [org, before ?? null, limit + 1],
  );
  const next = rows.length > limit ? rows[limit - 1].id : null;
  rows.splice(limit);
  if (!csv) return Response.json({ rows, next });
  const headers = new Headers({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": "attachment; filename=audit.csv",
  });
  if (next) headers.set("X-Next-Cursor", next);
  return new Response(
    [
      "id,created_at,actor,action,subject",
      ...rows.map((r) =>
        [
          r.id,
          new Date(r.created_at).toISOString(),
          r.actor,
          r.action,
          r.subject,
        ]
          .map(cell)
          .join(","),
      ),
    ].join("\r\n") + "\r\n",
    { headers },
  );
}

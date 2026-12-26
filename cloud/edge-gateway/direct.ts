import { alarms, retentionSeconds } from "./retention";
// The Ohio fallback acknowledges only after both DynamoDB and the cell commit.
// A client retry or explicit recovery replay reuses the immutable event id.
import {
  DynamoDBClient,
  TransactWriteItemsCommand,
  QueryCommand,
  UpdateItemCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import { bounded, deliver } from "./worker";
import { cellToken, digest, validEventKey, verify, type Route } from "../route";
import { isId, requireThat } from "../control-plane/service";
const table = "vein-cloud-journal";
const region = "us-east-2";
function env(k: string) {
  const value = process.env[k];
  if (!value) throw Error("Missing " + k);
  return value;
}
async function resolve(tenant: string) {
  const url = new URL("/route", env("DIRECTORY"));
  requireThat(url.protocol === "https:", 503);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + env("EDGE_TOKEN"),
      "content-type": "application/json",
    },
    body: JSON.stringify({ id: tenant }),
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  requireThat(res.ok, 503);
  return verify(
    ((await res.json()) as { token: string }).token,
    tenant,
    env("ROUTE_SECRET"),
  );
}
async function forward(route: Route, body: string) {
  const result = await deliver(
    route,
    () => resolve(route.tenant),
    async (r) =>
      fetch(r.origin + "/ingest/" + r.tenant, {
        method: "POST",
        headers: {
          authorization:
            "Bearer " +
            (await cellToken(r.tenant, r.epoch, env("ROUTE_SECRET"))),
          "x-vein-cell-epoch": String(r.epoch),
          "x-vein-credential-version": String(r.version),
          "content-type": "application/json",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      }),
  );
  requireThat(
    result.ok,
    [400, 413, 422].includes(result.status) ? result.status : 503,
  );
}
export async function ingest(
  req: Request,
  client: DynamoDBClient,
  lookup = resolve,
  send = forward,
) {
  const raw = new URL(req.url).pathname.slice(3);
  const [tenant, key, mac, ...rest] = raw.split(".");
  requireThat(
    req.method === "POST" &&
      new URL(req.url).pathname.startsWith("/e/") &&
      !rest.length &&
      isId(tenant) &&
      /^[a-f0-9]{64}$/.test(key) &&
      /^[a-f0-9]{64}$/.test(mac) &&
      (await validEventKey(tenant + "." + key, mac, env("ROUTE_SECRET"))),
    401,
  );
  const route = await lookup(tenant);
  requireThat(route.keys.includes(await digest(raw)), 401);
  const body = await bounded(req);
  const events = Array.isArray(body) ? body : [body];
  requireThat(events.length && events.length <= 64, 400);
  const entries = new Map<string, string>();
  const ids: string[] = [];
  for (const event of events) {
    requireThat(
      typeof event?.name === "string" &&
        event.name.trim() &&
        event.name.length <= 256,
      400,
    );
    event.id ??= crypto.randomUUID();
    requireThat(
      typeof event.id === "string" && /^[-\w.:]{1,128}$/.test(event.id),
      400,
    );
    const data = JSON.stringify(event);
    requireThat(Buffer.byteLength(data) <= 98304, 413);
    requireThat(!entries.has(event.id) || entries.get(event.id) === data);
    entries.set(event.id, data);
    ids.push(event.id);
  }
  await client.send(
    new TransactWriteItemsCommand({
      TransactItems: Array.from(entries, ([id, data]) => ({
        Put: {
          TableName: table,
          Item: { tenant: { S: tenant }, id: { S: id }, payload: { S: data } },
          ConditionExpression:
            "attribute_not_exists(tenant) OR payload = :body",
          ExpressionAttributeValues: { ":body": { S: data } },
        },
      })),
    }),
  );
  for (const [id, data] of entries) {
    await send(route, data);
    await delivered(client, tenant, id, data);
  }
  return Response.json({ ids });
}
async function delivered(
  client: DynamoDBClient,
  tenant: string,
  id: string,
  data: string,
) {
  await client.send(
    new UpdateItemCommand({
      TableName: table,
      Key: { tenant: { S: tenant }, id: { S: id } },
      ConditionExpression: "payload=:body",
      UpdateExpression: "SET delivered=if_not_exists(delivered,:now)",
      ExpressionAttributeValues: {
        ":body": { S: data },
        ":now": { N: String(Math.floor(Date.now() / 1000)) },
      },
    }),
  );
}
export async function maintain(
  client: DynamoDBClient,
  tenant: string,
  mode: "status" | "replay" | "watermark",
  receipts?: Map<string, string>,
  pageAfter?: string,
) {
  requireThat(isId(tenant), 400);
  let pending = 0,
    bytes = 0,
    total = 0,
    verified = 0,
    quarantined = 0;
  let cursor: Record<string, AttributeValue> | undefined = pageAfter
    ? { tenant: { S: tenant }, id: { S: pageAfter } }
    : undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: "tenant = :t",
        ExpressionAttributeValues: { ":t": { S: tenant } },
        ConsistentRead: true,
        ExclusiveStartKey: cursor,
        Limit: pageAfter === undefined ? undefined : 1,
      }),
    );
    for (const event of page.Items ?? []) {
      const data = event.payload.S!,
        id = event.id.S!;
      total++;
      bytes += Buffer.byteLength(data);
      if (event.quarantined) {
        quarantined++;
        continue;
      }
      if (!event.delivered) pending++;
      if (mode === "replay") {
        const route = await resolve(tenant);
        try {
          await forward(route, data);
        } catch (e) {
          if (!(e instanceof Response && [400, 413, 422].includes(e.status)))
            throw e;
          await client.send(
            new UpdateItemCommand({
              TableName: table,
              Key: { tenant: { S: tenant }, id: { S: id } },
              ConditionExpression: "payload=:body",
              UpdateExpression: "SET quarantined=:status REMOVE expires",
              ExpressionAttributeValues: {
                ":body": event.payload,
                ":status": { N: String(e.status) },
              },
            }),
          );
          quarantined++;
          continue;
        }
        await delivered(client, tenant, id, data);
      }
      if (
        mode === "watermark" &&
        event.delivered &&
        !event.expires &&
        receipts?.get(id) === (await digest(data))
      ) {
        await client.send(
          new UpdateItemCommand({
            TableName: table,
            Key: { tenant: { S: tenant }, id: { S: id } },
            ConditionExpression:
              "payload=:body AND delivered=:sent AND attribute_not_exists(quarantined)",
            UpdateExpression: "SET expires=:ttl",
            ExpressionAttributeValues: {
              ":body": event.payload,
              ":sent": event.delivered,
              ":ttl": {
                N: String(Number(event.delivered.N) + retentionSeconds),
              },
            },
          }),
        );
        verified++;
      }
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor && pageAfter === undefined);
  return {
    cursor: cursor?.id.S,
    pending,
    bytes,
    total,
    verified,
    quarantined,
    alarms: alarms(pending, bytes),
  };
}
if (import.meta.main) {
  const client = new DynamoDBClient({ region });
  if (process.argv[2] === "replay")
    await maintain(client, process.argv[3], "replay");
  else
    Bun.serve({
      port: 8080,
      maxRequestBodySize: 98304,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/status" || path === "/replay") {
          if (
            req.method !== "POST" ||
            (await digest(req.headers.get("authorization") ?? "")) !==
              (await digest("Bearer " + env("EDGE_TOKEN")))
          )
            return new Response(null, { status: 401 });
          const { tenant, cursor } = (await req.json()) as any;
          return Response.json(
            await maintain(
              client,
              tenant,
              path === "/status" ? "status" : "replay",
              undefined,
              path === "/replay" ? (cursor ?? "") : undefined,
            ),
          );
        }
        if (
          /^\/(ingest|sync)\/[a-f0-9-]{36}$/.test(path) &&
          req.method === "POST"
        ) {
          const headers = new Headers();
          for (const name of [
            "authorization",
            "x-vein-cell-epoch",
            "x-vein-revision",
            "x-vein-credential-version",
            "x-vein-journal-seq",
            "x-vein-journal-previous",
            "content-type",
          ])
            if (req.headers.has(name))
              headers.set(name, req.headers.get(name)!);
          return fetch("http://" + env("STANDBY_IP") + ":9092" + path, {
            method: "POST",
            body: await req.arrayBuffer(),
            headers,
            redirect: "error",
          });
        }
        return ingest(req, client).catch((e) =>
          e instanceof Response
            ? e
            : new Response(null, {
                status: e instanceof SyntaxError ? 400 : 503,
              }),
        );
      },
    });
}

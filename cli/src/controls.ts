import { apiJson } from "./http.js";

type Control = "pause" | "resume" | "rewind";

export function controlRequest(action: Control, id: string, env = "prod", stepId?: string) {
  const valid = (value: string | undefined) => value && value.trim() === value &&
    !/[\x00-\x1f\x7f]/.test(value) && [...value].length <= 256;
  if (!valid(env) || env === "." || env === "..") throw Error("Invalid environment");
  if (action === "rewind") {
    if (!/^[\w-]{1,128}$/.test(id) || !valid(stepId)) throw Error("Expected runId and a valid stepId");
    return { path: `/v1/runs/${id}/rewind`, body: { env, stepId } };
  }
  if (!valid(id)) throw Error("Invalid functionId");
  return { path: "/v1/functions/" + (action === "pause" ? "pause" : "unpause"), body: { env, functionId: id } };
}

export function executeControl(base: string, request: ReturnType<typeof controlRequest>, signal?: AbortSignal) {
  return apiJson(base + request.path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.body), signal,
  });
}

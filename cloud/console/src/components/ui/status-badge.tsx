import { Badge } from "./badge";

const STATUS_STYLE: Record<
  string,
  {
    variant: "success" | "info" | "warning" | "destructive" | "secondary";
    dot: string;
  }
> = {
  COMPLETED: { variant: "success", dot: "bg-emerald-400" },
  ACTIVE: { variant: "success", dot: "bg-emerald-400" },
  RUNNING: { variant: "info", dot: "bg-sky-400 animate-pulse" },
  QUEUED: { variant: "warning", dot: "bg-amber-400" },
  WAITING: { variant: "warning", dot: "bg-amber-400" },
  SLEEPING: { variant: "warning", dot: "bg-amber-400" },
  DEBOUNCING: { variant: "warning", dot: "bg-amber-400" },
  BATCHING: { variant: "warning", dot: "bg-amber-400" },
  PENDING: { variant: "warning", dot: "bg-amber-400" },
  FAILED: { variant: "destructive", dot: "bg-red-400" },
  CANCELLED: { variant: "secondary", dot: "bg-zinc-400" },
  REVOKED: { variant: "secondary", dot: "bg-zinc-500" },
  PAUSED: { variant: "warning", dot: "bg-amber-400" },
};

export function StatusBadge({ status }: { status: string }) {
  const key = status.toUpperCase();
  const style = STATUS_STYLE[key] ?? {
    variant: "secondary" as const,
    dot: "bg-zinc-400",
  };
  return (
    <Badge variant={style.variant}>
      <span className={`size-1.5 rounded-full ${style.dot}`} />
      {status}
    </Badge>
  );
}

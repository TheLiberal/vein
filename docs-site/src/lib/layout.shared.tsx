import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2.5 font-semibold tracking-tight">
          <img
            src="/logo-2d-mark.webp"
            alt="Vein"
            width={24}
            height={24}
            className="h-6 w-6 rounded-md object-contain"
          />
          <span className="text-[15px] font-bold tracking-[0.06em]">VEIN</span>
          <span className="rounded border border-red-500/30 bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-red-400">
            v0.4.2
          </span>
        </span>
      ),
      url: "/docs",
    },
    githubUrl: "https://github.com/TheLiberal/vein",
    links: [
      {
        text: "Quickstart",
        url: "/docs/quickstart",
      },
      {
        text: "Migration",
        url: "/docs/migration-from-inngest",
      },
      {
        text: "Self-Hosting",
        url: "/docs/self-hosting",
      },
      {
        text: "Benchmarks",
        url: "/docs/benchmarks",
      },
    ],
  };
}

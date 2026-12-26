import "./global.css";
import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: {
    default: "Vein Documentation",
    template: "%s | Vein Docs",
  },
  description:
    "Zero-GC durable execution written in Blood. Drop-in replacement for Inngest with an O(1)-type TypeScript SDK, built-in Inspector UI, CLI, and 19-tool MCP server.",
  icons: {
    icon: "/favicon-64.png",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body className="flex min-h-screen flex-col antialiased">
        <RootProvider
          theme={{
            defaultTheme: "dark",
            enableSystem: true,
          }}
        >
          {children}
        </RootProvider>
      </body>
    </html>
  );
}

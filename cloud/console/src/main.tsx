import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { CloudProvider } from "@/lib/cloud-context";
import { router } from "@/router";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <CloudProvider>
        <RouterProvider router={router} />
        <Toaster theme="dark" position="bottom-right" richColors />
      </CloudProvider>
    </QueryClientProvider>
  </StrictMode>,
);

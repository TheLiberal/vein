import { passkeyClient } from "@better-auth/passkey/client";
import { twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { CONTROL_BASE } from "./api";

const baseOrigin =
  CONTROL_BASE || (typeof window !== "undefined" ? window.location.origin : "");

export const opsAuthClient = createAuthClient({
  baseURL: `${baseOrigin}/ops/auth`,
  fetchOptions: {
    credentials: "include",
  },
  plugins: [twoFactorClient(), passkeyClient()],
});

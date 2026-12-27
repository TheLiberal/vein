import { passkeyClient } from "@better-auth/passkey/client";
import {
  magicLinkClient,
  organizationClient,
} from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { CONTROL_BASE } from "./api";

const baseOrigin =
  CONTROL_BASE || (typeof window !== "undefined" ? window.location.origin : "");

export const customerAuthClient = createAuthClient({
  baseURL: `${baseOrigin}/api/auth`,
  fetchOptions: {
    credentials: "include",
  },
  plugins: [magicLinkClient(), passkeyClient(), organizationClient()],
});

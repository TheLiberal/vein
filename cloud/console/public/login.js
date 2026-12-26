// Only the verifier survives a provider redirect. Session tokens stay in memory.
export async function begin(provider, api) {
  const { url, verifier } = await api("auth/" + provider + "/start");
  sessionStorage.setItem("vein-" + provider, verifier);
  location.assign(url);
}

export async function callback(api) {
  const path = location.pathname;
  const code = location.hash.slice(1);
  const params = new URLSearchParams(location.search);
  if (!path.startsWith("/auth/")) return;
  history.replaceState(null, "", "/");
  if (path === "/auth/invite") {
    // Redemption requires an independent sign-in as the invited address.
    window.prompt(
      "Copy your invitation code. After signing in, choose Join team.",
      code,
    );
    return;
  }
  if (path === "/auth/magic") {
    const email = window.prompt(
      "Enter the email address you used to request this link.",
    );
    if (!email) return;
    return api("auth/magic/verify", { token: code, email });
  }
  const provider = path.match(/^\/auth\/(google|github)\/callback$/)?.[1];
  if (!provider) return;
  const name = "vein-" + provider;
  const verifier = sessionStorage.getItem(name);
  sessionStorage.removeItem(name);
  if (!verifier) throw Error("Restart sign-in from this browser.");
  return api("auth/" + provider + "/callback", {
    state: params.get("state"),
    code: params.get("code"),
    verifier,
  });
}

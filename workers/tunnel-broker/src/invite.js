// Invite links, answered by the broker itself: the /j page and the Android
// App Link check of workers/j-redirector, so one deployment serves both.
// Stateless, so it never reaches the Durable Object.
import invites from "../../j-redirector/src/index.js";

export function isInvitePath(pathname) {
  return pathname === "/j" || pathname.startsWith("/j/") || pathname === "/.well-known/assetlinks.json";
}

export function invite(request, env) {
  return invites.fetch(request, env);
}

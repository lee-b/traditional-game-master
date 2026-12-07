// Canonical invite links. Every surface that shares a campaign room code
// (share dialog, lobby copy button, QR) builds its links here so they all
// agree on which address and which shape to hand out.
//
// Two shapes exist on purpose:
//   joinUrl: `${origin}/join/CODE`. Human readable, opens this server
//     directly in a browser. Shown as text so people can see where a link
//     leads before they follow it.
//   appUrl: what copy buttons and QR codes hand out. With a broker that
//     guests can reach (ODM_ICE_BROKER_URL), its /j page
//     (/j?s=<origin>&c=<CODE>), which carries both the server origin and
//     the code, so a phone with the app gets an odm:// button while one
//     without still gets a working browser join. Otherwise the same
//     address as joinUrl.
//
// publicOrigin is the server's configured publicUrl ("" when unset); the
// fallback is the address the current visitor used. A host playing on
// 127.0.0.1 behind a tunnel must never hand out 127.0.0.1.

import { pageOrigin } from "./navigation.ts";

// The configured broker as the base of invite links, or "" when a link
// through it would be no use to a guest: none named, "off", or an address
// that means the guest's own machine.
export function inviteBrokerUrl(configured: string): string {
  let url: URL;
  try {
    url = new URL(configured.trim());
  } catch {
    return "";
  }
  const own = /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/.test(url.hostname);
  if (own || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    return "";
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

export type ShareLinks = {
  origin: string;
  joinUrl: string;
  appUrl: string;
  // The typeable room code, or "" when this server has no address a code
  // can name (a LAN address, a quick tunnel, an operator's own domain).
  roomCode: string;
};

// A world shared through the broker lives at play-CODE.opengamemaster.com,
// where the code and the hostname are the same string. That makes a spoken
// code enough to find the host: no lookup, no directory. Pair it with the
// campaign's invite code and it names the table too, which is the whole
// room code the apps parse back (src/shared/deep-link.ts in the client
// repo, parseRoomCode; keep the two in step). An app from before the move
// to opengamemaster.com still shares at play-CODE.opendungeonmaster.com
// until that domain lapses, and the broker names every session in both.
const HOST_CODE_SHAPE = /^[A-HJKMNP-Z2-9]{8}$/;

export function hostCodeFromOrigin(origin: string): string {
  const label =
    /^https:\/\/play-([a-z0-9]+)\.(?:opengamemaster|opendungeonmaster)\.com$/.exec(
      (origin || "").trim().toLowerCase(),
    )?.[1] ?? "";
  const code = label.toUpperCase();
  return HOST_CODE_SHAPE.test(code) ? code : "";
}

export function buildShareLinks({
  publicOrigin,
  inviteCode,
  fallbackOrigin,
  inviteBroker = "",
}: {
  publicOrigin: string;
  inviteCode: string;
  fallbackOrigin?: string;
  // inviteBrokerUrl of the server's broker, as /api/auth/providers sends it.
  inviteBroker?: string;
}): ShareLinks {
  const fallback = fallbackOrigin ?? pageOrigin();
  const origin = (publicOrigin || fallback).replace(/\/+$/, "");
  const code = inviteCode.trim().toUpperCase();
  if (!origin || !code) {
    return { origin, joinUrl: "", appUrl: "", roomCode: "" };
  }
  const hostCode = hostCodeFromOrigin(origin);
  const joinUrl = `${origin}/join/${code}`;
  return {
    origin,
    joinUrl,
    appUrl: inviteBroker ? `${inviteBroker}/j?s=${encodeURIComponent(origin)}&c=${code}` : joinUrl,
    roomCode: hostCode ? `${hostCode}-${code}` : "",
  };
}

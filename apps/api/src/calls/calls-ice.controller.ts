import { Controller, Get, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";

type IceRow = { urls: string | string[]; username?: string; credential?: string };

const DIRECT: IceRow[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

let cached: { until: number; iceServers: IceRow[] } | null = null;

@Controller("calls")
@UseGuards(JwtAuthGuard)
export class CallsIceController {
  @Get("ice")
  ice() {
    return loadCallIce();
  }
}

async function loadCallIce(): Promise<{ iceServers: IceRow[] }> {
  if (cached && cached.until > Date.now()) return { iceServers: cached.iceServers };
  const sid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || "").trim();
  if (!sid || !token) return { iceServers: DIRECT };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Tokens.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "Ttl=86400",
      signal: ctrl.signal,
    });
    if (!res.ok) return { iceServers: DIRECT };
    const body = (await res.json()) as { ttl?: string | number; ice_servers?: Array<Record<string, unknown>> };
    const iceServers = (body.ice_servers || []).map(toIce).filter((row) => row.urls);
    if (iceServers.length < 3) return { iceServers: DIRECT };
    const ttl = Math.min(Number(body.ttl) || 86400, 86400);
    cached = { until: Date.now() + Math.max(ttl - 3600, 60) * 1000, iceServers };
    return { iceServers };
  } catch {
    return { iceServers: DIRECT };
  } finally {
    clearTimeout(timer);
  }
}

function toIce(row: Record<string, unknown>): IceRow {
  const urls = row.urls ?? row.url;
  const entry: IceRow = {
    urls: Array.isArray(urls) ? urls.map(String) : String(urls || ""),
  };
  const username = String(row.username || "");
  const credential = String(row.credential || row.password || "");
  if (username) entry.username = username;
  if (credential) entry.credential = credential;
  return entry;
}

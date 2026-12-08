import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { CUSTOMER_JWT_SECRET } from "../config/env";

export interface CustomerPayload {
  customerId: string;
  phone: string;
  licensePlate: string;
  scope?: "otp" | "track";
  ticketIds?: string[];
}

export interface AuthedRequest extends Request {
  customer?: CustomerPayload;
}

export function signCustomerToken(payload: CustomerPayload, expiresIn: string | number) {
  return jwt.sign(payload, CUSTOMER_JWT_SECRET, { expiresIn: expiresIn as any, audience: "rush-customer", issuer: "rush-care" });
}

const SHORT_LINK_TTL_SEC = 48 * 3600;

function shortLinkSig(ticketId: string, expB36: string): string {
  return crypto.createHmac("sha256", CUSTOMER_JWT_SECRET).update(`short-link:${ticketId}.${expB36}`).digest("base64url").slice(0, 16);
}

/** Compact, stateless, signed tracking code: `<ticketId>.<expiry base36>.<sig>` (~35 chars vs ~350 for a JWT). */
export function signShortTrackCode(ticketId: string, ttlSec = SHORT_LINK_TTL_SEC): string {
  const exp = (Math.floor(Date.now() / 1000) + ttlSec).toString(36);
  return `${ticketId}.${exp}.${shortLinkSig(ticketId, exp)}`;
}

/** Returns the ticket id if the short code is authentic and unexpired, else null. */
export function verifyShortTrackCode(code: string): string | null {
  const parts = String(code || "").split(".");
  if (parts.length !== 3) return null;
  const [ticketId, exp, sig] = parts;
  if (!/^[A-Za-z0-9-]{1,32}$/.test(ticketId) || !/^[a-z0-9]{1,10}$/.test(exp)) return null;
  const expected = Buffer.from(shortLinkSig(ticketId, exp));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) return null;
  if (parseInt(exp, 36) < Math.floor(Date.now() / 1000)) return null;
  return ticketId;
}

export function buildDirectTicketUrl(
  _customer: { id: string; phone: string; licensePlate: string },
  ticketId: string
): string {
  const base = (process.env.PUBLIC_PORTAL_URL || "https://crm.rush.com.sa").replace(/\/+$/, "");
  return `${base}/?t=${signShortTrackCode(ticketId)}`;
}

/** Optional customer JWT extraction for routes that elevate privileges only when verified. */
export function tryDecodeCustomerJwt(req: Request): CustomerPayload | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  try {
    return jwt.verify(token, CUSTOMER_JWT_SECRET, {
      algorithms: ["HS256"],
      audience: "rush-customer",
      issuer: "rush-care",
    }) as CustomerPayload;
  } catch {
    return null;
  }
}

export function requireCustomerJwt(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
    return res.status(401).json({ error: "Missing session token" });
  }
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  try {
    req.customer = jwt.verify(token, CUSTOMER_JWT_SECRET, {
      algorithms: ["HS256"], audience: "rush-customer", issuer: "rush-care",
    }) as CustomerPayload;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired session" });
  }
}

/** Ticket-scoped access: a token must belong to the ticket's owner. Returns true if allowed. */
export function ownsTicket(req: AuthedRequest, ticket: { id: string; customerId: string }): boolean {
  const c = req.customer;
  if (!c || c.customerId !== ticket.customerId) return false;
  if (c.scope === "track" && !(c.ticketIds || []).includes(ticket.id)) return false;
  return true;
}

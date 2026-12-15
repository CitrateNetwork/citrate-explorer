import { z } from "zod";
import { clientIp } from "@/lib/api/keys";
import { checkRelayQuota } from "@/lib/relay/rateLimit";
import { requireOwner } from "@/lib/auth/session";
import { checkSponsorPolicy } from "@/lib/relay/policy";
import { relayUnavailable, RELAY_UNAVAILABLE_STATUS } from "@/lib/relay/unavailable";
import { checkSameOrigin } from "@/lib/security/sameOrigin";

/**
 * Gasless write relay (EIP-2771): not on this network.
 *
 * Hardening: the relay is not on this network, so this route holds no signer, reads no
 * relayer key and builds no chain client. It still checks the request (same
 * origin, shape, session, sponsorship policy, quota) so a caller gets the same
 * precise 4xx as before, and then answers with a typed refusal:
 * 501 `{ code: "relay_unavailable_on_network" }`.
 *
 * Data source (Rule 11): none. Nothing is read from or sent to the chain.
 */

const schema = z.object({
  request: z.object({
    from: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    value: z.string().regex(/^\d+$/),
    gas: z.string().regex(/^\d+$/),
    nonce: z.string().regex(/^\d+$/),
    deadline: z.number().int().nonnegative(),
    data: z.string().regex(/^0x[0-9a-fA-F]*$/),
  }),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/),
});

export async function POST(req: Request) {
  // PBA-L3c-018: cookie-authenticated mutation → same-origin only.
  const csrf = checkSameOrigin(req);
  if (csrf) return csrf;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: "invalid ForwardRequest", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // PBA-L3c-011: the relay requires a verified session. The subject (not the
  // self-chosen `request.from`) is the quota key below.
  const subject = await requireOwner(req);
  if (!subject) {
    return Response.json({ error: "sign in to use the gasless relay" }, { status: 401 });
  }

  // CIT-EXP-01 (RM-Q, 2026-09-06) + PBA-L3c-011: the fail-closed sponsorship
  // policy (zero value, allowlisted federation contracts only, capped gas)
  // still answers first, so a request it refuses gets the same 400 as before.
  const policy = checkSponsorPolicy(parsed.data.request);
  if (!policy.ok) {
    return Response.json({ error: policy.error }, { status: 400 });
  }

  // SECREM-01 WEB-2 + PBA-L3c-011: hourly caps per verified subject, per `from`
  // and per client IP; shared across instances (fail closed) when the store is
  // configured. See src/lib/relay/rateLimit.ts.
  const rl = await checkRelayQuota(subject, parsed.data.request.from, clientIp(req));
  if (!rl.ok) {
    return Response.json(
      { error: `relay rate limit exceeded (per-${rl.scope ?? "client"} hourly cap)` },
      { status: 429, headers: { "retry-after": String(rl.retryAfter ?? 60) } },
    );
  }

  return Response.json(relayUnavailable(), { status: RELAY_UNAVAILABLE_STATUS });
}

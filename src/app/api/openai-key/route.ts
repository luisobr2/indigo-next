import { NextRequest, NextResponse } from "next/server";
import { call } from "@/lib/odoo/client";
import { requireSession } from "@/lib/odoo/session";
import { deriveRole } from "@/lib/odoo/types";
import { billingError } from "@/lib/billing/server";

export const runtime = "nodejs";

/** What the panel may know about the key: never the key itself. */
export interface OpenAiKeyStatus {
  configured: boolean;
  last4: string | null;
}

interface OdooStatus {
  configured: boolean;
  last4: string | false;
}

function allowed(s: Awaited<ReturnType<typeof requireSession>>) {
  const r = deriveRole(s.user.groups);
  return s.user.isAdmin || r.isManager || r.isOffice;
}

/**
 * GET /api/openai-key — whether the OpenAI key (for "Enhance with AI") is set.
 * PUT /api/openai-key {apiKey} — saves it in Odoo; "" removes it.
 * Office / managers only. The key is stored in Odoo and never sent back.
 */
export async function GET() {
  try {
    const s = await requireSession();
    if (!allowed(s)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const r = await call<OdooStatus>({
      session: s.session,
      model: "ir.config_parameter",
      method: "indigo_get_openai",
      args: [],
      kwargs: {},
    });
    const data: OpenAiKeyStatus = { configured: !!r.configured, last4: r.last4 || null };
    return NextResponse.json({ data });
  } catch (e) {
    return billingError(e);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const s = await requireSession();
    if (!allowed(s)) {
      return NextResponse.json({ error: "Only the office or a manager can change the OpenAI key." }, { status: 403 });
    }
    const body = await req.json().catch(() => ({}));
    if (typeof body?.apiKey !== "string") {
      return NextResponse.json({ error: "Nothing to save" }, { status: 400 });
    }
    const r = await call<OdooStatus>({
      session: s.session,
      model: "ir.config_parameter",
      method: "indigo_set_openai",
      args: [{ api_key: body.apiKey.trim() }],
      kwargs: {},
    });
    const data: OpenAiKeyStatus = { configured: !!r.configured, last4: r.last4 || null };
    return NextResponse.json({ data });
  } catch (e) {
    return billingError(e);
  }
}

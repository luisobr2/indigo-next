import { NextRequest, NextResponse } from "next/server";
import { call } from "@/lib/odoo/client";
import { requireSession } from "@/lib/odoo/session";
import { deriveRole } from "@/lib/odoo/types";
import { odooErrorResponse } from "@/lib/odoo/http-error";

export const runtime = "nodejs";

/**
 * POST /api/orders/:id/assign
 *
 * Assigns painter (single) and/or installers (many) on the order.
 *
 * A painter set on an order that is already painted (Ready for Installation
 * on) gets their painting pay right there, without sending the order back
 * to painting: Odoo does it in the write (indigo_paint_shops.py). The
 * answer says whether that pay exists now, so the panel can tell.
 *
 * Body: { painter_id?: number | null; installer_ids?: number[] }
 * Answer: { ok: true, painter_paid?: boolean }
 */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const s = await requireSession();
    const role = deriveRole(s.user.groups);
    if (!role.isManager && !role.isOffice && !s.user.isAdmin) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const { id: idStr } = await context.params;
    const orderId = Number(idStr);
    if (!Number.isFinite(orderId)) {
      return NextResponse.json({ error: "Invalid order id" }, { status: 400 });
    }

    const body = (await req.json()) as {
      painter_id?: number | null;
      installer_ids?: number[];
    };

    const vals: Record<string, unknown> = {};
    if ("painter_id" in body) {
      vals.painter_id = body.painter_id || false;
    }
    if (Array.isArray(body.installer_ids)) {
      // Odoo many2many command: replace with new set.
      vals.installer_ids = [[6, 0, body.installer_ids]];
    }

    if (!Object.keys(vals).length) {
      return NextResponse.json(
        { error: "Nothing to update" },
        { status: 400 },
      );
    }

    await call({
      session: s.session,
      model: "indigo.order",
      method: "write",
      args: [[orderId], vals],
      kwargs: {},
    });

    // Manual chatter so the assignment is visible in the timeline.
    await call({
      session: s.session,
      model: "indigo.order",
      method: "message_post",
      args: [[orderId]],
      kwargs: {
        body: "Painter / installer assignment updated from Next panel.",
        message_type: "comment",
      },
    }).catch(() => undefined);

    // Whether the order has its painting pay now (unknown if this role
    // can't read payouts: then the panel just says "saved").
    const painterPaid = "painter_id" in body && body.painter_id
      ? await call<number>({
          session: s.session,
          model: "indigo.payout.line",
          method: "search_count",
          args: [[
            ["order_id", "=", orderId],
            ["payout_id.contractor_type", "=", "painter"],
            ["payout_id.state", "!=", "cancel"],
          ]],
          kwargs: {},
        }).then((n) => n > 0).catch(() => undefined)
      : undefined;

    return NextResponse.json({ ok: true, painter_paid: painterPaid });
  } catch (e) {
    return odooErrorResponse(e);
  }
}

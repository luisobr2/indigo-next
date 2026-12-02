"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Brush, Truck, UserPlus, Save, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface Contractor {
  id: number;
  name: string;
  login: string;
}

interface ContractorsResponse {
  painters: Contractor[];
  installers: Contractor[];
}

interface AssignmentCardProps {
  orderId: number;
  /** Current painter — Odoo m2o tuple. */
  painter: { id: number; name: string } | null;
  /** Current installers — array of m2o tuples. */
  installers: Array<{ id: number; name: string }>;
  /** True if the viewer can edit (Manager/Office). */
  canEdit: boolean;
  /** The door is already painted (Ready for Installation on, not cancelled):
   *  a painter set now is paid right away, without going back to painting. */
  paintDone?: boolean;
}

export function AssignmentCard({
  orderId,
  painter,
  installers,
  canEdit,
  paintDone = false,
}: AssignmentCardProps) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draftPainterId, setDraftPainterId] = useState<number | null>(
    painter?.id ?? null,
  );
  const [draftInstallerIds, setDraftInstallerIds] = useState<number[]>(
    installers.map((i) => i.id),
  );

  // Prefetch as soon as the card mounts so the Select doesn't briefly show
  // raw numeric IDs while contractors load.
  const { data: contractors } = useQuery<ContractorsResponse>({
    queryKey: ["contractors"],
    queryFn: () => fetch("/api/contractors").then((r) => r.json()),
    staleTime: 5 * 60_000,
    enabled: canEdit,
  });

  function startEdit() {
    setDraftPainterId(painter?.id ?? null);
    setDraftInstallerIds(installers.map((i) => i.id));
    setEditing(true);
  }

  function cancel() {
    setEditing(false);
  }

  function submit(body: { painter_id?: number | null; installer_ids?: number[] }) {
    setBusy(true);
    // A painter newly set on a painted door: say whether their pay is in.
    const newPainter = paintDone && body.painter_id && body.painter_id !== painter?.id;
    const promise = fetch(`/api/orders/${orderId}/assign`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || "Failed");
        qc.invalidateQueries({ queryKey: ["order", String(orderId)] });
        qc.invalidateQueries({ queryKey: ["dashboard"] });
        // El pintor cambia la pintura estimada del costo.
        qc.invalidateQueries({ queryKey: ["order-cost"] });
        setEditing(false);
        if (!newPainter || j.painter_paid === undefined) return "Assignment saved";
        return j.painter_paid
          ? "Painter saved — their painting pay was added to Payments"
          : "Painter saved — their pay is generated once every piece has its SQF";
      })
      .finally(() => setBusy(false));

    toast.promise(promise, {
      loading: "Saving assignment...",
      success: (msg) => msg,
      error: (e) => (e instanceof Error ? e.message : "Failed"),
    });
  }

  function save() {
    submit({ painter_id: draftPainterId, installer_ids: draftInstallerIds });
  }

  const painters = contractors?.painters ?? [];
  const askPainter = paintDone && !painter && canEdit && !editing && painters.length > 0;

  function toggleInstaller(id: number) {
    setDraftInstallerIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  return (
    <div className="rounded-2xl border border-slate-100 bg-white p-5 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-slate-500">
          <UserPlus size={14} className="text-indigo-700" />
          Assigned contractors
        </div>
        {canEdit && !editing && (
          <Button variant="outline" size="xs" onClick={startEdit}>
            Edit
          </Button>
        )}
      </div>

      {!editing ? (
        <div className="space-y-3 text-sm">
          <div className="flex items-start gap-2">
            <Brush size={14} className="mt-0.5 shrink-0 text-orange-600" />
            <div className="min-w-0 flex-1">
              <div className="text-[10px] uppercase tracking-wide text-slate-400">
                Painter
              </div>
              {painter ? (
                <div className="font-semibold text-slate-800">{painter.name}</div>
              ) : (
                <div className="text-xs italic text-slate-400">
                  {paintDone
                    ? "Unassigned — nobody has been paid for the painting."
                    : "Unassigned — no payout will be generated."}
                </div>
              )}
            </div>
          </div>
          <div className="flex items-start gap-2">
            <Truck size={14} className="mt-0.5 shrink-0 text-emerald-600" />
            <div className="min-w-0 flex-1">
              <div className="text-[10px] uppercase tracking-wide text-slate-400">
                Installer(s)
              </div>
              {installers.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {installers.map((i) => (
                    <Badge
                      key={i.id}
                      variant="secondary"
                      className="bg-emerald-50 text-emerald-700"
                    >
                      {i.name}
                    </Badge>
                  ))}
                </div>
              ) : (
                <div className="text-xs italic text-slate-400">
                  Unassigned — no installer payout will be generated.
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-3 text-sm">
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Painter
            </label>
            <Select
              value={draftPainterId ? String(draftPainterId) : "none"}
              onValueChange={(v) =>
                setDraftPainterId(v === "none" ? null : Number(v))
              }
            >
              <SelectTrigger className="h-9 w-full">
                <SelectValue placeholder="Select painter" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">— Unassigned —</SelectItem>
                {contractors?.painters?.map((p) => (
                  <SelectItem key={p.id} value={String(p.id)}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
              Installer(s) — pick one or more
            </label>
            {(contractors?.installers ?? []).length === 0 ? (
              <p className="text-xs text-slate-400">Loading…</p>
            ) : (
              <ul className="space-y-1.5">
                {contractors?.installers?.map((i) => {
                  const checked = draftInstallerIds.includes(i.id);
                  return (
                    <li key={i.id}>
                      <label className="flex items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-1.5 transition hover:bg-slate-50">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleInstaller(i.id)}
                          className="rounded"
                        />
                        <span className="text-sm text-slate-800">{i.name}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="outline"
              size="sm"
              onClick={cancel}
              disabled={busy}
            >
              <X size={14} />
              Cancel
            </Button>
            <Button size="sm" onClick={save} disabled={busy}>
              <Save size={14} />
              Save
            </Button>
          </div>
        </div>
      )}

      {askPainter && (
        // Ambar 50/700/800 tienen su version oscura en globals.css; 100-300 y
        // 900 no, asi que en oscuro se usan los que si (titulo y botones con
        // dark:). Botones planos: el variant "outline" impone sus colores en
        // oscuro y los dejaba apagados.
        <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2.5 ring-1 ring-amber-200 dark:ring-amber-700/40">
          <p className="text-xs font-semibold text-amber-900 dark:text-amber-700">Who painted it?</p>
          <p className="mt-0.5 text-[11px] text-amber-800">
            This door is past painting without a painter. Pick who painted it and
            their pay is generated — the order stays where it is.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {painters.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={busy}
                onClick={() => submit({ painter_id: p.id })}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-300 bg-white px-2.5 text-xs font-medium text-amber-900 transition hover:bg-amber-100 disabled:opacity-50 dark:border-amber-700/50 dark:bg-transparent dark:text-amber-800 dark:hover:bg-amber-700/15"
              >
                <Brush size={12} />
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {!askPainter && (!painter || installers.length === 0) && !editing && canEdit && (
        <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-[11px] text-amber-800 ring-1 ring-amber-200">
          ⚠ The painter is paid when the door leaves Painting, or when the
          painter is set here after it. Installers are paid when it reaches
          Installed. Without an assignment, nobody is paid.
        </p>
      )}
    </div>
  );
}

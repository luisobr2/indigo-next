"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Settings,
  Save,
  Plus,
  Trash2,
  Factory,
  Brush,
  Wrench,
  ArrowRight,
  Tag,
  Layers,
  Building2,
  Users,
  AlertTriangle,
  Wand2,
  Mail,
  ScanLine,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { SETTINGS_TABS, tabFromLocation, type SettingsTab } from "@/lib/settings-tabs";
import { toast } from "sonner";
import { ErrorState } from "@/components/state-cards";
import { InvoicingSettings } from "@/components/billing/invoicing-settings";
import { QuickBooksSettings } from "@/components/billing/quickbooks-settings";
import { CostRatesSettings } from "@/components/costing/cost-rates-settings";
import { AnotaSettings } from "@/components/anota-settings";
import { OpenAiKeySettings } from "@/components/openai-key-settings";
import { BoardSkeleton } from "@/components/skeleton";
import { fetchJson } from "@/lib/fetch-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface RateRow {
  id: number;
  name: string;
  contractor_type: "painter" | "installer" | "digitizer" | "other";
  partner_id: [number, string] | false;
  rate: number;
  rate_unit: "sqf" | "piece";
  daily_minimum: number;
  bonus_amount: number;
  bonus_unit: "order" | "door";
  active: boolean;
  paint_shop?: "michel" | "indigo" | false | null;
}

interface ContractorOption {
  id: number;
  name: string;
}

interface Capacities {
  cnc: number;
  painting: number;
  install: number;
}

interface DraftRate {
  id?: number;
  _tempId?: number;
  _delete?: boolean;
  name: string;
  contractor_type: "painter" | "installer" | "digitizer" | "other";
  /** null = the fallback rule, used by anyone without one of their own. */
  partner_id: number | null;
  rate: number;
  rate_unit: "sqf" | "piece";
  daily_minimum: number;
  bonus_amount: number;
  bonus_unit: "order" | "door";
  active: boolean;
  /** Painters only: the painting stage this person paints in. */
  paint_shop?: "michel" | "indigo" | false | null;
}

interface SettingsData {
  capacities: Capacities;
  /** Automatic emails to the dealer at the four milestones. */
  notify: { client_on_stage: boolean };
  rates: RateRow[];
}

export default function SettingsPage() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<SettingsTab>("general");
  // La pestana sale del #hash (los enlaces viejos #quickbooks, #invoicing y
  // #cost-rates abren la suya) y de la vuelta de Intuit (?qbo=...).
  useEffect(() => {
    const sync = () => {
      const t = tabFromLocation(window.location.hash, window.location.search);
      if (t) setTab(t);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  function pickTab(t: SettingsTab) {
    setTab(t);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${t}`);
  }
  const { data, isLoading, error, refetch } = useQuery<SettingsData>({
    queryKey: ["settings"],
    queryFn: async () => {
      const r = await fetch("/api/settings");
      if (!r.ok) throw new Error("Failed to load settings");
      return r.json();
    },
  });

  // Who a rule can belong to. Non-blocking: if this fails the rest of the
  // page still works, the contractor picker just has nothing to offer.
  const { data: people } = useQuery<{
    painters: ContractorOption[];
    installers: ContractorOption[];
    painterCandidates?: ContractorOption[];
    designers?: ContractorOption[];
  }>({
    queryKey: ["contractors"],
    queryFn: async () => {
      const r = await fetch("/api/contractors");
      if (!r.ok) throw new Error("Failed to load contractors");
      return r.json();
    },
  });

  const [caps, setCaps] = useState<Capacities>({ cnc: 8, painting: 200, install: 5 });
  const [notifyOnStage, setNotifyOnStage] = useState(false);
  const [rates, setRates] = useState<DraftRate[]>([]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (data) {
      setCaps(data.capacities);
      setNotifyOnStage(!!data.notify?.client_on_stage);
      // Odoo hands many2ones back as [id, name]; the draft carries the bare id.
      setRates(
        data.rates.map((r) => ({
          ...r,
          partner_id: Array.isArray(r.partner_id) ? r.partner_id[0] : null,
        })),
      );
      setDirty(false);
    }
  }, [data]);

  function updateRate(idx: number, patch: Partial<DraftRate>) {
    setRates((prev) => {
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
    setDirty(true);
  }

  function addRate(type: "painter" | "installer" | "digitizer" | "other") {
    setRates((prev) => [
      ...prev,
      {
        _tempId: Math.max(0, ...prev.map((r) => r._tempId ?? 0)) + 1,
        name:
          type === "painter" ? "New painter" : type === "installer" ? "New installer" : type === "digitizer" ? "Choose who" : "New rate",
        contractor_type: type,
        partner_id: null,
        rate: type === "painter" ? 8 : type === "installer" ? 35 : type === "digitizer" ? 7.5 : 0,
        rate_unit: type === "painter" ? "sqf" : "piece",
        // A new installer rule starts with the shop's usual day floor rather
        // than 0 — forgetting to set it is how someone gets underpaid.
        daily_minimum: type === "installer" ? 150 : 0,
        bonus_amount: 0,
        bonus_unit: "order",
        active: true,
      },
    ]);
    setDirty(true);
  }

  function personName(r: DraftRate): string | undefined {
    if (r.partner_id == null) return undefined;
    const list =
      r.contractor_type === "painter"
        ? (people?.painterCandidates ?? people?.painters ?? [])
        : r.contractor_type === "installer"
          ? (people?.installers ?? [])
          : r.contractor_type === "digitizer"
            ? (people?.designers ?? [])
            : [];
    return list.find((p) => p.id === r.partner_id)?.name;
  }

  function deleteRate(idx: number) {
    const r = rates[idx];
    if (!r.id) {
      // newly added, just drop from UI
      setRates((prev) => prev.filter((_, i) => i !== idx));
    } else {
      updateRate(idx, { _delete: true });
    }
  }

  async function save() {
    // A painter line for one person has to say where they paint: without it
    // they're never offered on an order, and nothing else would tell you.
    const noShop = rates.filter(
      (r) => !r._delete && r.active && r.contractor_type === "painter" && r.partner_id != null && !r.paint_shop,
    );
    if (noShop.length) {
      const names = noShop.map((r) => personName(r) ?? r.name).join(", ");
      toast.error(`Choose where ${names} paint${noShop.length === 1 ? "s" : ""}: Michel or Indigo.`);
      return;
    }
    // Digitization is always one person's pay (there's no "everyone else").
    if (rates.some((r) => !r._delete && r.contractor_type === "digitizer" && r.partner_id == null)) {
      toast.error("Choose who each Digitization line is for.");
      return;
    }
    setSaving(true);
    const payload = {
      capacities: caps,
      notify: { client_on_stage: notifyOnStage },
      rates: rates.map((r) => ({
        id: r.id,
        _delete: r._delete,
        // A person's line carries that person's name, whatever was typed.
        name: personName(r) ?? r.name,
        contractor_type: r.contractor_type,
        partner_id: r.partner_id,
        rate: Number(r.rate) || 0,
        rate_unit: r.rate_unit,
        daily_minimum: Number(r.daily_minimum) || 0,
        bonus_amount: Number(r.bonus_amount) || 0,
        bonus_unit: r.bonus_unit,
        active: r.active,
        paint_shop: r.paint_shop || false,
      })),
    };
    const promise = fetch("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || "Failed");
        qc.setQueryData(["settings"], { capacities: j.capacities, notify: j.notify, rates: j.rates });
        qc.invalidateQueries({ queryKey: ["dashboard"] });
        // Pintores y tarifas: la pantalla Paint y los asistentes los leen de ahi.
        qc.invalidateQueries({ queryKey: ["contractors"] });
        qc.invalidateQueries({ queryKey: ["pay-rules"] });
        setDirty(false);
        return j;
      })
      .finally(() => setSaving(false));

    toast.promise(promise, {
      loading: "Saving...",
      success: "Settings saved",
      error: (e) => (e instanceof Error ? e.message : "Failed to save"),
    });
  }

  if (error) {
    return (
      <ErrorState
        title="Couldn't load settings"
        message={error instanceof Error ? error.message : "Unknown error"}
        onRetry={() => refetch()}
      />
    );
  }

  // Sin esto, mientras carga la lista de tarifas esta vacia y la pantalla
  // AFIRMA "No painters configured yet" -- que es falso y ademas invita a
  // crear duplicados de tarifas que ya existen.
  if (isLoading && !data) {
    return <BoardSkeleton kpis={3} rows={6} cols={4} rail={false} />;
  }

  const visibleRates = rates.map((r, i) => ({ r, i })).filter(({ r }) => !r._delete);
  const painters = visibleRates.filter(({ r }) => r.contractor_type === "painter");
  const installers = visibleRates.filter(({ r }) => r.contractor_type === "installer");
  const others = visibleRates.filter(({ r }) => r.contractor_type === "other");
  const digitizers = visibleRates.filter(({ r }) => r.contractor_type === "digitizer");

  return (
    <div className="mx-auto max-w-[1500px] space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Settings
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Capacities, pay rates, costs, invoicing and QuickBooks.
          </p>
        </div>
        {(tab === "general" || tab === "pay" || dirty) && (
          <Button
            type="button"
            size="lg"
            onClick={save}
            disabled={!dirty || saving || isLoading}
          >
            <Save size={14} />
            {saving ? "Saving..." : dirty ? "Save changes" : "Saved"}
          </Button>
        )}
      </header>

      <SettingsTabs tab={tab} onChange={pickTab} />

      {tab === "general" && (
        <div className="space-y-6">
          {/* ---------- Capacities ---------- */}
          <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Production capacity per day</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  These values drive the Dashboard capacity bars. Set realistic daily throughput
                  of CNC orders, painting SQF and installations.
                </p>
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <CapacityInput
                label="CNC capacity"
                icon={Factory}
                color="text-indigo-700"
                value={caps.cnc}
                unit="orders/day"
                onChange={(v) => { setCaps((c) => ({ ...c, cnc: v })); setDirty(true); }}
              />
              <CapacityInput
                label="Painting capacity"
                icon={Brush}
                color="text-orange-600"
                value={caps.painting}
                unit="SQF/day"
                onChange={(v) => { setCaps((c) => ({ ...c, painting: v })); setDirty(true); }}
              />
              <CapacityInput
                label="Installation capacity"
                icon={Wrench}
                color="text-emerald-600"
                value={caps.install}
                unit="orders/day"
                onChange={(v) => { setCaps((c) => ({ ...c, install: v })); setDirty(true); }}
              />
            </div>
          </section>

          {/* ---------- Avisos al dealer ---------- */}
          <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm">
            <div className="mb-4">
              <h2 className="text-base font-semibold text-slate-900">
                Automatic emails to the dealer
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                One automatic email to the dealer when an order reaches a
                milestone. One-off notices are still sent by hand from the{" "}
                <strong className="text-slate-700">Notify</strong> button on each
                order, whether this is on or off.
              </p>
            </div>
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-slate-100 bg-slate-50/60 p-4">
              <Checkbox
                checked={notifyOnStage}
                onCheckedChange={(v) => {
                  setNotifyOnStage(v === true);
                  setDirty(true);
                }}
                className="mt-0.5"
              />
              <span className="text-sm">
                <span className="flex items-center gap-1.5 font-medium text-slate-900">
                  <Mail size={14} className="text-indigo-600" />
                  Notify the dealer at milestones
                </span>
                <span className="mt-1 block text-xs text-slate-500">
                  Four of the thirteen stages:{" "}
                  <strong className="text-slate-700">CNC</strong> (in production),{" "}
                  <strong className="text-slate-700">Ready for Installation</strong>,{" "}
                  <strong className="text-slate-700">Installation Scheduled</strong> and{" "}
                  <strong className="text-slate-700">Installed</strong>. The other
                  nine are internal work and send nothing.
                </span>
                <span className="mt-1.5 block text-xs text-slate-500">
                  Goes to the dealer&apos;s email, not the homeowner&apos;s. Dealers with
                  no email get nothing and the order moves on regardless — set one
                  in Admin → Dealers.
                </span>
              </span>
            </label>
          </section>

          <AnotaSettings />

          <OpenAiKeySettings />

          {/* ---------- Admin shortcuts ---------- */}
          <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm">
            <h2 className="mb-4 text-base font-semibold text-slate-900">Admin shortcuts</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <ShortcutCard
                icon={Building2}
                title="Dealers & Catalog"
                description="Dealers, brands, door designs and codes."
                href="/catalog"
              />
              <ShortcutCard
                icon={Layers}
                title="Orders"
                description="Filter, search and inspect every active order."
                href="/orders"
              />
            </div>
          </section>

        </div>
      )}

      {tab === "pay" && (
        <div className="space-y-6">
          {/* ---------- Contractor rates ---------- */}
          <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Contractor rates</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Each rate drives the Painter Sheet totals and weekly installer settlement.
                </p>
              </div>
            </div>

            <RateGroup
              title="Painters"
              icon={Brush}
              color="text-orange-600"
              rates={painters}
              onUpdate={updateRate}
              onDelete={deleteRate}
              onAdd={() => addRate("painter")}
              people={people?.painterCandidates ?? people?.painters ?? []}
              showPaintShop
            />
            <RateGroup
              title="Installers"
              icon={Wrench}
              color="text-emerald-600"
              rates={installers}
              onUpdate={updateRate}
              onDelete={deleteRate}
              onAdd={() => addRate("installer")}
              people={people?.installers ?? []}
              showDayRule
            />
            <RateGroup
              title="Digitization after hours"
              icon={ScanLine}
              color="text-indigo-700"
              rates={digitizers}
              onUpdate={updateRate}
              onDelete={deleteRate}
              onAdd={() => addRate("digitizer")}
              people={people?.designers ?? []}
              personOnly
              hint="Paid per door when this person is chosen as the order's designer. Designers who digitize in office hours (Indigo, Elio) aren't paid extra: leave them out."
            />
            {(others.length > 0) && (
              <RateGroup
                title="Other"
                icon={Tag}
                color="text-slate-600"
                rates={others}
                onUpdate={updateRate}
                onDelete={deleteRate}
                onAdd={() => addRate("other")}
              />
            )}
            {others.length === 0 && (
              <div className="mt-4 flex justify-end">
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  onClick={() => addRate("other")}
                  className="text-slate-500 hover:text-slate-700"
                >
                  + Other contractor type
                </Button>
              </div>
            )}
          </section>

          {/* ---------- Orphan assignments ---------- */}
          <OrphanAssignmentCard />

        </div>
      )}

      {tab === "costs" && <CostRatesSettings />}
      {tab === "invoicing" && <InvoicingSettings />}
      {tab === "quickbooks" && <QuickBooksSettings />}
    </div>
  );
}

interface OrphansPayload {
  orphanPainters: Array<{ id: number; name: string }>;
  orphanInstallers: Array<{ id: number; name: string }>;
  defaults: {
    painter: { id: number; name: string } | null;
    installer: { id: number; name: string } | null;
  };
}

function OrphanAssignmentCard() {
  const qc = useQueryClient();
  const { data, refetch, isLoading } = useQuery<OrphansPayload>({
    queryKey: ["orphans"],
    queryFn: () => fetchJson<OrphansPayload>("/api/orders/auto-assign"),
    staleTime: 30_000,
  });

  const totalOrphans =
    (data?.orphanPainters.length ?? 0) + (data?.orphanInstallers.length ?? 0);

  async function fix() {
    const promise = fetch("/api/orders/auto-assign", { method: "POST" }).then(
      async (r) => {
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || "Failed");
        await refetch();
        qc.invalidateQueries({ queryKey: ["dashboard"] });
        qc.invalidateQueries({ queryKey: ["billing-summary"] });
        return j;
      },
    );
    toast.promise(promise, {
      loading: "Auto-assigning…",
      success: (j) =>
        `Updated ${j.painterUpdates} painter / ${j.installerUpdates} installer assignments`,
      error: (e) => (e instanceof Error ? e.message : "Failed"),
    });
  }

  return (
    <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Users size={16} className="text-amber-600" />
          <h2 className="text-base font-semibold text-slate-900">
            Orphan contractor assignments
          </h2>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={fix}
          disabled={isLoading || totalOrphans === 0}
        >
          <Wand2 size={14} />
          Auto-assign defaults
        </Button>
      </div>
      <p className="mb-4 text-xs text-slate-500">
        Orders in CNC or Painting – Michel need a painter assigned, and orders
        past Ready for Installation need at least one installer — otherwise
        the Odoo stage trigger generates no payout. This panel fills the gap
        with the first active contractor of each type. Doors already painted
        are left out: pick who painted each one on its order page.
      </p>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-orange-700">
            <Brush size={14} />
            Painter
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900 tabular-nums">
              {data?.orphanPainters.length ?? "…"}
            </span>
            <span className="text-xs text-slate-500">orphan orders</span>
          </div>
          {data?.defaults.painter ? (
            <p className="mt-2 text-[11px] text-slate-500">
              Default: <strong>{data.defaults.painter.name}</strong>
            </p>
          ) : (
            <p className="mt-2 text-[11px] text-rose-700">
              <AlertTriangle size={10} className="inline" /> No active painter
              configured.
            </p>
          )}
        </div>
        <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-emerald-700">
            <Wrench size={14} />
            Installer
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-slate-900 tabular-nums">
              {data?.orphanInstallers.length ?? "…"}
            </span>
            <span className="text-xs text-slate-500">orphan orders</span>
          </div>
          {data?.defaults.installer ? (
            <p className="mt-2 text-[11px] text-slate-500">
              Default: <strong>{data.defaults.installer.name}</strong>
            </p>
          ) : (
            <p className="mt-2 text-[11px] text-rose-700">
              <AlertTriangle size={10} className="inline" /> No active installer
              configured.
            </p>
          )}
        </div>
      </div>

      {totalOrphans === 0 && !isLoading && (
        <p className="mt-3 text-center text-xs text-emerald-700">
          ✓ All orders past CNC have contractor assignments.
        </p>
      )}
    </section>
  );
}

function CapacityInput({
  label,
  icon: Icon,
  color,
  value,
  unit,
  onChange,
}: {
  label: string;
  icon: typeof Settings;
  color: string;
  value: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="rounded-xl border border-slate-100 bg-slate-50/50 p-4">
      <Label className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
        <Icon size={14} className={color} />
        {label}
      </Label>
      <div className="mt-3 flex items-baseline gap-2">
        <Input
          type="number"
          min={0}
          step={1}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="w-20 text-2xl font-bold text-slate-900"
        />
        <span className="text-xs text-slate-500">{unit}</span>
      </div>
    </div>
  );
}

function RateGroup({
  title,
  icon: Icon,
  color,
  rates,
  onUpdate,
  onDelete,
  onAdd,
  people = [],
  showDayRule = false,
  showPaintShop = false,
  personOnly = false,
  hint,
}: {
  title: string;
  icon: typeof Settings;
  color: string;
  rates: Array<{ r: DraftRate; i: number }>;
  onUpdate: (idx: number, patch: Partial<DraftRate>) => void;
  onDelete: (idx: number) => void;
  onAdd: () => void;
  /** Contractors a rule can be pinned to. Empty = only a fallback rule. */
  people?: ContractorOption[];
  /** Installers are paid by the DAY, so their rules carry a floor and a
   *  travel bonus. Painters are still paid straight per SQF. */
  showDayRule?: boolean;
  /** Painters: the shop each person paints in (Michel or Indigo). A painter
   *  with a shop is one of the painters offered on an order. */
  showPaintShop?: boolean;
  /** Every line is one person's, always per piece: no "Everyone else" and no unit choice. */
  personOnly?: boolean;
  hint?: string;
}) {
  return (
    <div className="mt-6 first:mt-0">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800">
          <Icon size={16} className={color} />
          {title}
        </h3>
        <Button type="button" variant="outline" size="xs" onClick={onAdd}>
          <Plus size={12} />
          Add
        </Button>
      </div>
      {hint && <p className="mb-2 text-xs text-slate-500">{hint}</p>}
      {showPaintShop && !rates.some(({ r }) => r.partner_id != null && r.paint_shop) && (
        <p className="mb-2 rounded-lg border border-amber-700/30 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Painting has two stages, Michel and Indigo. Add one line per painter: <b>Add</b>, pick the
          person instead of &ldquo;Everyone else&rdquo;, set their rate, and choose <b>Paints at Michel</b> or{" "}
          <b>Paints at Indigo</b>. Only painters set up this way can be chosen on an order.
        </p>
      )}
      {rates.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50/30 px-3 py-4 text-center text-xs text-slate-400">
          No {title.toLowerCase()} configured yet.
        </p>
      ) : (
        <ul className="space-y-2">
          {rates.map(({ r, i }) => (
            <li
              key={r.id ?? `tmp-${r._tempId}`}
              className={`flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 ${!r.active ? "opacity-50" : ""}`}
            >
              {/* A line for one person is named after that person, so the
                  name can't say one thing and the person picker another.
                  Only the "Everyone else" line takes a free name. */}
              <Input
                value={r.partner_id != null ? (people.find((p) => p.id === r.partner_id)?.name ?? r.name) : r.name}
                onChange={(e) => onUpdate(i, { name: e.target.value })}
                readOnly={r.partner_id != null}
                title={r.partner_id != null ? "Named after the person chosen on the right" : undefined}
                placeholder="Name"
                className="min-w-0 basis-full border-0 bg-transparent text-sm font-medium text-slate-800 shadow-none focus-visible:ring-0 sm:basis-auto sm:flex-1"
              />
              <span className="hidden text-slate-400 sm:inline">·</span>
              <span className="text-xs text-slate-500">$</span>
              <Input
                type="number"
                value={r.rate}
                step={0.5}
                onChange={(e) => onUpdate(i, { rate: Number(e.target.value) })}
                className="w-20 tabular-nums"
              />
              <span className="text-xs text-slate-500">per</span>
              {personOnly ? (
                <span className="text-xs text-slate-700">door</span>
              ) : (
              <Select
                value={r.rate_unit}
                onValueChange={(v) => onUpdate(i, { rate_unit: v as "sqf" | "piece" })}
              >
                <SelectTrigger className="h-8 w-auto text-xs">
                  <SelectValue>{r.rate_unit === "sqf" ? "SQF" : "piece"}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sqf">SQF</SelectItem>
                  <SelectItem value="piece">piece</SelectItem>
                </SelectContent>
              </Select>
              )}
              {showDayRule && (
                <>
                  <span className="text-slate-300">|</span>
                  <span
                    className="text-xs text-slate-500"
                    title="Never pay less than this for a day with work. With the per-piece rate at 0, this IS the day rate."
                  >
                    min/day $
                  </span>
                  <Input
                    type="number"
                    value={r.daily_minimum}
                    step={5}
                    onChange={(e) =>
                      onUpdate(i, { daily_minimum: Number(e.target.value) })
                    }
                    className="w-20 tabular-nums"
                  />
                  <span
                    className="text-xs text-slate-500"
                    title="Added on top of the minimum — travel money (gas, tolls)."
                  >
                    + bonus $
                  </span>
                  <Input
                    type="number"
                    value={r.bonus_amount}
                    step={1}
                    onChange={(e) =>
                      onUpdate(i, { bonus_amount: Number(e.target.value) })
                    }
                    className="w-16 tabular-nums"
                  />
                  <Select
                    value={r.bonus_unit}
                    onValueChange={(v) =>
                      onUpdate(i, { bonus_unit: v as "order" | "door" })
                    }
                  >
                    <SelectTrigger className="h-8 w-auto text-xs">
                      <SelectValue>{r.bonus_unit === "door" ? "per door" : "per install"}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="order">per install</SelectItem>
                      <SelectItem value="door">per door</SelectItem>
                    </SelectContent>
                  </Select>
                </>
              )}
              {people.length > 0 && (
                <>
                  <span className="text-slate-300">|</span>
                  <Select
                    value={r.partner_id == null ? "__default__" : String(r.partner_id)}
                    onValueChange={(v) => {
                      const person = v === "__default__" ? null : people.find((p) => p.id === Number(v));
                      onUpdate(i, {
                        partner_id: person ? person.id : null,
                        // The line takes the person's name; back to "Everyone
                        // else", it becomes the standard rate again.
                        name: person ? person.name : "Standard rate",
                      });
                    }}
                  >
                    <SelectTrigger
                      className={`h-8 w-auto text-xs ${personOnly && r.partner_id == null ? "border-amber-700/40 text-amber-700" : ""}`}
                      aria-label="Person"
                    >
                      <SelectValue>
                        {r.partner_id == null
                          ? personOnly
                            ? "Choose who"
                            : "Everyone else"
                          : (people.find((p) => p.id === r.partner_id)?.name ?? `Contact #${r.partner_id}`)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {!personOnly && <SelectItem value="__default__">Everyone else</SelectItem>}
                      {people.map((p) => (
                        <SelectItem key={p.id} value={String(p.id)}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </>
              )}
              {showPaintShop && r.partner_id != null && (
                <>
                  <span className="text-slate-300">|</span>
                  <Select
                    value={r.paint_shop || ""}
                    onValueChange={(v) => onUpdate(i, { paint_shop: v as "michel" | "indigo" })}
                  >
                    <SelectTrigger
                      className={`h-8 w-auto text-xs ${r.paint_shop ? "" : "border-amber-700/40 text-amber-700"}`}
                      aria-label="Paints at"
                      title={r.paint_shop ? undefined : "Without a shop this person isn't offered as a painter on orders."}
                    >
                      <SelectValue>
                        {r.paint_shop === "michel"
                          ? "Paints at Michel"
                          : r.paint_shop === "indigo"
                            ? "Paints at Indigo"
                            : "Where do they paint?"}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="michel">Paints at Michel</SelectItem>
                      <SelectItem value="indigo">Paints at Indigo</SelectItem>
                    </SelectContent>
                  </Select>
                </>
              )}
              <label className="ml-2 flex items-center gap-1.5 text-xs text-slate-500">
                <Checkbox
                  checked={r.active}
                  onCheckedChange={(v) => onUpdate(i, { active: !!v })}
                />
                Active
              </label>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => onDelete(i)}
                aria-label="Delete"
                className="text-slate-400 hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 size={14} />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ShortcutCard({
  icon: Icon,
  title,
  description,
  href,
}: {
  icon: typeof Settings;
  title: string;
  description: string;
  href: string;
}) {
  return (
    <Link
      href={href}
      className="group flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 transition hover:border-indigo-300 hover:bg-indigo-50/30"
    >
      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-indigo-50 text-indigo-700">
        <Icon size={18} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-slate-900">{title}</div>
        <div className="truncate text-xs text-slate-500">{description}</div>
      </div>
      <ArrowRight size={14} className="text-slate-400 group-hover:text-indigo-600" />
    </Link>
  );
}

function SettingsTabs({ tab, onChange }: { tab: SettingsTab; onChange: (t: SettingsTab) => void }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <div role="tablist" aria-label="Settings sections" className="flex min-w-max gap-1 border-b border-slate-200">
        {SETTINGS_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`settings-tab-${t.key}`}
            aria-selected={tab === t.key}
            onClick={() => onChange(t.key)}
            className={`-mb-px border-b-2 px-4 py-2.5 text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-indigo-600 ${
              tab === t.key
                ? "border-indigo-700 text-indigo-700"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
    </div>
  );
}

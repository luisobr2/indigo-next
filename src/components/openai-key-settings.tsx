"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { toast } from "sonner";
import { fetchJson } from "@/lib/fetch-json";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { OpenAiKeyStatus } from "@/app/api/openai-key/route";

/**
 * Settings → General → AI photos. The OpenAI key used by "Enhance with AI" in
 * the catalog. It is stored in Odoo and never shown again: only whether it is
 * set and its last 4 characters.
 */
export function OpenAiKeySettings() {
  const qc = useQueryClient();
  const q = useQuery<{ data: OpenAiKeyStatus }>({
    queryKey: ["openai-key"],
    queryFn: () => fetchJson("/api/openai-key"),
    retry: 1,
  });
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const status = q.data?.data;

  if (q.isError) {
    // 403 = this person can't manage it: show nothing, like the other cards.
    const st = (q.error as Error & { status?: number })?.status;
    if (st === 403) return null;
  }
  if (!status && !q.isError) return null;

  async function put(apiKey: string) {
    setBusy(true);
    try {
      await fetchJson("/api/openai-key", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey }),
      });
      setKey("");
      qc.invalidateQueries({ queryKey: ["openai-key"] });
      toast.success(apiKey ? "OpenAI key saved." : "OpenAI key removed. Enhance with AI is off.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const k = key.trim();
    if (!/^sk-[A-Za-z0-9_-]{20,300}$/.test(k)) {
      toast.error("The OpenAI key starts with sk- followed by letters and numbers.");
      return;
    }
    void put(k);
  }

  return (
    <section className="rounded-2xl border border-slate-100 bg-white p-6 shadow-sm" aria-labelledby="openai-title">
      <div className="mb-4 max-w-2xl">
        <h2 id="openai-title" className="flex items-center gap-2 text-base font-semibold text-slate-900">
          <Sparkles size={16} className="text-indigo-700" /> AI photos
        </h2>
        <p className="mt-0.5 text-xs text-slate-500">
          Turns on <strong className="text-slate-700">Enhance with AI</strong> on catalog photos (OpenAI GPT Image
          2.6, maximum quality). Each photo is billed to this OpenAI account. The key is kept on the server and is
          never shown again.
        </p>
      </div>
      {q.isError ? (
        <p className="text-sm text-rose-700">
          Couldn&apos;t load this setting.{" "}
          <button type="button" onClick={() => q.refetch()} className="font-semibold underline">
            Try again
          </button>
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-xl border border-slate-100 bg-slate-50/60 p-4 text-sm">
            {status?.configured ? (
              <>
                <span className="font-medium text-slate-900">Key saved</span>
                <span className="mt-1 block font-mono text-xs text-slate-500">sk-…{status.last4}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (confirm("Remove the OpenAI key? Enhance with AI stops working until a new key is added.")) {
                      void put("");
                    }
                  }}
                  className="mt-2 text-xs font-semibold text-rose-700 hover:underline disabled:opacity-50"
                >
                  Remove key
                </button>
              </>
            ) : (
              <>
                <span className="font-medium text-slate-900">No key yet</span>
                <span className="mt-1 block text-xs text-slate-500">Enhance with AI asks for one until it is added.</span>
              </>
            )}
          </div>
          <label htmlFor="openai-key" className="block text-xs text-slate-600">
            {status?.configured ? "Replace the key" : "OpenAI API key"}
            <div className="mt-1 flex gap-2">
              <Input
                id="openai-key"
                type="password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="sk-…"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
              <Button type="button" onClick={save} disabled={busy || !key.trim()}>
                {busy ? "Saving…" : "Save"}
              </Button>
            </div>
            <span className="mt-1 block text-slate-400">In OpenAI: API keys → Create new secret key.</span>
          </label>
        </div>
      )}
    </section>
  );
}

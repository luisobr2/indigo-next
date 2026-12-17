/**
 * MCP tools over the Indigo panel's Odoo data: seven read-only tools (the six
 * from Fase 1 plus list_people, added once assign_order's name-to-id gap
 * became a real usability blocker) plus five reversible write tools
 * (Fase 2) — advance_order, assign_order, schedule_install, hold_order,
 * add_note.
 *
 * The invoice tools (read, create, change, delete, issue, void, record a
 * payment) live in ./invoices.ts and are appended to TOOL_DEFS below; the
 * preview -> confirm plumbing they share with these lives in ./write.ts.
 *
 * Every Odoo call runs through `rpcExecuteKw(id.uid, id.apiKey, ...)` —
 * Odoo's external API (see src/lib/odoo/rpc.ts) — so it executes as the
 * real logged-in person and Odoo's own ACLs / record rules apply, same
 * as every BFF route under src/app/api (those go through the session-cookie
 * transport in src/lib/odoo/client.ts instead; MCP tokens are API keys,
 * which only the external API accepts).
 *
 * Field names and domains below are copied verbatim from the panel
 * routes that already query/write these models (see comments per tool) —
 * never invented, so a tool call can't 500 on an Odoo "Invalid field".
 *
 * Every write tool follows the SAME preview -> confirm handshake, built on
 * top of ./confirm.ts's argument-bound HMAC tokens: called without
 * `confirm`, it only reads Odoo state and returns a Spanish description of
 * what would change (zero writes); called again with the `confirm` token
 * that call returned, it executes. See runWriteTool() below for the shared
 * plumbing and docs/superpowers/specs/2026-08-14-mcp-ai-control-design.md's
 * "Guardrails" section for why this exists (it's binding, not advisory).
 *
 * Two write-tool-specific guardrails worth calling out up front, because
 * they only became visible by reading the Odoo module directly (see
 * c:/Trabajo/odoo-indigo/addons/indigo_decors/security/ir.model.access.csv
 * and indigo_role_rules.xml, read-only, never modified from here):
 *
 *  - advance_order drives four Odoo stage wizards plus one direct
 *    indigo.order method call — indigo.order.action_send_to_designer() for
 *    'digitalization_done', since Majela's 2026-08-15 request removed
 *    per-line SQF entry from Digitalization and deleted the wizard that
 *    used to live there (indigo.sqf.entry.wizard). It never drives the
 *    sixth, money-moving wizard (indigo.invoiced.paid.wizard — see
 *    ADVANCE_OUTCOMES below). Both the wizards and action_send_to_designer
 *    enforce their own role check server-side (`_indigo_require_groups` in
 *    the addon's wizards/indigo_stage_wizards.py,
 *    `_indigo_assert_can_send_to_designer` in models/indigo_order.py). A
 *    caller whose role doesn't match gets a genuine Odoo AccessError, which
 *    this file maps to PERMISO_DENEGADO naming the action attempted (see
 *    withActionAccessError).
 *  - assign_order / schedule_install / hold_order / add_note do NOT go
 *    through a wizard — they write indigo.order fields directly, exactly
 *    like the panel routes they mirror (src/app/api/orders/[id]/{assign,
 *    schedule,hold,note}/route.ts). Odoo's own ir.model.access.csv grants
 *    write=1 on indigo.order to `group_indigo_user` — the base group every
 *    internal role implies — with NO field-level restriction, so Odoo's ACL
 *    alone would let a painter's API key reassign painters or release a
 *    hold. The office/manager-only gate on those four actions exists ONLY
 *    in the panel's route handlers today; requireOfficeRole() below is that
 *    same gate, reimplemented here so an MCP caller can't bypass it by
 *    skipping the panel — this is exactly the "invariants live in the
 *    panel, not in Odoo" problem the design doc's "Por qué NO hablarle a
 *    Odoo directo" section warns about, encountered firsthand.
 */
import { isInternalUser, type McpIdentity } from "./token.ts";
// Type-only, so it is erased at compile time and never becomes a
// runtime import the test runner would have to resolve. The VALUE
// still comes from getDeriveRole() below, like everywhere else here.
import type * as OdooTypes from "../odoo/types.ts";
import { shopDateString } from "../shop-time.ts";
import { isPaintDone } from "../stages.ts";
// Also re-exported below — a bare `export ... from` does not bind these
// locally, and this module raises them on nearly every path.
import { McpToolError, mcpError, toMcpToolError } from "./errors.ts";
import { QUERY_MODELS, planQuery, formatQueryRow, formatGroupRow } from "./query.ts";
import { CONFIRM_SCHEMA_PROPERTY, requireOfficeRole, runWriteTool, type WritePlan } from "./write.ts";
import { PHOTO_TOOLS, PHOTO_NAMES, runPhotoTool } from "./catalog-photos.ts";
import { INVOICE_TOOL_DEFS, INVOICE_TOOL_NAMES, runInvoiceTool } from "./invoices.ts";

// Lazy import so this module can be loaded (and its pure exports tested)
// in a plain `node --test` environment that doesn't resolve the `@/`
// path alias. Same trick as token.ts's getRpc().
async function getRpc() {
  const { rpcExecuteKw } = await import("@/lib/odoo/rpc");
  return rpcExecuteKw;
}

// Same lazy-import trick, for the one non-Odoo `@/`-aliased dependency the
// write tools need: the exact same role derivation the panel routes use
// (src/lib/odoo/types.ts's deriveRole), so requireOfficeRole() below can't
// silently drift from what "office or manager" means anywhere else in the
// app. That module has no Node imports of its own (see its file doc
// comment) — only the `@/` alias itself is the obstacle under plain
// `node --test`.
async function getDeriveRole() {
  const { deriveRole } = await import("@/lib/odoo/types");
  return deriveRole;
}

// ---------------------------------------------------------------------
// Shared shaping helpers (pure — no I/O)
// ---------------------------------------------------------------------

/** Odoo many2one fields arrive as `[id, "Label"]` or `false`. */
function m2oLabel(value: unknown): string | null {
  return Array.isArray(value) ? ((value[1] as string) ?? null) : null;
}

/** Odoo uses `false` for every empty scalar field; MCP callers want `null`. */
function emptyToNull<T>(value: T | false | undefined | null): T | null {
  return value === false || value === undefined || value === null ? null : value;
}

export interface FormattedOrder {
  id: number;
  order: string;
  client: string;
  address: string | null;
  stage: string | null;
  dealer: string | null;
  installation_date: string | null;
  // Que clase de desplazamiento pide la orden y para cuando. Se devuelven
  // ADEMAS de installation_date, no en su lugar: una orden a medir tiene
  // visita pero no fecha de instalacion, y quitar el campo viejo romperia a
  // cualquiera que ya lo lea.
  visit_type: "measure" | "install" | null;
  visit_date: string | null;
  doors: number;
}

/**
 * Shapes one `indigo.order` search_read row into the compact form every
 * list-style tool returns. Field names match ORDER_FIELDS_BASE in
 * src/app/api/orders/route.ts and src/app/api/orders/[id]/route.ts.
 */
export function formatOrder(row: Record<string, unknown>): FormattedOrder {
  return {
    id: row.id as number,
    order: row.name as string,
    client: row.client_name as string,
    address: emptyToNull(row.client_address as string | false),
    stage: m2oLabel(row.stage_id),
    dealer: m2oLabel(row.dealer_id),
    installation_date: emptyToNull(row.installation_date as string | false),
    visit_type: emptyToNull(row.visit_type as "measure" | "install" | false),
    visit_date: emptyToNull(row.visit_date as string | false),
    doors: row.door_count as number,
  };
}

interface FormattedOrderLine {
  id: number;
  design: string | null;
  door_type: string | null;
  color: string | null;
  width: number | null;
  height: number | null;
  qty: number | null;
  parts: number | null;
  sqf: number | null;
}

/**
 * Shapes one `indigo.order.line` row. Field names match LINE_FIELDS_BASE
 * in src/app/api/orders/[id]/route.ts.
 */
function formatOrderLine(row: Record<string, unknown>): FormattedOrderLine {
  return {
    id: row.id as number,
    design: m2oLabel(row.design_id),
    door_type: emptyToNull(row.door_type as string | false),
    color: emptyToNull(row.color as string | false),
    width: emptyToNull(row.width as number | false),
    height: emptyToNull(row.height as number | false),
    qty: emptyToNull(row.qty as number | false),
    parts: emptyToNull(row.parts_count as number | false),
    sqf: emptyToNull(row.sqf as number | false),
  };
}

// ---------------------------------------------------------------------
// Limit/offset clamps — the blast-radius cap. Never trust the caller's
// number.
// ---------------------------------------------------------------------

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

/** today_board's cap is its own: the active working set is bounded (this
 *  shop runs ~20-40 doors at a time), so 500 comfortably covers "everything
 *  on the board" without the tool's blast radius growing unbounded. It is
 *  both the default and the ceiling — there's no smaller "first page" that
 *  makes sense for a tool whose whole point is "show me all of it". */
const TODAY_BOARD_LIMIT = 500;

function clampLimitTo(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const n = Math.floor(raw);
  if (n < 1) return fallback;
  return Math.min(n, max);
}

export function clampLimit(raw: unknown): number {
  return clampLimitTo(raw, DEFAULT_LIMIT, MAX_LIMIT);
}

function clampOffset(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  const n = Math.floor(raw);
  return n < 0 ? 0 : n;
}

const LIMIT_SCHEMA_PROPERTY = {
  type: "number",
  description:
    "Maximum number of records to return. Defaults to 25. Capped at 100 server-side no matter what is requested. The result's `total` and `truncated` tell you if more exist — page through them with `offset` rather than raising this.",
};

const OFFSET_SCHEMA_PROPERTY = {
  type: "number",
  description:
    "How many matching records to skip before returning results — use with `limit` to page past the 100-record cap when `truncated` was true. Defaults to 0.",
};

const TODAY_BOARD_LIMIT_SCHEMA_PROPERTY = {
  type: "number",
  description:
    "Maximum number of orders to consider across all active stages. Defaults to and is capped at 500 — the active working set is normally far smaller than that, so you should rarely need to lower it. The result's `total` and `truncated` tell you if the board actually had more than this.",
};

// ---------------------------------------------------------------------
// Error contract — every failure a tool raises reaches the agent as
// actionable Spanish text prefixed with a stable "[CODIGO] mensaje", so
// the agent can branch on the code (retry vs. ask the user vs. give up)
// without parsing prose or guessing what language Odoo happened to answer
// in. Never forwards an Odoo traceback — rpc.ts already only ever throws
// `error.data.message` (never `.debug`), and that property is preserved
// here.
// ---------------------------------------------------------------------

// Defined in ./errors.ts so query.ts can raise contract-shaped errors
// without importing tools.ts back (cycle). Re-exported here because this
// has always been their public home.
export { McpToolError, mcpError, toMcpToolError };

// The preview -> confirm plumbing lives in ./write.ts (shared with the
// invoice tools in ./invoices.ts); runWriteTool is re-exported because this
// has always been its public home.
export { runWriteTool };

// ---------------------------------------------------------------------
// Write-tool infrastructure — shared by all five reversible write tools
// (advance_order, assign_order, schedule_install, hold_order, add_note).
// Nothing above this point writes anything; everything below it exists
// specifically to gate writes behind the preview -> confirm handshake.
// ---------------------------------------------------------------------


/**
 * One order per write-tool call, always. Stricter than `Number(args.id)`
 * (used by the read-only get_order) on purpose: get_order returning null
 * for a garbage id is harmless, but a write tool accepting something
 * Number()-coercible-but-not-actually-a-number (e.g. an array like `[5]`,
 * which `Number([5])` silently accepts as `5`) would blur the "one order,
 * never bulk" blast-radius guarantee at the type-check level, before any
 * business logic even runs.
 */
function requireOrderId(args: Record<string, unknown>, toolName: string): number {
  const raw = args.order_id;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw mcpError("ENTRADA_INVALIDA", `${toolName} requiere un 'order_id' numérico de una sola orden.`);
  }
  return raw;
}



/**
 * Runs an Odoo write behind a Spanish, action-naming PERMISO_DENEGADO on
 * AccessError, instead of the generic ("no tienes permiso para VER estos
 * datos") mapping toMcpToolError gives every other AccessError in this
 * file. Only advance_order needs this: its writes go through an Odoo
 * wizard that enforces its OWN role check server-side (see this file's top
 * doc comment) — a caller can genuinely be rejected there even after
 * passing every check this file itself makes. The other four write tools
 * never hit Odoo's ACL this way; they're stopped earlier by
 * requireOfficeRole() before any RPC happens.
 */
async function withActionAccessError<T>(action: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Error && e.name === "OdooRpcError") {
      const err = e as Error & { errorName?: string };
      if (err.errorName === "odoo.exceptions.AccessError") {
        throw mcpError(
          "PERMISO_DENEGADO",
          `No tienes permiso en Odoo para ${action}. Pídele a alguien con el rol de esa etapa (o de oficina/gerencia) que lo haga.`,
        );
      }
    }
    throw e;
  }
}

// ---------------------------------------------------------------------
// Tool definitions (JSON Schema) — what the calling model reads to
// decide which tool to use and how to call it.
// ---------------------------------------------------------------------

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: boolean;
  };
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "today_board",
    title: "Today's production board",
    description:
      "Shows orders currently in an active production stage (excludes Invoiced/Paid and Closed), grouped by stage in pipeline order, up to 500 orders across all active stages (the working set is normally far smaller than that ceiling). Use this to answer 'what's on the board right now' questions like '¿qué hay para pintar hoy?' or 'what's in CNC today' without paging through the full order list. Returns one group per stage that has work in it, each with the matching orders (client, dealer, door count, install date, and `visit_type`/`visit_date` — 'measure' or 'install' when the order needs someone to drive to the client's address, so a pending measurement shows up on the board instead of being invisible), plus `shown`/`total`/`truncated` — check `truncated` before treating the result as complete; if true, narrow with find_orders (stage or dealer filter) instead.",
    inputSchema: {
      type: "object",
      properties: {
        limit: TODAY_BOARD_LIMIT_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "find_orders",
    title: "Find orders",
    description:
      "Searches orders by free text (matches order number, client name or dealer reference, case-insensitive partial match) and/or an exact stage code or dealer id. Use this when the user names a customer, an order number like 'IO-0007', a dealer reference, or wants orders in a specific stage — e.g. 'find Perez's order' or 'Lock Tight orders in painting'. Returns the most recently created matches first, wrapped as `{ items, total, truncated }` — up to 100 per call; page with `offset` (or narrow the search) when `truncated` is true rather than assuming `items` is everything. Use list_stages or list_dealers first if you need the exact code/id.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description:
            "Free text to match against order number, client name or dealer reference (ilike, case-insensitive, partial).",
        },
        stage: {
          type: "string",
          description:
            "Exact stage code to filter by (e.g. 'painting', 'cnc'). Get valid codes from list_stages — do not guess one.",
        },
        dealer_id: {
          type: "number",
          description: "Numeric dealer id to filter by. Get it from list_dealers — do not guess one.",
        },
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_order",
    title: "Get order detail",
    description:
      "Retrieves full detail for a single order by its numeric id: client contact info, dealer, stage, payment state, totals, and every door/line item (design code, color, dimensions, quantity, SQF). Use this once you already have an order id, e.g. from find_orders or today_board, and need the complete picture rather than the list summary. Returns null if the order doesn't exist or isn't visible to this user (never throws for a missing/invisible id — a numerically invalid id is the only case that throws).",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "number",
          description: "The numeric indigo.order id, e.g. from a find_orders or today_board result.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_stages",
    title: "List production stages",
    description:
      "Lists the production pipeline stages (New Order through Closed) in their configured order, each with its numeric id, display name and short code (e.g. 'painting', 'cnc'). Stage codes are configurable per deployment, so call this before filtering by stage anywhere else instead of guessing a code — it's the ground truth for what stages actually exist right now. Wrapped as `{ items, total, truncated }`; there are normally well under 100 stages, but check `truncated` rather than assuming.",
    inputSchema: {
      type: "object",
      properties: {
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_dealers",
    title: "List dealers",
    description:
      "Lists the dealer companies that place orders with the shop (e.g. Lock Tight, Web Indigo, USA Windows), with their id, contact info and default price per SQF. Dealers are created dynamically, so call this before filtering orders by dealer or when the user names a dealer you don't recognize — never invent a dealer name or id. Wrapped as `{ items, total, truncated }`; page with `offset` if `truncated` is true.",
    inputSchema: {
      type: "object",
      properties: {
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_designs",
    title: "List catalog designs",
    description:
      "Lists catalog design codes (e.g. 'ID07-SD-W', 'TD-DD-B12') with name, door type and description, optionally filtered by text matching the code or name. Call this before referencing a design code you're not certain exists, or to help find the code for a design the user is describing — design codes are catalog data, not something to guess. Wrapped as `{ items, total, truncated }` — the catalog can exceed the 100-per-call cap, so a design missing from `items` is NOT proof it doesn't exist: check `truncated` and page with `offset` (or narrow with `q`) before telling the user a code is invalid.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description: "Optional free text to match against design code or name (ilike, case-insensitive, partial).",
        },
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_people",
    title: "List internal staff",
    description:
      "Looks up internal Indigo staff by name and returns, per match, the numeric id — a res.partner id, exactly what assign_order's painter_id / installer_ids / clear_painter expect — their name, and their Indigo role(s) in plain terms (Manager, Office, Designer, CNC, Painter, Installer; a person can hold more than one). ALWAYS call this BEFORE assign_order to turn a name like 'Javier' into an id — never guess or invent one. Staff only: dealers and customers never show up here, no matter what they're named. If more than one plausible match comes back — there are, for example, two people named Javier in this deployment — do NOT pick one yourself: show the candidates (name + role) to the human and ask which one they mean. That disambiguation is the entire reason this tool reports roles. Wrapped as `{ items, total, truncated }`; narrow with `q` or page with `offset` if `truncated` is true.",
    inputSchema: {
      type: "object",
      properties: {
        q: {
          type: "string",
          description: "Optional free text to match against the person's name (ilike, case-insensitive, partial).",
        },
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      additionalProperties: false,
    },
  },

  {
    name: "query_data",
    title: "Ad-hoc data query",
    description:
      "Read-only structured query over the Indigo data, for questions the purpose-built tools don't answer — counts, group-bys, date ranges and sums. TRY THE OTHER TOOLS FIRST: today_board, find_orders and get_order are shaped around the shop's daily questions and are easier to get right; reach for this one for analysis ('cuántas órdenes por dealer pasaron por pintura en julio', '¿cuánto se le debe a cada instalador?', 'órdenes instaladas sin facturar'). Runs through Odoo as YOU, so you only ever see what your own Odoo permissions allow, and it can never write. Two modes: without `group_by` it returns matching records (`items`, plus `total`/`truncated` for paging with `offset`); with `group_by` it returns one bucket per distinct value, each carrying `count` and any `aggregate` you asked for. Many2one fields (dealer_id, stage_id, contractor_id…) come back as {id, name} and are filtered BY ID — resolve names to ids with list_stages / list_dealers / list_people first, never guess an id. " +
      `Models: ${Object.entries(QUERY_MODELS).map(([m, s]) => `'${m}' — ${s.label}`).join("; ")}. ` +
      "Call with only `model` first if you're unsure which fields exist: the default field set comes back, and any invalid field name is rejected with the full list of valid ones.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          enum: Object.keys(QUERY_MODELS),
          description: "Which dataset to query. See the tool description for what each one holds.",
        },
        filters: {
          type: "array",
          description:
            "Conditions, ANDed together. Each is {field, op, value}. Operators: '=', '!=', '>', '>=', '<', '<=' (numbers and dates only), 'in'/'not in' (value must be an array), 'ilike'/'not ilike' (case-insensitive partial match on text or on a many2one's name), 'set'/'not set' (field has / doesn't have a value — no `value` needed). Dates are 'YYYY-MM-DD' strings.",
          items: {
            type: "object",
            properties: {
              field: { type: "string", description: "Field name on the chosen model." },
              op: { type: "string", description: "One of the operators listed above. Defaults to '='." },
              value: { description: "The value to compare against. Omit only for 'set' / 'not set'." },
            },
            required: ["field"],
          },
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Which fields to return. Omit for the model's default set. `id` is always included. Ignored when `group_by` is set.",
        },
        group_by: {
          type: "array",
          items: { type: "string" },
          description:
            "Group the results instead of listing them. One entry per level, e.g. ['dealer_id'] or ['dealer_id','stage_id']. A date field can carry a granularity: 'create_date:month' (also day, week, quarter, year). Every bucket comes back with a `count`.",
        },
        aggregate: {
          type: "array",
          description: "Numbers to compute per bucket. Each is {field, fn} with fn one of sum, avg, min, max. Requires `group_by`; counting needs no aggregate (every bucket already has `count`).",
          items: {
            type: "object",
            properties: {
              field: { type: "string", description: "A numeric field on the chosen model." },
              fn: { type: "string", enum: ["sum", "avg", "min", "max"], description: "Which aggregate to compute." },
            },
            required: ["field", "fn"],
          },
        },
        order: {
          type: "string",
          description: "Sort for record mode: 'field' or 'field asc|desc' (e.g. 'create_date desc'). Ignored when `group_by` is set — grouped results are ordered by the grouping.",
        },
        limit: LIMIT_SCHEMA_PROPERTY,
        offset: OFFSET_SCHEMA_PROPERTY,
      },
      required: ["model"],
      additionalProperties: false,
    },
  },

  // ---------------------------------------------------------------------
  // Write tools (Fase 2) — every one previews before it writes. Call once
  // WITHOUT 'confirm' to see exactly what would change (no write happens);
  // call again with the returned 'confirm' token, unchanged, to execute.
  // See CONFIRM_SCHEMA_PROPERTY and runWriteTool() above.
  // ---------------------------------------------------------------------
  {
    name: "advance_order",
    title: "Advance an order to its next stage",
    description:
      "Moves ONE order forward in production by describing what actually happened — never by naming an Odoo model or wizard. The server picks the right step from the order's CURRENT stage and the 'outcome' you give it, and refuses (code CONFLICTO) if the order isn't in the stage that outcome applies to — call get_order first if you're not sure which stage it's in. Preview-then-confirm like every write tool here (see 'confirm'); the preview also tells you if this step will trigger a contractor payout or an email notification, so nothing is a surprise on confirm. Valid 'outcome' values: 'measurements_taken' (Measurement Pending -> Measured; installers/office/manager only; needs 'line_dimensions' with real width/height for every piece, inches), 'digitalization_done' (Ready for Digitalization -> CNC; office/manager only, NOT the designer — this emails the Ficha de orden PDF to the order's assigned designer and moves it to CNC; the order MUST already have a designer assigned or this refuses with CONFLICTO telling you to assign one first — never guess a designer; no SQF is entered at this step anymore), 'cnc_done' (CNC -> one of the two painting stages; CNC/office/manager only; needs 'line_sqf' with the REAL decorated square footage measured for every piece — this number becomes the painter's pay, never estimate or invent it, and the call is refused if any piece is missing it — AND 'paint_stage': 'michel' or 'indigo', which the person decides), 'painting_done' (Painting – Michel or Painting – Indigo -> Ready for Installation; painter/office/manager only; generates the painter's payout at their own rate; from Indigo's stage it needs 'painter_id' — who painted it, Elio or Mandy — ask, never guess; optional 'photo_base64'), 'installed' (Installation Scheduled -> Installed; the assigned installer, office, or manager only; may generate installer payout(s); optional 'photo_base64'). Does NOT cover invoicing or marking an order paid — money is out of scope for this tool entirely, in every phase this tool exists in today.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to advance. One order per call — this tool never advances more than one.",
        },
        outcome: {
          type: "string",
          enum: ["measurements_taken", "digitalization_done", "cnc_done", "painting_done", "installed"],
          description: "What actually happened, in the shop's own terms — see the tool description for what each one requires and which stage it moves from/to.",
        },
        note: {
          type: "string",
          description: "Optional short note added to the order's timeline alongside the stage change.",
        },
        photo_base64: {
          type: "string",
          description: "Optional photo as raw base64 (no 'data:' prefix). Only used for outcomes 'painting_done' and 'installed'; ignored for the others.",
        },
        line_sqf: {
          type: "object",
          description: "REQUIRED for outcome 'cnc_done', ignored otherwise. Maps EVERY order-line id (string key — get ids from get_order's 'lines') to its real decorated square footage. Must cover every piece on the order, no more and no less — the tool refuses if any piece is missing, an unknown line id is included, or a value is zero/not a positive number. This is what the painter gets paid on; never estimate or invent it.",
          additionalProperties: { type: "number" },
        },
        paint_stage: {
          type: "string",
          enum: ["michel", "indigo"],
          description: "REQUIRED for outcome 'cnc_done', ignored otherwise: which painting stage the door goes to — 'michel' (Painting – Michel) or 'indigo' (Painting – Indigo, where Elio and Mandy paint). Ask the person; never pick one.",
        },
        painter_id: {
          type: "number",
          description: "For outcome 'painting_done' from Painting – Indigo: the res.partner id of who painted it (Elio or Mandy). Their pay depends on it. If you don't have it, call advance_order without it: the error lists the Indigo painters with their ids — then ask the person which one.",
        },
        line_dimensions: {
          type: "object",
          description: "REQUIRED for outcome 'measurements_taken', ignored otherwise. Maps EVERY order-line id (string key) to its real {width, height} in inches. Must cover every piece on the order, no more and no less.",
          additionalProperties: {
            type: "object",
            properties: { width: { type: "number" }, height: { type: "number" } },
            required: ["width", "height"],
            additionalProperties: false,
          },
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id", "outcome"],
      additionalProperties: false,
    },
  },
  {
    name: "assign_order",
    title: "Assign painter / installers to an order",
    description:
      "Sets who is responsible for painting and/or installing ONE order: the painter (single contractor) and/or the installer(s). installer_ids REPLACES the current set entirely — send the full list you want assigned, not just the ones to add. painter_id and installer_ids are res.partner ids — call list_people FIRST to resolve a name (e.g. 'Javier') to the right id, and to tell apart two staff members who share a first name; never guess one. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm'). Provide at least one of painter_id, clear_painter or installer_ids — omit a field entirely to leave that assignment untouched.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to update. One order per call.",
        },
        painter_id: {
          type: "number",
          description: "res.partner id of the painter to assign. Get it from list_people — do not guess one. Omit to leave the current painter unchanged; use clear_painter instead to remove one.",
        },
        clear_painter: {
          type: "boolean",
          description: "true removes the currently assigned painter. Mutually exclusive with painter_id.",
        },
        installer_ids: {
          type: "array",
          items: { type: "number" },
          description: "res.partner ids of the installer(s) to assign — REPLACES the current set. Get them from list_people — do not guess one. Pass an empty array to clear all installers. Omit to leave installers unchanged.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_install",
    title: "Schedule (or reschedule) an installation",
    description:
      "Sets the installation date for ONE order and moves it to the 'Installation Scheduled' stage, optionally (re)assigning installer(s) in the same call. installer_ids, if given, REPLACES the current set. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm').",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to schedule. One order per call.",
        },
        installation_date: {
          type: "string",
          description: "Installation date as YYYY-MM-DD.",
        },
        installer_ids: {
          type: "array",
          items: { type: "number" },
          description: "res.partner ids of the installer(s) — REPLACES the current set. Omit to leave the currently assigned installer(s) unchanged.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id", "installation_date"],
      additionalProperties: false,
    },
  },
  {
    name: "schedule_measurement",
    title: "Schedule (or reschedule) a measurement visit",
    description:
      "Sets the measurement date for ONE order — the day someone drives out to take the dimensions. Unlike schedule_install this does NOT change the stage: 'Measurement Pending' already IS the stage for a measurement that has not happened yet, and there is no 'scheduled' variant of it. Use it so a pending measurement lands on the same day route as the installations near it, instead of being an untracked errand. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm').",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to schedule. One order per call.",
        },
        measurement_date: {
          type: "string",
          description: "Measurement date as YYYY-MM-DD.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id", "measurement_date"],
      additionalProperties: false,
    },
  },
  {
    name: "hold_order",
    title: "Put an order on hold, or release it",
    description:
      "Puts ONE order on hold (with a cause and an optional free-text reason) or releases it from hold. 'cause' is REQUIRED when action is 'hold' — it's how Majela tells apart a door blocked by the DEALER (they need to fix something first) from one blocked by the CLIENT (not available / hasn't responded), and it drives the dealer/client counters and colors on the Installations screen. If the human hasn't said which one it is, ASK before calling this tool with action 'hold' — never guess a cause. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm').",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to hold or release. One order per call.",
        },
        action: {
          type: "string",
          enum: ["hold", "release"],
          description: "'hold' puts the order on hold; 'release' clears an existing hold.",
        },
        cause: {
          type: "string",
          enum: ["dealer", "client", "other"],
          description: "Who/what is blocking this order. REQUIRED when action is 'hold' — ask the human if they didn't say: 'dealer' when the dealer has to fix or provide something before work can continue, 'client' when the end client isn't available or hasn't confirmed, 'other' only when neither fits. Ignored when action is 'release'.",
        },
        reason: {
          type: "string",
          description: "Optional free-text detail on top of 'cause' (e.g. exactly what the dealer needs to fix), used only when action is 'hold'. Shown on the order's hold banner in the panel and in its timeline.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "add_note",
    title: "Add a note to an order's timeline",
    description:
      "Appends a note to ONE order's timeline without changing its stage — the right tool for logging an incident, a client call, or any other context that shouldn't move the order backward or forward. Can also open or close the order's 'incidence' flag (visible on dashboards) in the same call. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm').",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "number",
          description: "The numeric indigo.order id to annotate. One order per call.",
        },
        note: {
          type: "string",
          description: "The note text.",
        },
        incidence: {
          type: "boolean",
          description: "Optional. true flags the order as an open incidence; false closes an open incidence. Omit to leave the incidence flag unchanged.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["order_id", "note"],
      additionalProperties: false,
    },
  },
  {
    name: "create_order",
    title: "Create a new order from a dealer's sheet",
    description:
      "Creates ONE new order, with its doors, in stage 'New Order'. Built for the way orders actually arrive at the shop: a photo or scan of the dealer's quote sheet, often with the client's details handwritten on top. Read the sheet, call this, and the office confirms the preview. Office/manager only. Preview-then-confirm like every write tool here (see 'confirm').\n\nWHAT TO PUT IN, AND WHAT TO LEAVE OUT. Contact details (name, phone, address) transcribe reliably and are most of the typing this saves. Measurements and design codes do NOT: the same sheet read twice gives '24 7/8' once and '24 1/8' the next, and a handwritten 'B59' reads as '859'. Both are production inputs where a wrong value is expensive and invisible. So: 'design_code' only when a PERSON told you the catalog design (the dealer's own codes go verbatim in 'notes'). 'width'/'height' in two cases only, and say which with 'measurements_from': the sheet is PRINTED (typed text, like Lock Tight's quote items) -> 'printed_sheet'; or a person read them out to you -> 'person'. A HANDWRITTEN measurement is never a field: leave width/height out and put it in 'notes'. Their panels are taller than wide, so of the two numbers the larger is the height ('79 5/16 x 26 3/4' is height 79.3125, width 26.75). Always also copy what the sheet says verbatim into 'notes', so the office can check the fields against it.\n\nA dealer's sheet usually also lists WINDOWS (horizontal roller, single hung, fixed, picture). Indigo decorates doors only — do not send those as doors.",
    inputSchema: {
      type: "object",
      properties: {
        dealer_id: {
          type: "number",
          description: "The numeric res.partner id of the dealer the order comes from. Get it from list_dealers — never guess an id, and never invent a dealer that isn't on that list.",
        },
        client_name: {
          type: "string",
          description: "The end client's name, as the sheet gives it. Write it the way a person would say it ('German Sotelo'), not the filing order the sheet often uses ('SOTELO, GERMAN').",
        },
        client_phone: {
          type: "string",
          description: "Optional. The end client's phone.",
        },
        client_address: {
          type: "string",
          description: "Optional. The installation address, street / city / state+ZIP. Odoo pulls the ZIP out of it on its own, and the ZIP is what drives the installation fee — so keep the ZIP in the text.",
        },
        client_email: {
          type: "string",
          description: "Optional. The end client's email.",
        },
        dealer_ref: {
          type: "string",
          description: "Optional. Any other number the dealer gives this job — its own order or quote number, for example. NOT the code the dealer pays by: that one goes in customer_po.",
        },
        customer_po: {
          type: "string",
          description: "Optional. The code the dealer pays the invoice by — it is printed on the invoice line, and a wrong one leaves the invoice unpaid. It is usually the client's SURNAME with the dealer's number for the client ('SMITH 123456'): when the sheet prints that pair, copy both, surname first. A bare order or quote number goes in dealer_ref. If the sheet has several numbers and you can't tell which one the dealer pays by, ask.",
        },
        notes: {
          type: "string",
          description: "Optional. WHAT THE SHEET SAYS and nothing else: the handwritten measurement, a design code that is not in the catalog, a note in the margin. Quote it and keep it to one or two lines — this field is the order's running log, the office reads it on every screen, and long entries bury the notes people write later. Your own caveats do NOT go here: telling the reader that you read it off a photo, or what they should check before trusting it, belongs in your reply to the person, not inside the order. The tool date-stamps whatever you send, like every other note.",
        },
        doors: {
          type: "array",
          description: "The doors this order is for — one entry per door. At least one, at most 20. Windows on the same sheet are not doors.",
          items: {
            type: "object",
            properties: {
              door_type: {
                type: "string",
                enum: ["SD", "DD", "sidelite"],
                description: "SD = single door, DD = double door, sidelite = door with sidelites. A sheet line reading 'SWING DOOR / SINGLE LEAF' is SD.",
              },
              color: {
                type: "string",
                enum: ["white", "bronze", "bronze_eco", "black", "custom"],
                description: "The finish. A printed FINISH of 'AAMA 2604 BRONZE' is 'bronze'. There is no default: a door painted the wrong color is scrapped, so if the sheet doesn't say and nobody told you, ask instead of picking one.",
              },
              design_code: {
                type: "string",
                description: "Optional. A catalog code exactly as list_designs gives it ('ID07-SD', 'CUSTOM-SD'). Dealer sheets carry the DEALER's own codes ('TD-SD-B59'), which are not catalog codes and will be rejected — put those in 'notes'. Omit this unless a person told you the catalog design.",
              },
              width: {
                type: "number",
                description: "Optional. Panel width in inches, decimal (24 7/8 is 24.875) — the SMALLER of the sheet's two numbers. Only from a printed sheet or a person, never from handwriting; send it with 'height' and set 'measurements_from'. See the tool description.",
              },
              height: {
                type: "number",
                description: "Optional. Panel height in inches, decimal — the LARGER of the sheet's two numbers. Only from a printed sheet or a person, never from handwriting; send it with 'width'.",
              },
              qty: {
                type: "number",
                description: "Optional, defaults to 1. How many identical doors this entry stands for.",
              },
              glass_type: {
                type: "string",
                description: "Optional. Glass type as the sheet words it, e.g. 'ESW'.",
              },
            },
            required: ["door_type", "color"],
            additionalProperties: false,
          },
        },
        measurements_from: {
          type: "string",
          enum: ["person", "printed_sheet"],
          description: "Required when any door carries width/height: where they came from. 'printed_sheet' = read off a PRINTED (typed) dealer sheet; the order is then marked to check them before CNC. 'person' = a person read them out to you. Handwritten measurements are neither: leave them out.",
        },
        allow_duplicate: {
          type: "boolean",
          description: "Only pass this after the preview warned that this dealer already has an order for this client AND a person told you it is genuinely a second, different job. It is how a repeat customer gets through; it is not a way to clear a warning you did not read.",
        },
        confirm: CONFIRM_SCHEMA_PROPERTY,
      },
      required: ["dealer_id", "client_name", "doors"],
      additionalProperties: false,
    },
  },  // Facturas (./invoices.ts): leer, crear, cambiar, borrar, emitir, anular
  // y cobrar, sobre el mismo servicio de Odoo que usa Billing en la app.
  ...INVOICE_TOOL_DEFS,
  ...PHOTO_TOOLS,
];

// ---------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------

/** Fields shared by today_board / find_orders — exactly what formatOrder consumes. */
const ORDER_LIST_FIELDS = [
  "id",
  "name",
  "client_name",
  "client_address",
  "stage_id",
  "dealer_id",
  "installation_date",
  "visit_type",
  "visit_date",
  "door_count",
];

interface StageRow {
  id: number;
  name: string;
  code: string;
  sequence: number;
}

async function todayBoard(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const limit = clampLimitTo(args.limit, TODAY_BOARD_LIMIT, TODAY_BOARD_LIMIT);

  // Same "active production" domain as src/app/api/kanban/route.ts's
  // default (non-archived) view: everything except Invoiced/Paid and Closed.
  const activeDomain = [["stage_id.code", "not in", ["closed", "invoiced"]]];

  // Same stage list (ordered by sequence) as src/app/api/stages/route.ts
  // and src/app/api/kanban/route.ts.
  const [stageRows, orderRows, total] = await Promise.all([
    execute<StageRow[]>(
      id.uid,
      id.apiKey,
      "indigo.stage",
      "search_read",
      [[], ["id", "name", "code", "sequence"]],
      { order: "sequence, id", limit: 50 },
    ),
    execute<Array<Record<string, unknown>>>(
      id.uid,
      id.apiKey,
      "indigo.order",
      "search_read",
      [activeDomain, ORDER_LIST_FIELDS],
      { order: "last_stage_change asc, id desc", limit },
    ),
    execute<number>(id.uid, id.apiKey, "indigo.order", "search_count", [activeDomain], {}),
  ]);

  const byStageId = new Map<number, FormattedOrder[]>();
  for (const row of orderRows) {
    const stageTuple = row.stage_id as [number, string] | false;
    const stageId = Array.isArray(stageTuple) ? stageTuple[0] : 0;
    const list = byStageId.get(stageId) ?? [];
    list.push(formatOrder(row));
    byStageId.set(stageId, list);
  }

  const stages = stageRows
    .map((s) => ({ stage: s.name, code: s.code, orders: byStageId.get(s.id) ?? [] }))
    .filter((group) => group.orders.length > 0);

  return { stages, shown: orderRows.length, total, truncated: orderRows.length < total };
}

async function findOrders(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);

  // Same ilike-on-3-fields pattern as src/app/api/orders/route.ts's `?q=`.
  const domain: unknown[] = [];
  const q = typeof args.q === "string" ? args.q.trim() : "";
  if (q) {
    domain.push("|", "|");
    domain.push(["name", "ilike", q]);
    domain.push(["client_name", "ilike", q]);
    domain.push(["dealer_ref", "ilike", q]);
  }
  if (typeof args.stage === "string" && args.stage.trim()) {
    domain.push(["stage_id.code", "=", args.stage.trim()]);
  }
  if (typeof args.dealer_id === "number" && Number.isFinite(args.dealer_id)) {
    domain.push(["dealer_id", "=", args.dealer_id]);
  }

  const [rows, total] = await Promise.all([
    execute<Array<Record<string, unknown>>>(
      id.uid,
      id.apiKey,
      "indigo.order",
      "search_read",
      [domain, ORDER_LIST_FIELDS],
      { order: "create_date desc", limit, offset },
    ),
    execute<number>(id.uid, id.apiKey, "indigo.order", "search_count", [domain], {}),
  ]);

  const items = rows.map(formatOrder);
  return { items, total, truncated: offset + items.length < total };
}

async function getOrder(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const orderId = Number(args.id);
  if (!Number.isFinite(orderId)) {
    throw mcpError("ENTRADA_INVALIDA", "get_order requiere un 'id' numérico.");
  }

  // Field subset of ORDER_FIELDS_BASE in src/app/api/orders/[id]/route.ts.
  // search_read (not read) so a missing/invisible id comes back as an empty
  // array like every other list call, instead of `read` raising
  // MissingError/AccessError — that's what makes "returns null" in the
  // tool's description actually true instead of a dead branch.
  const rows = await execute<Array<Record<string, unknown>>>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [
      [["id", "=", orderId]],
      [
        "id",
        "name",
        "client_name",
        "client_phone",
        "client_email",
        "client_address",
        "stage_id",
        "dealer_id",
        "dealer_ref",
        "on_hold",
        "payment_state",
        "door_count",
        "total_sqf",
        "total_dealer_charge",
        "installation_date",
        "expected_completion_date",
        "priv_ref",
        "customer_po",
        "notes",
      ],
    ],
    { limit: 1 },
  );
  if (!rows.length) return null;
  const order = rows[0];

  // Field subset of LINE_FIELDS_BASE in src/app/api/orders/[id]/route.ts,
  // fetched by order_id like the `?include=lines` path in
  // src/app/api/orders/route.ts.
  const lineRows = await execute<Array<Record<string, unknown>>>(
    id.uid,
    id.apiKey,
    "indigo.order.line",
    "search_read",
    [
      [["order_id", "=", orderId]],
      ["id", "design_id", "door_type", "color", "width", "height", "qty", "parts_count", "sqf"],
    ],
    { order: "sequence, id", limit: 100 },
  );

  return {
    ...formatOrder(order),
    phone: emptyToNull(order.client_phone as string | false),
    email: emptyToNull(order.client_email as string | false),
    dealer_ref: emptyToNull(order.dealer_ref as string | false),
    on_hold: !!order.on_hold,
    payment_state: emptyToNull(order.payment_state as string | false),
    total_sqf: emptyToNull(order.total_sqf as number | false),
    total_dealer_charge: emptyToNull(order.total_dealer_charge as number | false),
    expected_completion_date: emptyToNull(order.expected_completion_date as string | false),
    priv_ref: emptyToNull(order.priv_ref as string | false),
    customer_po: emptyToNull(order.customer_po as string | false),
    notes: emptyToNull(order.notes as string | false),
    lines: lineRows.map(formatOrderLine),
  };
}

async function listStages(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);

  // Same model/fields/order as src/app/api/stages/route.ts.
  const [rows, total] = await Promise.all([
    execute<StageRow[]>(
      id.uid,
      id.apiKey,
      "indigo.stage",
      "search_read",
      [[], ["id", "name", "code", "sequence"]],
      { order: "sequence, id", limit, offset },
    ),
    execute<number>(id.uid, id.apiKey, "indigo.stage", "search_count", [[]], {}),
  ]);

  const items = rows.map((r) => ({ id: r.id, name: r.name, code: r.code, sequence: r.sequence }));
  return { items, total, truncated: offset + items.length < total };
}

async function listDealers(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);

  // Same domain/fields as src/app/api/catalog/dealers/route.ts (default,
  // non-archived view).
  const domain = [["is_indigo_dealer", "=", true]];
  const [rows, total] = await Promise.all([
    execute<Array<Record<string, unknown>>>(
      id.uid,
      id.apiKey,
      "res.partner",
      "search_read",
      [domain, ["id", "name", "email", "phone", "city", "indigo_default_price_per_sqf"]],
      { order: "name asc", limit, offset },
    ),
    execute<number>(id.uid, id.apiKey, "res.partner", "search_count", [domain], {}),
  ]);

  const items = rows.map((r) => ({
    id: r.id as number,
    name: r.name as string,
    email: emptyToNull(r.email as string | false),
    phone: emptyToNull(r.phone as string | false),
    city: emptyToNull(r.city as string | false),
    price_per_sqf: emptyToNull(r.indigo_default_price_per_sqf as number | false),
  }));
  return { items, total, truncated: offset + items.length < total };
}

async function listDesigns(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);

  // Same ilike-on-code-or-name pattern as src/app/api/catalog/designs/route.ts.
  const domain: unknown[] = [];
  const q = typeof args.q === "string" ? args.q.trim() : "";
  if (q) {
    domain.push("|");
    domain.push(["code", "ilike", q]);
    domain.push(["name", "ilike", q]);
  }

  const [rows, total] = await Promise.all([
    execute<Array<Record<string, unknown>>>(
      id.uid,
      id.apiKey,
      "indigo.design",
      "search_read",
      [domain, ["id", "code", "name", "description", "door_type"]],
      { order: "code asc", limit, offset },
    ),
    execute<number>(id.uid, id.apiKey, "indigo.design", "search_count", [domain], {}),
  ]);

  const items = rows.map((r) => ({
    id: r.id as number,
    code: r.code as string,
    name: emptyToNull(r.name as string | false),
    description: emptyToNull(r.description as string | false),
    door_type: emptyToNull(r.door_type as string | false),
  }));
  return { items, total, truncated: offset + items.length < total };
}

/** Raw fetch cap for list_people's res.users read — NOT the caller-facing
 *  `limit` (that's applied afterward, to the already-internal-only list; see
 *  listPeople below). Exists only to bound the initial fetch before this
 *  tool's own internal-only filtering runs client-side, because that filter
 *  can't be pushed into the Odoo domain (see listPeople's doc comment for
 *  why). A taller running ~20-40 doors at a time has, at most, a handful of
 *  internal accounts — nowhere near this ceiling.
 */
const PEOPLE_FETCH_LIMIT = 500;

interface PersonUserRow {
  id: number;
  name: string;
  partner_id: [number, string] | false;
  groups_id: number[];
}

/** Same shape token.ts's verifyMcpToken reads res.groups into: `full_name`
 *  when present (Odoo's "<Category> / <Group>" form, e.g. "Indigo Decors /
 *  Manager" or "User types / Internal User"), falling back to `name`. Both
 *  isInternalUser (./token.ts) and deriveRole (@/lib/odoo/types) key off
 *  this exact string shape — see PersonRow's derivation in listPeople.
 */
interface PersonGroupRow {
  id: number;
  name: string;
  full_name?: string;
}

export interface PersonRow {
  id: number;
  name: string;
  roles: string[];
}

/**
 * Human labels for deriveRole's flags — Manager / Office / Designer / CNC /
 * Painter / Installer, the exact wording list_people's own tool description
 * promises. Unlike indigo_team_list's `role` field
 * (c:/Trabajo/odoo-indigo/addons/indigo_decors/models/indigo_team.py,
 * read-only reference), which reports only the FIRST matching role, this
 * reports EVERY role the person actually holds: list_people's whole job is
 * disambiguating people, so silently hiding a second role a person holds
 * would work against the tool's own purpose.
 */
export function personRoleLabels(role: {
  isManager: boolean;
  isOffice: boolean;
  isDesigner: boolean;
  isCnc: boolean;
  isPainter: boolean;
  isInstaller: boolean;
}): string[] {
  const labels: string[] = [];
  if (role.isManager) labels.push("Manager");
  if (role.isOffice) labels.push("Office");
  if (role.isDesigner) labels.push("Designer");
  if (role.isCnc) labels.push("CNC");
  if (role.isPainter) labels.push("Painter");
  if (role.isInstaller) labels.push("Installer");
  return labels;
}

/**
 * Resolves internal staff by name to the res.partner id assign_order needs
 * (painter_id / installer_ids are Many2one/Many2many onto res.partner, NOT
 * res.users — verified against
 * c:/Trabajo/odoo-indigo/addons/indigo_decors/models/indigo_order.py and
 * against how the panel's own /api/contractors route already resolves this
 * exact id for its assignment dropdowns: `u.partner_id[0]`, never `u.id`).
 * Every res.users record carries a linked res.partner, so this is available
 * for any internal user, not just contractors.
 *
 * "Internal" is decided the SAME way route.ts's own MCP-access gate decides
 * it — isInternalUser(groups) from ./token.ts, checking for the "User types
 * / Internal User" group — deliberately NOT a hand-rolled Odoo domain
 * (e.g. `share = false`, the mechanism a couple of panel routes use): a
 * second, different definition of "internal" living in this file would be
 * one more thing that could quietly drift from what actually gates the MCP
 * server itself. Because that check needs each user's group NAMES (not just
 * ids), this fetches res.users broadly first, then res.groups once for the
 * union of every group id referenced, then filters/shapes client-side —
 * there's no way to ask Odoo for "share this JS function's definition of
 * internal" directly in a domain.
 */
async function listPeople(args: Record<string, unknown>, id: McpIdentity) {
  const execute = await getRpc();
  const deriveRole = await getDeriveRole();
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);

  const domain: unknown[] = [];
  const q = typeof args.q === "string" ? args.q.trim() : "";
  if (q) domain.push(["name", "ilike", q]);

  const users = await execute<PersonUserRow[]>(
    id.uid,
    id.apiKey,
    "res.users",
    "search_read",
    [domain, ["id", "name", "partner_id", "groups_id"]],
    { order: "name asc", limit: PEOPLE_FETCH_LIMIT },
  );

  const groupIds = [...new Set(users.flatMap((u) => u.groups_id))];
  const groupNameById = new Map<number, string>();
  if (groupIds.length) {
    const groupRows = await execute<PersonGroupRow[]>(
      id.uid,
      id.apiKey,
      "res.groups",
      "read",
      [groupIds, ["name", "full_name"]],
      {},
    );
    for (const g of groupRows) groupNameById.set(g.id, g.full_name ?? g.name);
  }

  const people: PersonRow[] = [];
  for (const u of users) {
    const groupNames = u.groups_id.map((gid) => groupNameById.get(gid)).filter((n): n is string => !!n);
    if (!isInternalUser(groupNames)) continue; // dealer/customer portal login — never staff
    const partnerId = Array.isArray(u.partner_id) ? u.partner_id[0] : null;
    if (!partnerId) continue; // defensive: every real res.users has one, but never fabricate an id
    people.push({ id: partnerId, name: u.name, roles: personRoleLabels(deriveRole(groupNames)) });
  }

  const items = people.slice(offset, offset + limit);
  return { items, total: people.length, truncated: offset + items.length < people.length };
}

/**
 * query_data. All the validation — and therefore all the safety — lives in
 * planQuery (./query.ts); by the time we get here the model, every field,
 * every operator and every aggregate have been checked against the
 * whitelist, so nothing the caller wrote reaches Odoo unexamined. What's
 * left is two RPC shapes.
 *
 * search_read and read_group both run as the caller's own Odoo user, so
 * record rules filter the result set before we ever see it.
 */
async function queryData(args: Record<string, unknown>, id: McpIdentity) {
  const plan = planQuery(args);
  const execute = await getRpc();

  if (plan.mode === "groups") {
    // lazy:false expands EVERY groupby level; the default (lazy:true) would
    // silently expand only the first and quietly answer a different
    // question than the one asked.
    const [rows, matched] = await Promise.all([
      execute<Record<string, unknown>[]>(
        id.uid,
        id.apiKey,
        plan.model,
        "read_group",
        [plan.domain, plan.fields, plan.groupBy],
        { limit: plan.limit, offset: plan.offset, lazy: false },
      ),
      execute<number>(id.uid, id.apiKey, plan.model, "search_count", [plan.domain], {}),
    ]);
    const groups = rows.map((r) => formatGroupRow(plan, r));
    return {
      model: plan.model,
      grouped_by: plan.groupBy,
      groups,
      // How many records fed the buckets — a group count alone can't tell
      // you whether the filter matched 3 orders or 3,000.
      matched_records: matched,
      truncated: groups.length >= plan.limit,
    };
  }

  const [rows, total] = await Promise.all([
    execute<Record<string, unknown>[]>(
      id.uid,
      id.apiKey,
      plan.model,
      "search_read",
      [plan.domain, plan.fields],
      { order: plan.order, limit: plan.limit, offset: plan.offset },
    ),
    execute<number>(id.uid, id.apiKey, plan.model, "search_count", [plan.domain], {}),
  ]);
  const items = rows.map((r) => formatQueryRow(plan.model, r));
  return {
    model: plan.model,
    items,
    total,
    truncated: plan.offset + items.length < total,
  };
}

// ---------------------------------------------------------------------
// Write tools (Fase 2)
// ---------------------------------------------------------------------

/** Posted to indigo.order's chatter after every successful write made via
 *  advance_order, in addition to (never instead of) the wizard's own
 *  descriptive note — attribution to the real person happens automatically
 *  (the RPC runs as them), this just marks that an assistant drove it. */
const AI_ORIGIN_NOTE = "Acción ejecutada a través del asistente de IA (MCP).";

/** Appended to the human-written note body posted by assign_order,
 *  schedule_install, hold_order and add_note — those tools construct their
 *  OWN descriptive chatter message directly (there's no separate wizard
 *  note to avoid duplicating), so the origin marker rides in the same
 *  message rather than as a second chatter line. */
const AI_ORIGIN_SUFFIX = " (vía asistente de IA)";

/** The flag names on deriveRole()'s result — kept tied to that function's
 *  return type so adding or renaming a role there breaks this at compile
 *  time instead of silently un-gating a transition. */
type RoleFlag = keyof ReturnType<typeof OdooTypes.deriveRole>;

interface AdvanceOutcome {
  /** Odoo TransientModel wizard driven via create() + action_save_and_advance().
   *  Exactly one of `wizardModel` / `orderMethod` is set per outcome. */
  wizardModel?: string;
  /** A plain method called directly on indigo.order — no wizard record,
   *  no per-piece line writes, no note/photo (Odoo's method takes no
   *  arguments beyond the order id). Only 'digitalization_done' uses this;
   *  see planAdvanceOrder's execute() below for the two different Odoo
   *  call shapes this drives. */
  orderMethod?: string;
  fromStageCode: string;
  /** Other stages the same step also starts from. 'painting_done' leaves
   *  either painting stage (Michel's or Indigo's, since 2026-09-29). */
  alsoFromStageCodes?: string[];
  toStageLabel: string;
  actionLabel: string;
  roleHint: string;
  requiresLineSqf?: boolean;
  requiresLineDimensions?: boolean;
  /** Refuse up front (CONFLICTO) if the order has no designer_id, instead
   *  of letting action_send_to_designer's own UserError surface deep in
   *  execute() — the assistant must never guess who the Ficha goes to. */
  requiresDesigner?: boolean;
  supportsPhoto?: boolean;
  /** Roles Odoo will accept for this transition, mirroring the wizard's own
   *  `_indigo_require_groups(...)` call (or, for digitalization_done,
   *  `indigo.order._indigo_assert_can_send_to_designer`). See
   *  assertMayAdvance below for why this has to be checked HERE and not
   *  merely left to Odoo. Admins bypass it, exactly as `user._is_admin()`
   *  does inside every one of those wizards. */
  allowedRoles: RoleFlag[];
  /** installed only: an internal installer may close an install, but ONLY
   *  one assigned to them (their partner in the order's installer_ids) —
   *  same carve-out as indigo.installed.wizard.action_save_and_advance. */
  allowsAssignedInstaller?: boolean;
  /** When set, order.write's stage-change hook
   *  (c:/Trabajo/odoo-indigo/addons/indigo_decors/models/indigo_order.py,
   *  read-only reference — see this file's top doc comment) generates a
   *  draft payout for whoever is assigned to this role, IF anyone is. */
  triggersPayoutFor?: "painter" | "installer";
}

/**
 * outcome -> either an Odoo stage wizard (wizardModel) or a direct
 * indigo.order method call (orderMethod), verified against
 * c:/Trabajo/odoo-indigo/addons/indigo_decors/wizards/{indigo_stage_wizards,
 * indigo_measurement_entry_wizard}.py, models/indigo_order.py and
 * data/indigo_stages.xml (read-only reference, never modified from this
 * repo).
 *
 * 'digitalization_done' is the odd one out. Majela's 2026-08-15 request
 * removed per-line SQF entry from Digitalization entirely — the wizard
 * that used to live there (indigo.sqf.entry.wizard) was deleted from the
 * addon, not just unwired. The ONLY way out of that stage now is
 * indigo.order.action_send_to_designer(), a plain model method (not a
 * TransientModel wizard): it emails the Ficha de orden PDF to designer_id
 * and advances the stage in one call, and it requires designer_id to
 * already be set (requiresDesigner below) — Odoo raises a UserError
 * otherwise, which this tool pre-empts with a clearer CONFLICTO. SQF entry
 * moved to 'cnc_done' instead (requiresLineSqf there): it's still needed,
 * just one stage later, because total_painter_payout is computed from
 * line_ids.sqf when the order LEAVES Painting (indigo_order.py's write()
 * stage-change hook via _create_painter_payout), and nothing else ever
 * sets it — skipping SQF at cnc_done would silently pay the painter $0.
 *
 * Deliberately excludes the sixth stage wizard, indigo.invoiced.paid.wizard
 * (installed -> invoiced) — it moves money, which is out of scope for
 * advance_order entirely, per this phase's brief ("never anything touching
 * money"), not merely role-gated like the rest already are inside Odoo
 * itself.
 */
export const ADVANCE_OUTCOMES: Record<string, AdvanceOutcome> = {
  measurements_taken: {
    wizardModel: "indigo.measurement.entry.wizard",
    fromStageCode: "measure_pending",
    toStageLabel: "Measured",
    actionLabel: "registrar las medidas y pasar la orden a 'Measured'",
    roleHint: "Pueden hacerlo instaladores, oficina o gerencia.",
    requiresLineDimensions: true,
    allowedRoles: ["isInstaller", "isOffice", "isManager"],
  },
  digitalization_done: {
    orderMethod: "action_send_to_designer",
    fromStageCode: "ready_digitalization",
    toStageLabel: "CNC / Router",
    actionLabel: "enviar la Ficha de orden por correo al diseñador/a asignado y pasar la orden a CNC",
    roleHint: "Solo puede hacerlo oficina o gerencia (no el diseñador/a) — es quien confirma que la Ficha está lista para salir.",
    requiresDesigner: true,
    allowedRoles: ["isOffice", "isManager"],
  },
  cnc_done: {
    wizardModel: "indigo.cnc.done.wizard",
    fromStageCode: "cnc",
    toStageLabel: "Painting – Michel o Painting – Indigo",
    actionLabel: "registrar el SQF real de cada pieza, marcar el corte CNC como terminado y enviar la orden a pintura",
    roleHint: "Pueden hacerlo CNC, oficina o gerencia.",
    requiresLineSqf: true,
    allowedRoles: ["isCnc", "isOffice", "isManager"],
  },
  painting_done: {
    wizardModel: "indigo.painter.done.wizard",
    fromStageCode: "painting",
    alsoFromStageCodes: ["painting_indigo"],
    toStageLabel: "Ready for Installation",
    actionLabel: "marcar la pintura como terminada y dejar la orden lista para instalación",
    roleHint: "Pueden hacerlo pintura, oficina o gerencia.",
    supportsPhoto: true,
    triggersPayoutFor: "painter",
    allowedRoles: ["isPainter", "isOffice", "isManager"],
  },
  installed: {
    wizardModel: "indigo.installed.wizard",
    fromStageCode: "install_scheduled",
    toStageLabel: "Installed",
    actionLabel: "marcar la orden como instalada",
    roleHint: "Puede hacerlo el instalador asignado a esta orden, oficina o gerencia.",
    supportsPhoto: true,
    triggersPayoutFor: "installer",
    allowedRoles: ["isOffice", "isManager"],
    allowsAssignedInstaller: true,
  },
};

interface AdvanceOrderRow {
  id: number;
  name: string;
  client_name: string;
  stage_id: [number, string] | false;
  stage_code: string | false;
  painter_id: [number, string] | false;
  installer_ids: number[];
  assigned_user_ids: number[];
  designer_id: [number, string] | false;
}

/** Validates that `provided`'s keys are EXACTLY the order's line ids (as
 *  strings) — no missing piece, no unknown line id — and that every value
 *  passes `checkValue`. Shared by the line_sqf and line_dimensions checks
 *  in planAdvanceOrder, which differ only in field name and value shape. */
function requireCompleteLineMap(
  provided: unknown,
  lineIds: number[],
  fieldName: string,
  outcome: string,
  checkValue: (v: unknown) => boolean,
  valueHint: string,
): Record<string, unknown> {
  if (!provided || typeof provided !== "object" || Array.isArray(provided)) {
    throw mcpError(
      "ENTRADA_INVALIDA",
      `outcome '${outcome}' requiere '${fieldName}' como un objeto con una entrada por cada pieza de la orden (ids: ${lineIds.join(", ") || "ninguna"}).`,
    );
  }
  const map = provided as Record<string, unknown>;
  const expected = new Set(lineIds.map(String));
  const providedKeys = Object.keys(map);
  const missing = [...expected].filter((k) => !providedKeys.includes(k));
  const extra = providedKeys.filter((k) => !expected.has(k));
  if (missing.length || extra.length || expected.size === 0) {
    const parts: string[] = [];
    if (expected.size === 0) parts.push("esta orden no tiene piezas registradas");
    if (missing.length) parts.push(`faltan las piezas ${missing.join(", ")}`);
    if (extra.length) parts.push(`hay ids que no pertenecen a esta orden: ${extra.join(", ")}`);
    throw mcpError(
      "ENTRADA_INVALIDA",
      `'${fieldName}' debe traer exactamente una entrada por cada pieza de la orden (${parts.join("; ")}). No lo completes a medias ni lo inventes — pídele el dato real a la persona.`,
    );
  }
  for (const [lineId, value] of Object.entries(map)) {
    if (!checkValue(value)) {
      throw mcpError("ENTRADA_INVALIDA", `'${fieldName}' de la pieza ${lineId} ${valueHint}.`);
    }
  }
  return map;
}

/** cnc_done's per-line SQF requirement — extracted from planAdvanceOrder so
 *  it's directly unit-testable without a live Odoo (see tools.test.ts):
 *  this is the exact validation that stands between the assistant and
 *  silently sending the painter's payout computation a bunch of zeros (see
 *  the ADVANCE_OUTCOMES doc comment above for why line_ids.sqf feeds
 *  total_painter_payout down the line). */
export function requireLineSqf(provided: unknown, lineIds: number[], outcome: string): Record<string, unknown> {
  return requireCompleteLineMap(
    provided,
    lineIds,
    "line_sqf",
    outcome,
    (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
    "debe ser un número mayor que 0 (SQF real, no estimado)",
  );
}

/** Human labels for the role flags, for the denial message. */
const ROLE_FLAG_LABELS: Record<RoleFlag, string> = {
  isManager: "gerencia",
  isOffice: "oficina",
  isDesigner: "diseño",
  isPainter: "pintura",
  isCnc: "CNC",
  isInstaller: "instalación",
};

/**
 * Refuses the transition unless the caller holds a role Odoo would accept,
 * BEFORE anything is written.
 *
 * Why this can't be left to Odoo alone. The wizards do check roles — but
 * they check inside `action_save_and_advance`, which is the LAST call this
 * tool makes. The per-line `sqf` / `width` / `height` writes that
 * `cnc_done` and `measurements_taken` need happen first, in their own RPCs,
 * against `indigo.order.line` — and `ir.model.access.csv` grants write on
 * that model to `group_indigo_user`, the base group every internal role
 * implies. So without this gate the sequence for, say, a painter calling
 * `cnc_done` was: overwrite every piece's SQF (committed), then get an
 * AccessError from the wizard, then truthfully report failure — while
 * `total_sqf` had already changed underneath. That matters because
 * `total_sqf x rate` IS the painter's pay (`_create_painter_payout` fires
 * when the order leaves Painting), so a "failed" call could still move
 * money.
 *
 * This mirrors each wizard's own `_indigo_require_groups(...)` list rather
 * than replacing it — the addon keeps its check, this just makes sure we
 * never write before it has had its say. Kept in ADVANCE_OUTCOMES next to
 * each transition so the two lists are diffable side by side.
 */
async function assertMayAdvance(
  outcome: string,
  config: AdvanceOutcome,
  id: McpIdentity,
  order: AdvanceOrderRow,
  execute: Awaited<ReturnType<typeof getRpc>>,
): Promise<void> {
  // Same bypass every wizard opens with (`user._is_admin()`).
  if (id.isAdmin) return;

  const deriveRole = await getDeriveRole();
  const role = deriveRole(id.groups);
  if (config.allowedRoles.some((flag) => role[flag])) return;

  if (config.allowsAssignedInstaller && role.isInstaller) {
    // An internal installer may close their OWN install. installer_ids
    // holds partners, so resolve the caller's partner to compare.
    const userRows = await execute<Array<{ partner_id: [number, string] | false }>>(
      id.uid,
      id.apiKey,
      "res.users",
      "read",
      [[id.uid], ["partner_id"]],
      {},
    );
    const partnerId = userRows[0]?.partner_id ? userRows[0].partner_id[0] : null;
    if (partnerId !== null && order.installer_ids.includes(partnerId)) return;
    throw mcpError(
      "PERMISO_DENEGADO",
      `La orden ${order.name} no está asignada a ti como instalador, así que no puedes marcarla como instalada. Si te toca a ti, pide en oficina que te asignen la instalación primero.`,
    );
  }

  const allowed = config.allowedRoles.map((flag) => ROLE_FLAG_LABELS[flag]).join(", ");
  const suffix = config.allowsAssignedInstaller ? `, ${ROLE_FLAG_LABELS.isInstaller} (solo la orden asignada a esa persona)` : "";
  throw mcpError(
    "PERMISO_DENEGADO",
    `Tu cuenta (${id.login}) no tiene permiso para '${outcome}' en la orden ${order.name}. Esta acción es de: ${allowed}${suffix}. No se modificó nada. Pídeselo a alguien con ese rol.`,
  );
}

async function planAdvanceOrder(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "advance_order");
  const outcome = typeof args.outcome === "string" ? args.outcome : "";
  const config = ADVANCE_OUTCOMES[outcome];
  if (!config) {
    throw mcpError(
      "ENTRADA_INVALIDA",
      `outcome inválido: '${args.outcome ?? ""}'. Usa uno de: ${Object.keys(ADVANCE_OUTCOMES).join(", ")}.`,
    );
  }

  const execute = await getRpc();
  const rows = await execute<AdvanceOrderRow[]>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [
      [["id", "=", orderId]],
      [
        "id",
        "name",
        "client_name",
        "stage_id",
        "stage_code",
        "painter_id",
        "installer_ids",
        "assigned_user_ids",
        "designer_id",
      ],
    ],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];

  // BEFORE any write, and before we even describe the action: a caller
  // without the role must never reach the per-line writes below. See
  // assertMayAdvance's doc comment for what that used to cost.
  await assertMayAdvance(outcome, config, id, order, execute);

  if (order.stage_code !== config.fromStageCode && !(config.alsoFromStageCodes ?? []).includes(order.stage_code || "")) {
    const currentStage = m2oLabel(order.stage_id) ?? "(sin etapa)";
    throw mcpError(
      "CONFLICTO",
      `La orden ${order.name} está actualmente en la etapa '${currentStage}', no en la etapa donde aplica el outcome '${outcome}'. Usa get_order para confirmar la etapa actual y elige el outcome correcto.`,
    );
  }

  if (config.requiresDesigner && !order.designer_id) {
    throw mcpError(
      "CONFLICTO",
      `La orden ${order.name} no tiene diseñador/a asignado. Asígnalo desde la ficha de la orden en el panel de Odoo antes de enviarla a digitalización — el asistente no puede adivinar quién debe recibir la Ficha.`,
    );
  }

  let lineIds: number[] = [];
  if (config.requiresLineSqf || config.requiresLineDimensions) {
    const lineRows = await execute<Array<{ id: number }>>(
      id.uid,
      id.apiKey,
      "indigo.order.line",
      "search_read",
      [[["order_id", "=", orderId]], ["id"]],
      {},
    );
    lineIds = lineRows.map((l) => l.id);
  }

  let lineSqf: Record<string, unknown> | undefined;
  if (config.requiresLineSqf) {
    lineSqf = requireLineSqf(args.line_sqf, lineIds, outcome);
  }

  let lineDims: Record<string, unknown> | undefined;
  if (config.requiresLineDimensions) {
    lineDims = requireCompleteLineMap(
      args.line_dimensions,
      lineIds,
      "line_dimensions",
      outcome,
      (v) =>
        !!v &&
        typeof v === "object" &&
        typeof (v as { width?: unknown }).width === "number" &&
        Number.isFinite((v as { width: number }).width) &&
        (v as { width: number }).width > 0 &&
        typeof (v as { height?: unknown }).height === "number" &&
        Number.isFinite((v as { height: number }).height) &&
        (v as { height: number }).height > 0,
      "debe traer {width, height} en pulgadas, ambos mayores que 0",
    );
  }

  const noteArg = typeof args.note === "string" ? args.note.trim() : "";
  const photoArg = config.supportsPhoto && typeof args.photo_base64 === "string" ? args.photo_base64 : "";

  // Dos etapas de pintura (2026-09-29). Al cerrar el CNC se dice a cual va;
  // al terminar la de Indigo, quien la pinto (Elio o Mandy): es su pago.
  let paintStage: "michel" | "indigo" | undefined;
  if (outcome === "cnc_done") {
    if (args.paint_stage !== "michel" && args.paint_stage !== "indigo") {
      throw mcpError(
        "ENTRADA_INVALIDA",
        "cnc_done requiere 'paint_stage': 'michel' (Painting – Michel) o 'indigo' (Painting – Indigo). Pregúntale a la persona a cuál va — no lo elijas tú.",
      );
    }
    paintStage = args.paint_stage;
  }
  let painterId: number | undefined;
  let painterLabel: string | undefined;
  if (outcome === "painting_done" && order.stage_code === "painting_indigo") {
    const painters = await execute<Array<{ id: number; name: string; shop: string }>>(
      id.uid,
      id.apiKey,
      "indigo.order",
      "indigo_painters_list",
      [],
      {},
    );
    const indigo = painters.filter((p) => p.shop === "indigo");
    const wanted = typeof args.painter_id === "number" ? args.painter_id : Array.isArray(order.painter_id) ? order.painter_id[0] : undefined;
    const match = indigo.find((p) => p.id === wanted);
    if (!match) {
      const names = indigo.map((p) => `${p.name} (id ${p.id})`).join(", ") || "ninguno configurado todavía";
      throw mcpError(
        "ENTRADA_INVALIDA",
        `La orden ${order.name} está en Painting – Indigo: hace falta 'painter_id' con quién la pintó. Pintores de Indigo: ${names}. Pregúntaselo a la persona.`,
      );
    }
    painterId = match.id;
    painterLabel = match.name;
  }
  // When painter_id wasn't passed, the order's painter was used: sign it into
  // the confirm, so a change before confirming forces a new preview.
  const resolvedBind =
    painterId !== undefined && typeof args.painter_id !== "number" ? { painter_id: painterId } : undefined;

  const messageParts = [`Orden ${order.name} (${order.client_name}): ${config.actionLabel}.`];
  if (paintStage) {
    messageParts.push(`Va a ${paintStage === "indigo" ? "Painting – Indigo" : "Painting – Michel"}.`);
  }
  if (config.orderMethod === "action_send_to_designer" && order.designer_id) {
    messageParts.push(
      `Se enviará la Ficha de orden (PDF) por correo a ${m2oLabel(order.designer_id)} y la orden pasará a CNC.`,
    );
  }
  if (config.triggersPayoutFor === "painter" && (painterLabel || order.painter_id)) {
    messageParts.push(
      `Esto generará un pago borrador para ${painterLabel ?? m2oLabel(order.painter_id)}, con su tarifa por SQF.`,
    );
  }
  if (config.triggersPayoutFor === "installer" && order.installer_ids.length > 0) {
    messageParts.push(
      `Esto generará pago(s) borrador para ${order.installer_ids.length === 1 ? "el instalador asignado" : "los instaladores asignados"}.`,
    );
  }
  if (order.assigned_user_ids.length > 0) {
    messageParts.push("Se enviará un correo de notificación a los usuarios asignados a la orden.");
  }
  messageParts.push(config.roleHint);

  return {
    message: messageParts.join(" "),
    extra: { order: order.name, client: order.client_name },
    bind: resolvedBind,
    execute: async () => {
      if (lineSqf) {
        await Promise.all(
          Object.entries(lineSqf).map(([lineIdStr, sqf]) =>
            execute(id.uid, id.apiKey, "indigo.order.line", "write", [[Number(lineIdStr)], { sqf: sqf as number }], {}),
          ),
        );
      }
      if (lineDims) {
        await Promise.all(
          Object.entries(lineDims).map(([lineIdStr, dim]) => {
            const d = dim as { width: number; height: number };
            return execute(
              id.uid,
              id.apiKey,
              "indigo.order.line",
              "write",
              [[Number(lineIdStr)], { width: d.width, height: d.height }],
              {},
            );
          }),
        );
      }

      await withActionAccessError(config.actionLabel, async () => {
        if (config.orderMethod) {
          // Direct indigo.order method call (action_send_to_designer) —
          // no wizard record to create, and the Odoo method itself takes
          // no arguments beyond the order id (it reads designer_id off the
          // order). note/photo_base64 aren't accepted by it, so a caller's
          // 'note' is posted separately below instead of silently dropped.
          await execute(id.uid, id.apiKey, "indigo.order", config.orderMethod, [[orderId]], {});
        } else if (config.wizardModel) {
          const payload: Record<string, unknown> = { order_id: orderId };
          if (noteArg) payload.note = noteArg;
          if (photoArg) payload.photo = photoArg;
          if (paintStage) payload.paint_stage = paintStage;
          if (painterId) payload.painter_id = painterId;
          const wizardId = await execute<number>(id.uid, id.apiKey, config.wizardModel, "create", [payload], {});
          await execute(id.uid, id.apiKey, config.wizardModel, "action_save_and_advance", [[wizardId]], {});
        }
      });

      if (config.orderMethod && noteArg) {
        await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
          body: noteArg,
          message_type: "comment",
        }).catch(() => undefined);
      }

      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: AI_ORIGIN_NOTE,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function advanceOrder(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("advance_order", args, id, () => planAdvanceOrder(args, id), now);
}

interface PartnerRow {
  id: number;
  name: string;
}

async function resolvePartnerNames(
  execute: Awaited<ReturnType<typeof getRpc>>,
  id: McpIdentity,
  ids: number[],
  fieldLabel: string,
): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await execute<PartnerRow[]>(id.uid, id.apiKey, "res.partner", "read", [ids, ["name"]], {});
  const found = new Map(rows.map((r) => [r.id, r.name]));
  const missing = ids.filter((i) => !found.has(i));
  if (missing.length) {
    throw mcpError("NO_ENCONTRADO", `${fieldLabel}: no existe(n) el/los contacto(s) con id ${missing.join(", ")}.`);
  }
  return found;
}

interface StaffUserRow {
  partner_id: [number, string] | false;
  groups_id: number[];
}

/**
 * Refuses to assign someone who doesn't actually hold the job.
 *
 * `indigo.order.painter_id` / `installer_ids` are plain res.partner
 * relations with no domain and no "is a contractor" flag, so before this
 * any partner id at all was accepted — including a customer's. That is not
 * a cosmetic mistake: assigning a partner as painter is what decides who
 * `_create_painter_payout` books money to when the order leaves Painting,
 * and installers are paid per door installed. A typo'd id, or an agent
 * picking the client's contact because it matched the name it was given,
 * would quietly create a real payable to the wrong person.
 *
 * The check mirrors list_people, which is where an agent is told to look
 * up candidates in the first place: a person is a painter/installer if
 * they are an internal Odoo user carrying that Indigo role group. That
 * matches how the shop is actually set up (see ACCESOS_USUARIOS.md —
 * Mario/Pintor, Instalador, Amado/Diseñador+Instalador all have logins).
 * Assigning someone outside that set stays possible from Odoo itself; it
 * just isn't something this surface will do on a person's say-so.
 */
async function assertPartnersHoldRole(
  execute: Awaited<ReturnType<typeof getRpc>>,
  id: McpIdentity,
  partnerIds: number[],
  flag: RoleFlag,
  jobLabel: string,
  names: Map<number, string>,
): Promise<void> {
  if (partnerIds.length === 0) return;
  const deriveRole = await getDeriveRole();

  const users = await execute<StaffUserRow[]>(
    id.uid,
    id.apiKey,
    "res.users",
    "search_read",
    [[["partner_id", "in", partnerIds]], ["partner_id", "groups_id"]],
    {},
  );

  const groupIds = [...new Set(users.flatMap((u) => u.groups_id))];
  const groupNameById = new Map<number, string>();
  if (groupIds.length) {
    const groupRows = await execute<PersonGroupRow[]>(
      id.uid,
      id.apiKey,
      "res.groups",
      "read",
      [groupIds, ["name", "full_name"]],
      {},
    );
    for (const g of groupRows) groupNameById.set(g.id, g.full_name ?? g.name);
  }

  const qualified = new Set<number>();
  for (const u of users) {
    const partnerId = Array.isArray(u.partner_id) ? u.partner_id[0] : null;
    if (!partnerId) continue;
    const groupNames = u.groups_id.map((gid) => groupNameById.get(gid)).filter((n): n is string => !!n);
    if (!isInternalUser(groupNames)) continue; // a dealer/customer portal login is never staff
    if (deriveRole(groupNames)[flag]) qualified.add(partnerId);
  }

  const rejected = partnerIds.filter((pid) => !qualified.has(pid));
  if (rejected.length) {
    const labels = rejected.map((pid) => `${names.get(pid) ?? "?"} (id ${pid})`).join(", ");
    throw mcpError(
      "ENTRADA_INVALIDA",
      `No se puede asignar como ${jobLabel} a: ${labels}. Esa persona no figura en el equipo con ese rol — y de esta asignación depende a quién se le paga. Usa list_people para ver quién puede, o pide que le den el rol en Odoo primero.`,
    );
  }
}

async function planAssignOrder(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "assign_order");
  const hasPainterId = "painter_id" in args && args.painter_id !== undefined;
  const clearPainter = args.clear_painter === true;
  const hasInstallerIds = Array.isArray(args.installer_ids);

  if (hasPainterId && clearPainter) {
    throw mcpError("ENTRADA_INVALIDA", "assign_order: no pases 'painter_id' y 'clear_painter' a la vez.");
  }
  if (!hasPainterId && !clearPainter && !hasInstallerIds) {
    throw mcpError(
      "ENTRADA_INVALIDA",
      "assign_order requiere al menos uno de 'painter_id', 'clear_painter' o 'installer_ids'.",
    );
  }
  if (hasPainterId && typeof args.painter_id !== "number") {
    throw mcpError("ENTRADA_INVALIDA", "'painter_id' debe ser un id numérico.");
  }
  const installerIds = hasInstallerIds ? (args.installer_ids as unknown[]) : [];
  if (hasInstallerIds && !installerIds.every((v) => typeof v === "number")) {
    throw mcpError("ENTRADA_INVALIDA", "'installer_ids' debe ser un arreglo de ids numéricos.");
  }

  await requireOfficeRole(id, "asignar pintor o instaladores");

  const execute = await getRpc();
  const rows = await execute<Array<AdvanceOrderRow & { cancelled_at: string | false }>>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [[["id", "=", orderId]], ["id", "name", "client_name", "stage_code", "cancelled_at", "painter_id", "installer_ids"]],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];
  // Ya pintada: Odoo paga la pintura en cuanto cambia el pintor (2-dic-2026).
  const paintedDoor = isPaintDone(order.stage_code) && !order.cancelled_at;
  const currentPainterId = Array.isArray(order.painter_id) ? order.painter_id[0] : null;

  const newPainterId = hasPainterId ? (args.painter_id as number) : null;
  const newInstallerIds = installerIds as number[];

  const names = await resolvePartnerNames(
    execute,
    id,
    [...(newPainterId ? [newPainterId] : []), ...newInstallerIds],
    "assign_order",
  );

  // Before anything is described or written: the people named must hold
  // the job. See assertPartnersHoldRole -- this is a money decision.
  if (newPainterId) {
    await assertPartnersHoldRole(execute, id, [newPainterId], "isPainter", "pintor", names);
  }
  if (hasInstallerIds && newInstallerIds.length) {
    await assertPartnersHoldRole(execute, id, newInstallerIds, "isInstaller", "instalador/a", names);
  }

  const messageParts = [`Orden ${order.name} (${order.client_name}):`];
  if (hasPainterId) {
    messageParts.push(`se asignará como pintor a ${names.get(newPainterId as number)}.`);
    if (paintedDoor && newPainterId !== currentPainterId) {
      messageParts.push(
        `La puerta ya pasó pintura: esto genera un pago borrador de pintura para ${names.get(newPainterId as number)} ` +
          "con su tarifa por SQF (si alguna pieza no tiene SQF, se genera al cargarlo)" +
          (currentPainterId ? `, y el borrador de ${m2oLabel(order.painter_id)} pasa a esta persona.` : "."),
      );
    }
  } else if (clearPainter) {
    messageParts.push(
      order.painter_id ? `se quitará el pintor actual (${m2oLabel(order.painter_id)}).` : "no tiene pintor asignado; no habrá cambio.",
    );
    if (paintedDoor && order.painter_id) {
      messageParts.push("Si su pago de pintura sigue en borrador, se quita también.");
    }
  }
  if (hasInstallerIds) {
    const label = newInstallerIds.length ? newInstallerIds.map((i) => names.get(i)).join(", ") : "(ninguno)";
    messageParts.push(`instaladores → ${label} (reemplaza el set actual).`);
  }

  return {
    message: messageParts.join(" "),
    extra: { order: order.name, client: order.client_name },
    execute: async () => {
      const vals: Record<string, unknown> = {};
      if (hasPainterId) vals.painter_id = newPainterId;
      if (clearPainter) vals.painter_id = false;
      if (hasInstallerIds) vals.installer_ids = [[6, 0, newInstallerIds]];

      await execute(id.uid, id.apiKey, "indigo.order", "write", [[orderId], vals], {});
      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: `Asignación actualizada: ${messageParts.slice(1).join(" ")}${AI_ORIGIN_SUFFIX}`,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function assignOrder(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("assign_order", args, id, () => planAssignOrder(args, id), now);
}

async function planScheduleInstall(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "schedule_install");
  const date = typeof args.installation_date === "string" ? args.installation_date.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw mcpError("ENTRADA_INVALIDA", "schedule_install requiere 'installation_date' en formato YYYY-MM-DD.");
  }
  const hasInstallerIds = Array.isArray(args.installer_ids);
  const installerIds = hasInstallerIds ? (args.installer_ids as unknown[]) : [];
  if (hasInstallerIds && !installerIds.every((v) => typeof v === "number")) {
    throw mcpError("ENTRADA_INVALIDA", "'installer_ids' debe ser un arreglo de ids numéricos.");
  }

  await requireOfficeRole(id, "programar una instalación");

  const execute = await getRpc();
  const rows = await execute<AdvanceOrderRow[]>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [[["id", "=", orderId]], ["id", "name", "client_name", "stage_code", "installer_ids"]],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];

  const newInstallerIds = installerIds as number[];
  const names = hasInstallerIds ? await resolvePartnerNames(execute, id, newInstallerIds, "schedule_install") : new Map();

  const messageParts = [`Orden ${order.name} (${order.client_name}): se programará la instalación para el ${date}.`];
  if (hasInstallerIds) {
    const label = newInstallerIds.length ? newInstallerIds.map((i) => names.get(i)).join(", ") : "(ninguno)";
    messageParts.push(`Instaladores → ${label} (reemplaza el set actual).`);
  }
  if (order.stage_code === "closed" || order.stage_code === "invoiced") {
    messageParts.push(`Aviso: esta orden ya está en '${order.stage_code}' — programar una instalación en este punto es inusual.`);
  }

  // Resolved HERE, in the plan, not inside execute(). It used to run after
  // confirmation wrapped in .catch(() => []) — so a failed lookup silently
  // dropped stage_id from the write, and the order got an installation date
  // while staying in whatever stage it was already in, with the tool
  // reporting success. "Programada" that never left the previous stage is
  // exactly the kind of quiet half-move that sends someone looking for a
  // door on the wrong board. Failing in the plan also means the preview is
  // never shown for something that cannot be carried out.
  const stages = await execute<Array<{ id: number }>>(
    id.uid,
    id.apiKey,
    "indigo.stage",
    "search_read",
    [[["code", "=", "install_scheduled"]], ["id"]],
    { limit: 1 },
  );
  const scheduledStageId = stages[0]?.id;
  if (!scheduledStageId) {
    throw mcpError(
      "ERROR_ODOO",
      "No se encontró la etapa 'Installation Scheduled' en Odoo, así que no se puede programar la instalación sin dejar la orden a medias. Avisa a soporte.",
    );
  }
  messageParts.push("La orden pasará a 'Installation Scheduled'.");

  return {
    message: messageParts.join(" "),
    extra: { order: order.name, client: order.client_name },
    execute: async () => {
      const vals: Record<string, unknown> = {
        installation_date: date,
        stage_id: scheduledStageId,
      };
      if (hasInstallerIds) vals.installer_ids = [[6, 0, newInstallerIds]];

      await execute(id.uid, id.apiKey, "indigo.order", "write", [[orderId], vals], {});
      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: `Instalación programada para <b>${date}</b>.${AI_ORIGIN_SUFFIX}`,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function scheduleInstall(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("schedule_install", args, id, () => planScheduleInstall(args, id), now);
}

async function planScheduleMeasurement(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "schedule_measurement");
  const date = typeof args.measurement_date === "string" ? args.measurement_date.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw mcpError("ENTRADA_INVALIDA", "schedule_measurement requiere 'measurement_date' en formato YYYY-MM-DD.");
  }

  await requireOfficeRole(id, "programar una medición");

  const execute = await getRpc();
  const rows = await execute<AdvanceOrderRow[]>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [[["id", "=", orderId]], ["id", "name", "client_name", "stage_code"]],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];

  const messageParts = [`Orden ${order.name} (${order.client_name}): se programará la medición para el ${date}.`];
  // A diferencia de schedule_install, NO se cambia de etapa: 'measure_pending'
  // ya es la etapa de una medicion sin hacer. Pero si la orden ni siquiera
  // esta ahi, la fecha se guardaria en una orden que nadie va a medir y no
  // apareceria en ninguna ruta -- avisar es mas util que rechazarlo, porque
  // adelantar la fecha antes de confirmar el diseño es legitimo.
  if (order.stage_code !== "measure_pending") {
    messageParts.push(
      `Aviso: la orden está en '${order.stage_code}', no en 'Measurement Pending', así que la fecha se guardará pero la visita no saldrá en la ruta hasta que la orden llegue a esa etapa.`,
    );
  }

  return {
    message: messageParts.join(" "),
    extra: { order: order.name, client: order.client_name },
    execute: async () => {
      await execute(id.uid, id.apiKey, "indigo.order", "write", [[orderId], { measurement_date: date }], {});
      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: `Medición programada para <b>${date}</b>.${AI_ORIGIN_SUFFIX}`,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function scheduleMeasurement(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("schedule_measurement", args, id, () => planScheduleMeasurement(args, id), now);
}

/** The three hold_cause values indigo.order accepts (Odoo 17.0.0.88.0+). */
export type HoldCause = "dealer" | "client" | "other";
const HOLD_CAUSES: HoldCause[] = ["dealer", "client", "other"];
const HOLD_CAUSE_LABEL: Record<HoldCause, string> = {
  dealer: "problema del dealer",
  client: "problema del cliente",
  other: "otro / sin clasificar",
};

/**
 * hold_order's 'cause' argument is required whenever action is 'hold' — a
 * hold with no cause is exactly the unclassifiable row Majela's 2026-08-15
 * request (item 3) exists to eliminate: free text can't be counted or
 * colored, so 'dealer' vs 'client' vs 'other' is what makes the "7 doors
 * blocked by the dealer" counter possible at all. indigo.order's own
 * _check_hold_requires_cause constraint would reject a bare write() too
 * (it's the actual enforcement, covering every caller including this one),
 * but validating it HERE first — before any RPC — gives the model a clean,
 * actionable error instead of a raw Odoo ValidationError, and (like
 * requireLineSqf above) makes this rule directly unit-testable without a
 * live Odoo behind it.
 */
export function requireHoldCause(args: Record<string, unknown>, action: "hold" | "release"): HoldCause | undefined {
  if (action === "release") return undefined;
  const raw = args.cause;
  if (typeof raw !== "string" || !HOLD_CAUSES.includes(raw as HoldCause)) {
    throw mcpError(
      "ENTRADA_INVALIDA",
      "hold_order requiere 'cause' ('dealer', 'client' u 'other') para poner una orden en espera — si la persona no dijo cuál es, pregúntale antes de llamar a esta herramienta en vez de adivinar.",
    );
  }
  return raw as HoldCause;
}

async function planHoldOrder(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "hold_order");
  const action = args.action;
  if (action !== "hold" && action !== "release") {
    throw mcpError("ENTRADA_INVALIDA", "hold_order requiere 'action' igual a 'hold' o 'release'.");
  }
  const cause = requireHoldCause(args, action);
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";

  await requireOfficeRole(id, "poner en espera o liberar una orden");

  const execute = await getRpc();
  const rows = await execute<Array<{ id: number; name: string; client_name: string; on_hold: boolean }>>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [[["id", "=", orderId]], ["id", "name", "client_name", "on_hold"]],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];

  const release = action === "release";
  let effectMessage: string;
  if (release) {
    effectMessage = order.on_hold
      ? "se liberará de la espera."
      : "no está en espera actualmente; esto no tendrá efecto.";
  } else {
    effectMessage = `se pondrá EN ESPERA (${HOLD_CAUSE_LABEL[cause!]})${reason ? ` — motivo: "${reason}"` : ""}.`;
  }

  const chatterBody = release
    ? "Orden liberada de espera."
    : `Movida a espera — ${HOLD_CAUSE_LABEL[cause!]}${reason ? `: ${reason}` : ""}.`;

  return {
    message: `Orden ${order.name} (${order.client_name}): ${effectMessage}`,
    extra: { order: order.name, client: order.client_name },
    execute: async () => {
      await execute(
        id.uid,
        id.apiKey,
        "indigo.order",
        "write",
        [
          [orderId],
          {
            on_hold: !release,
            hold_cause: release ? false : cause,
            hold_reason: release ? false : reason || false,
          },
        ],
        {},
      );
      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: `${chatterBody}${AI_ORIGIN_SUFFIX}`,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function holdOrder(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("hold_order", args, id, () => planHoldOrder(args, id), now);
}

async function planAddNote(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const orderId = requireOrderId(args, "add_note");
  const note = typeof args.note === "string" ? args.note.trim() : "";
  if (!note) throw mcpError("ENTRADA_INVALIDA", "add_note requiere 'note' (no vacío).");
  const hasIncidence = typeof args.incidence === "boolean";
  const incidence = args.incidence === true;

  await requireOfficeRole(id, "agregar una nota o incidencia");

  const execute = await getRpc();
  const rows = await execute<Array<{ id: number; name: string; client_name: string; notes: string | false }>>(
    id.uid,
    id.apiKey,
    "indigo.order",
    "search_read",
    [[["id", "=", orderId]], ["id", "name", "client_name", "notes"]],
    { limit: 1 },
  );
  if (!rows.length) throw mcpError("NO_ENCONTRADO", `No existe la orden ${orderId}.`);
  const order = rows[0];

  const messageParts = [`Orden ${order.name} (${order.client_name}): se agregará la nota "${note}".`];
  if (hasIncidence) {
    messageParts.push(incidence ? "Se marcará como INCIDENCIA ABIERTA." : "Se cerrará la incidencia abierta (si había alguna).");
  }

  return {
    message: messageParts.join(" "),
    extra: { order: order.name, client: order.client_name },
    execute: async () => {
      const existing = (order.notes || "") as string;
      // Fecha del taller (Miami), no la del contenedor -- que corre en UTC.
      // Una nota puesta a las 21:00 hora de Miami quedaba fechada al dia
      // siguiente, que es justo lo que hace dudar de una nota.
      const dateStr = shopDateString(new Date());
      const tag = hasIncidence && incidence ? " ⚠️ INCIDENT" : "";
      const line = `${dateStr}${tag}: ${note}`;

      // One write, not two. The incidence flag used to be a SECOND write
      // wrapped in .catch(() => undefined) -- so when the preview had just
      // promised "Se marcara como INCIDENCIA ABIERTA", the flag could fail
      // to land and the tool still reported success. An open incident that
      // silently is not open is worse than no incident at all: nobody goes
      // looking for it. Folding it into the same write makes the two halves
      // succeed or fail together, and a failure now propagates.
      const values: Record<string, unknown> = {
        notes: existing ? `${line}\n${existing}` : line,
      };
      if (hasIncidence) values.incidence = incidence;
      await execute(id.uid, id.apiKey, "indigo.order", "write", [[orderId], values], {});

      // Chatter stays best-effort: it duplicates what the note field now
      // already holds, so losing it costs presentation, not information.
      await execute(id.uid, id.apiKey, "indigo.order", "message_post", [[orderId]], {
        body: `${hasIncidence && incidence ? "⚠️ Incident: " : "Note: "}${note}${AI_ORIGIN_SUFFIX}`,
        message_type: "comment",
      }).catch(() => undefined);
    },
  };
}

async function addNote(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("add_note", args, id, () => planAddNote(args, id), now);
}

// ---------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------

/** indigo.order.line's door_type selection, verbatim from the addon. */
const DOOR_TYPES = ["SD", "DD", "sidelite"] as const;
type DoorType = (typeof DOOR_TYPES)[number];
const DOOR_TYPE_LABEL: Record<DoorType, string> = {
  SD: "puerta sencilla",
  DD: "puerta doble",
  sidelite: "puerta con sidelites",
};

/** indigo.order.line's color selection, verbatim from the addon. */
const LINE_COLORS = ["white", "bronze", "bronze_eco", "black", "custom"] as const;
type LineColor = (typeof LINE_COLORS)[number];

/** At most this many door entries in one create_order call. A dealer sheet
 *  carries a handful of lines; a number far above that is a malformed
 *  argument, not a real order, and each entry becomes an Odoo record. */
const MAX_DOORS_PER_ORDER = 20;

/**
 * Inches. Anything above this is a typo, not a door.
 *
 * Not an invented limit — measured against the 322 order lines in
 * production on 2026-09-15. The largest real panel is 72 x 103 in (a double
 * door). The only rows above that are two that are already wrong in their
 * data: one 25.875 x 665.813 (a 65.813 that got an extra digit) and one
 * 222 x 222. 120 in clears every genuine row by a wide margin and catches
 * both of those, which is exactly the shape of mistake a transcribed
 * measurement makes.
 */
const MAX_DIMENSION_IN = 120;

/** One door entry, already validated and normalised into Odoo line vals. */
export interface DoorSpec {
  door_type: DoorType;
  color: LineColor;
  design_code?: string;
  width?: number;
  height?: number;
  qty: number;
  glass_type?: string;
}

function invalidInput(message: string): never {
  throw mcpError("ENTRADA_INVALIDA", message);
}

/**
 * Validates create_order's `doors` argument into DoorSpecs. Pure — no Odoo,
 * no clock — so the rules below are unit-testable on their own, the same
 * reason requireHoldCause above is a separate function.
 *
 * Design codes are NOT resolved here (that needs a catalog read); this only
 * checks their shape. See planCreateOrder for the lookup.
 *
 * Why door_type and color are required but design and dimensions are not:
 * the panel's own "add a piece" route (src/app/api/orders/[id]/lines/
 * route.ts) demands a design and positive dimensions, because a human is
 * sitting in front of the form with the order already open. This tool is
 * fed by someone reading a sheet, where those two fields are precisely the
 * ones that do not survive the reading — measured on a real sheet, the same
 * image read four times gave three different fractions and three different
 * design codes, while the contact block came out identical every time. An
 * order with no dimensions yet is a normal order sitting in New Order; an
 * order with confident WRONG dimensions is a scrapped door. Type and color,
 * by contrast, are printed on the sheet, read cleanly, and are needed
 * before anyone can do anything with the door at all.
 */
export function parseOrderDoors(args: Record<string, unknown>): DoorSpec[] {
  const raw = args.doors;
  if (!Array.isArray(raw) || raw.length === 0) {
    invalidInput(
      "create_order requiere 'doors': una lista con al menos una puerta. Si la hoja solo trae ventanas (roller, hung, fixed), no hay nada que crear — Indigo decora puertas.",
    );
  }
  if (raw.length > MAX_DOORS_PER_ORDER) {
    invalidInput(
      `create_order acepta como maximo ${MAX_DOORS_PER_ORDER} puertas por orden y recibio ${raw.length}. Si de verdad son tantas, crea varias ordenes.`,
    );
  }

  return raw.map((entry, i) => {
    const pos = `La puerta ${i + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      invalidInput(`${pos} de 'doors' no es un objeto.`);
    }
    const d = entry as Record<string, unknown>;

    const doorType = d.door_type;
    if (typeof doorType !== "string" || !(DOOR_TYPES as readonly string[]).includes(doorType)) {
      invalidInput(`${pos} necesita 'door_type': 'SD' (sencilla), 'DD' (doble) o 'sidelite'.`);
    }
    const color = d.color;
    if (typeof color !== "string" || !(LINE_COLORS as readonly string[]).includes(color)) {
      invalidInput(
        `${pos} necesita 'color': ${LINE_COLORS.join(", ")}. No hay valor por defecto — una puerta pintada del color equivocado se pierde, asi que si la hoja no lo dice, preguntalo.`,
      );
    }

    const spec: DoorSpec = {
      door_type: doorType as DoorType,
      color: color as LineColor,
      qty: 1,
    };

    if (d.qty !== undefined) {
      if (typeof d.qty !== "number" || !Number.isInteger(d.qty) || d.qty < 1 || d.qty > 50) {
        invalidInput(`${pos} tiene un 'qty' invalido: debe ser un entero entre 1 y 50.`);
      }
      spec.qty = d.qty;
    }

    for (const dim of ["width", "height"] as const) {
      const v = d[dim];
      if (v === undefined) continue;
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        invalidInput(
          `${pos} tiene '${dim}' invalido: debe ser un numero de pulgadas mayor que cero, en decimal (24 7/8 se escribe 24.875).`,
        );
      }
      if (v > MAX_DIMENSION_IN) {
        invalidInput(
          `${pos} trae '${dim}' de ${v} pulgadas, y el panel mas grande que ha hecho Indigo mide 103. Eso no es una medida, es un error de transcripcion. Si la leiste de una foto, no la mandes: dejala fuera y ponla literal en 'notes'.`,
        );
      }
      spec[dim] = v;
    }
    // Half a size is worse than none: the door looks measured and isn't.
    if ((spec.width === undefined) !== (spec.height === undefined)) {
      invalidInput(
        `${pos} trae solo ${spec.width === undefined ? "el alto" : "el ancho"}: manda el ancho y el alto juntos, o ninguno de los dos.`,
      );
    }

    if (d.design_code !== undefined) {
      if (typeof d.design_code !== "string" || !d.design_code.trim()) {
        invalidInput(`${pos} tiene 'design_code' vacio. Omitelo si no lo sabes.`);
      }
      spec.design_code = d.design_code.trim();
    }
    if (d.glass_type !== undefined) {
      if (typeof d.glass_type !== "string") invalidInput(`${pos} tiene 'glass_type' que no es texto.`);
      const g = d.glass_type.trim();
      if (g) spec.glass_type = g;
    }

    return spec;
  });
}

export const MEASUREMENTS_FROM = ["person", "printed_sheet"] as const;
export type MeasurementsFrom = (typeof MEASUREMENTS_FROM)[number];

/**
 * Where the doors' measurements came from, when there are any. A person
 * who read them out, or a PRINTED dealer sheet (typed, like Lock Tight's
 * quote items). Handwriting is not a source: '24 7/8' and '24 1/8' look
 * alike there. The answer decides what the preview and the order say, so
 * the office knows which sizes still have to be checked against the paper.
 */
export function parseMeasurementsFrom(
  args: Record<string, unknown>,
  doors: DoorSpec[],
): MeasurementsFrom | undefined {
  if (!doors.some((d) => d.width !== undefined)) return undefined;
  const v = args.measurements_from;
  if (typeof v !== "string" || !(MEASUREMENTS_FROM as readonly string[]).includes(v)) {
    invalidInput(
      "Hay puertas con medidas: di de donde salieron con 'measurements_from': 'person' (te las dicto una persona) o 'printed_sheet' (las leiste de una hoja IMPRESA). Si la hoja esta escrita a mano, no mandes las medidas: van literales en 'notes'.",
    );
  }
  return v as MeasurementsFrom;
}

/** Trims an optional string argument, returning undefined for anything
 *  empty or absent, so a blank string never lands in Odoo as a value. */
function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") invalidInput(`create_order: '${key}' debe ser texto.`);
  const t = v.trim();
  return t ? t : undefined;
}

/**
 * Inches as a person writes them on a sheet: 24.875 -> "24 7/8". Used only
 * in the preview text, so whoever confirms sees the measurement in the form
 * they would recognise off the paper rather than as a decimal — a wrong
 * 24 1/8 is obvious next to the sheet; 24.125 is not.
 */
export function inchesLabel(value: number): string {
  const whole = Math.floor(value);
  // Sixteenths is the finest division that appears on their sheets.
  const sixteenths = Math.round((value - whole) * 16);
  if (sixteenths === 0) return String(whole);
  if (sixteenths === 16) return String(whole + 1);
  let num = sixteenths;
  let den = 16;
  while (num % 2 === 0) {
    num /= 2;
    den /= 2;
  }
  return `${whole} ${num}/${den}`;
}

/**
 * A client name reduced to a comparable key: lowercased, accents stripped,
 * punctuation dropped, tokens sorted. "SOTELO, GERMAN" and "German Sotelo"
 * both become "german sotelo".
 *
 * Used ONLY for comparison, never for storage. Their production data holds
 * every convention at once — "ADRIANA DIFEO", "Adeolu Adelekan",
 * "Allen, Thomas" — so rewriting an incoming name into one house style
 * would just add a fourth. The name goes in exactly as it was given; this
 * key is what makes the duplicate check see past the formatting.
 */
export function clientNameKey(name: string): string[] {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .sort();
}

/**
 * True when two client names are close enough to be the same person: the
 * same tokens, or one name's tokens wholly contained in the other's.
 *
 * The containment case is not hypothetical. Production holds both
 * "FREDERIC, VIERGENIE" and "FREDERIC, VIERGENIE L" as separate orders, and
 * "DORON SHERMAN repeticion" — someone typed the Spanish for "repeat" into
 * a client's name because they caught the double AFTER it was created.
 * Exact matching would miss the first pair, which is the kind this tool
 * makes more likely, not less: an agent that times out mid-create and
 * retries sends a name that differs by a keystroke.
 */
export function namesLookLikeSamePerson(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const [corto, largo] = a.length <= b.length ? [a, b] : [b, a];
  const set = new Set(largo);
  return corto.every((t) => set.has(t));
}

/**
 * Odoo's own ZIP extraction, mirrored from _zip_from_address in
 * addons/indigo_decors/models/indigo_order.py: the LAST run of five digits
 * wins, because the ZIP trails the state while the street number leads.
 * Reproduced rather than guessed at, so the preview can say what Odoo will
 * actually file — the ZIP drives the distance-based installation fee.
 */
export function zipFromAddress(address: string): string | null {
  const m = address.match(/(?<!\d)(\d{5})(?!\d)/g);
  return m && m.length ? m[m.length - 1] : null;
}

/**
 * What to tell the human about the ZIP, or null when it looks fine.
 *
 * Every one of the 312 orders in production sits in a 33xxx ZIP — Miami-
 * Dade, Broward, Palm Beach. So a ZIP outside that is either a genuinely
 * distant job worth a second look, or the failure Odoo's own docstring
 * records: an address written with no ZIP, where the five-digit STREET
 * NUMBER gets filed instead. That really happened ("17042 NW 10th ST ...
 * FL33028" landed a Pennsylvania ZIP), and 17042 is exactly what this
 * catches. A warning, never a block: they are free to take a job anywhere,
 * and a human is reading the preview.
 */
export function zipWarning(address: string | undefined): string | null {
  if (!address) return "sin direccion, asi que la orden no tendra ZIP y no se le podra calcular el cargo de instalacion";
  const zip = zipFromAddress(address);
  if (!zip) return "la direccion no trae un ZIP de 5 digitos: Odoo dejara la orden sin ZIP y sin cargo de instalacion";
  if (!zip.startsWith("33")) {
    return `de esa direccion Odoo va a sacar el ZIP ${zip}, y las 312 ordenes que existen estan todas en 33xxx (sur de Florida). Si la direccion no trae ZIP, lo que se esta tomando es el NUMERO DE LA CALLE`;
  }
  return null;
}

async function planCreateOrder(args: Record<string, unknown>, id: McpIdentity): Promise<WritePlan> {
  const dealerId = args.dealer_id;
  if (typeof dealerId !== "number" || !Number.isInteger(dealerId) || dealerId <= 0) {
    invalidInput("create_order requiere un 'dealer_id' numerico. Sacalo de list_dealers — nunca lo adivines.");
  }
  const clientName = optionalText(args, "client_name");
  if (!clientName) {
    invalidInput("create_order requiere 'client_name', el nombre del cliente final.");
  }
  const doors = parseOrderDoors(args);
  const measuredFrom = parseMeasurementsFrom(args, doors);

  // The same gate the panel's own POST /api/orders applies (manager or
  // office) — see this file's top doc comment on why it lives here too.
  await requireOfficeRole(id, "crear ordenes");

  const execute = await getRpc();

  // The dealer must exist AND actually be a dealer: res.partner also holds
  // contractors and plain contacts, and indigo.order's dealer_id domain
  // (is_indigo_dealer) would reject those anyway — catching it here turns a
  // raw Odoo domain error into something the caller can act on.
  const dealers = await execute<Array<{ id: number; name: string }>>(
    id.uid,
    id.apiKey,
    "res.partner",
    "search_read",
    [
      [
        ["id", "=", dealerId],
        ["is_indigo_dealer", "=", true],
      ],
      ["id", "name"],
    ],
    { limit: 1 },
  );
  if (!dealers.length) {
    throw mcpError(
      "NO_ENCONTRADO",
      `No existe un dealer con id ${dealerId}. Lista los dealers con list_dealers y usa un id de ahi.`,
    );
  }
  const dealer = dealers[0];

  // Resolve every design code that was passed, in one read. A code that is
  // not in the catalog is REJECTED rather than dropped: dealer sheets carry
  // the DEALER's own codes ('TD-SD-B59'), which look plausible and are not
  // catalog codes, and quietly creating the door with no design would hide
  // that the code was never understood.
  const codes = [...new Set(doors.map((d) => d.design_code).filter((c): c is string => !!c))];
  const designByCode = new Map<string, { id: number; name: string }>();
  if (codes.length) {
    const found = await execute<Array<{ id: number; code: string; name: string }>>(
      id.uid,
      id.apiKey,
      "indigo.design",
      "search_read",
      [[["code", "in", codes]], ["id", "code", "name"]],
      { limit: codes.length },
    );
    for (const d of found) designByCode.set(d.code, { id: d.id, name: d.name });
    const missing = codes.filter((c) => !designByCode.has(c));
    if (missing.length) {
      throw mcpError(
        "NO_ENCONTRADO",
        `Estos codigos de diseno no estan en el catalogo: ${missing.join(", ")}. Los del catalogo son del tipo 'ID07-SD' o 'CUSTOM-SD' — busca el correcto con list_designs. Si lo que tienes es el codigo del DEALER (los de la hoja, tipo 'TD-SD-B59'), ese no va aqui: quita 'design_code' y ponlo literal en 'notes'.`,
      );
    }
  }

  // Is this order already in the system? Nothing else here can create a
  // double, and this tool can: the confirm token is a stateless HMAC with
  // no replay protection (see ./confirm.ts), so an agent that retries after
  // a timeout re-presents a token that still verifies, and Odoo creates a
  // second order. The other six write tools are safe from that because they
  // act on an order that already exists; this one is not.
  //
  // This closes the replay hole as a side effect, and that depends on
  // WHERE the check sits: buildPlan re-runs on the confirm call too (see
  // runWriteTool), so a replayed token re-queries and finds the order the
  // first confirm just created. Do not hoist this lookup out of buildPlan
  // or cache it between preview and confirm — that would hand the replay
  // back the stale "no duplicates" answer from before the order existed.
  //
  // Narrowed server-side by the longest word in the name (usually the
  // surname), then compared properly in memory — an Odoo domain cannot
  // express "same tokens in any order".
  const claveNueva = clientNameKey(clientName);
  const tokenLargo = [...claveNueva].sort((a, b) => b.length - a.length)[0] ?? "";
  let duplicados: Array<{ id: number; name: string; client_name: string }> = [];
  if (tokenLargo.length >= 3) {
    const candidatos = await execute<Array<{ id: number; name: string; client_name: string }>>(
      id.uid,
      id.apiKey,
      "indigo.order",
      "search_read",
      [
        [
          ["dealer_id", "=", dealerId],
          ["client_name", "ilike", tokenLargo],
        ],
        ["id", "name", "client_name"],
      ],
      { limit: 20, order: "create_date desc" },
    );
    duplicados = candidatos.filter((o) =>
      namesLookLikeSamePerson(claveNueva, clientNameKey(o.client_name || "")),
    );
  }
  const permitirDuplicado = args.allow_duplicate === true;

  const orderVals: Record<string, unknown> = {
    dealer_id: dealerId,
    client_name: clientName,
    line_ids: doors.map((d) => {
      const line: Record<string, unknown> = {
        door_type: d.door_type,
        color: d.color,
        qty: d.qty,
      };
      if (d.design_code) line.design_id = designByCode.get(d.design_code)!.id;
      if (d.width !== undefined) line.width = d.width;
      if (d.height !== undefined) line.height = d.height;
      if (d.glass_type) line.glass_type = d.glass_type;
      return [0, 0, line];
    }),
  };
  for (const key of ["client_phone", "client_address", "client_email", "dealer_ref", "customer_po", "notes"]) {
    const v = optionalText(args, key);
    if (v !== undefined) orderVals[key] = v;
  }
  // La nota va fechada y con origen, igual que las de add_note: ese campo es
  // el registro de la orden y se lee con lo que se escriba despues. La
  // primera orden creada con esta herramienta (IND/2026/00389, 17-sep) dejo
  // un bloque suelto de 700 caracteres que ademas incluia avisos dirigidos al
  // operario, y Majela pidio poder borrarlo. Ahora ademas se puede editar
  // desde la ficha de la orden.
  if (typeof orderVals.notes === "string") {
    orderVals.notes = `${shopDateString(new Date())} · de la hoja del dealer: ${orderVals.notes}`;
  }
  // Sizes read off the printed sheet are on the order, and the order says
  // so: whoever takes it to CNC checks them against the paper first.
  if (measuredFrom === "printed_sheet") {
    const aviso = "Medidas leidas de la hoja impresa por el asistente: verificar contra la hoja antes de CNC.";
    orderVals.notes = orderVals.notes ? `${orderVals.notes}
${aviso}` : `${shopDateString(new Date())} · ${aviso}`;
  }

  // The preview has to show every value about to be written, not a summary
  // of them: it is the only place a human sees a misread phone number or a
  // wrong color before it becomes a door. Whatever is blank gets named too,
  // so nobody assumes the sheet's measurement made it in.
  const detalle = doors
    .map((d, i) => {
      const partes = [DOOR_TYPE_LABEL[d.door_type], d.color];
      partes.push(d.design_code ? `diseno ${d.design_code}` : "sin diseno asignado");
      if (d.width !== undefined && d.height !== undefined) {
        partes.push(
          `ancho ${inchesLabel(d.width)} x alto ${inchesLabel(d.height)} in` +
            (measuredFrom === "printed_sheet" ? " (de la hoja impresa)" : " (dictadas por una persona)"),
        );
      } else {
        partes.push("SIN MEDIDAS (se completan en Odoo)");
      }
      if (d.qty > 1) partes.push(`x${d.qty}`);
      if (d.glass_type) partes.push(`vidrio ${d.glass_type}`);
      return `  ${i + 1}. ${partes.join(" | ")}`;
    })
    .join("\n");

  const contacto = [
    `  Cliente: ${clientName}`,
    `  Telefono: ${orderVals.client_phone ?? "(vacio)"}`,
    `  Direccion: ${orderVals.client_address ?? "(vacio)"}`,
    `  Email: ${orderVals.client_email ?? "(vacio)"}`,
    `  Ref. del dealer: ${orderVals.dealer_ref ?? "(vacio)"}`,
    `  Orden de compra: ${orderVals.customer_po ?? "(vacio)"}`,
  ].join("\n");

  const puertas = doors.reduce((n, d) => n + d.qty, 0);
  const extra: Record<string, unknown> = { dealer: dealer.name, client: clientName, doors: puertas };
  if (measuredFrom) extra.measurements_from = measuredFrom;

  const avisos: string[] = [];
  if (measuredFrom === "printed_sheet") {
    avisos.push(
      "  MEDIDAS DE LA HOJA: se leyeron de la hoja impresa. Comparalas una por una con la hoja antes de confirmar; la orden queda marcada para verificarlas antes de CNC.",
    );
  }
  // Their panels are taller than wide (79 5/16 x 26 3/4 is alto x ancho):
  // a door that comes out wider than tall almost surely has them swapped.
  const alReves = doors
    .map((d, i) => (d.width !== undefined && d.height !== undefined && d.width > d.height ? i + 1 : 0))
    .filter(Boolean);
  if (alReves.length) {
    avisos.push(
      `  ANCHO Y ALTO: en la${alReves.length === 1 ? " puerta" : "s puertas"} ${alReves.join(", ")} el ancho es mayor que el alto. Los paneles son mas altos que anchos: revisa si estan al reves.`,
    );
  }
  const zipAviso = zipWarning(orderVals.client_address as string | undefined);
  if (zipAviso) avisos.push(`  AVISO ZIP: ${zipAviso}.`);
  if (duplicados.length) {
    const lista = duplicados.map((o) => `${o.name} (${o.client_name})`).join(", ");
    avisos.push(
      permitirDuplicado
        ? `  DUPLICADO ACEPTADO: ${dealer.name} ya tiene ${lista}. Se va a crear igual porque se paso allow_duplicate.`
        : `  YA EXISTE: ${dealer.name} ya tiene ${lista}. Esto NO se va a crear. Si de verdad es un trabajo distinto del mismo cliente, preguntaselo a la persona y vuelve a llamar con allow_duplicate: true.`,
    );
  }
  if (duplicados.length) extra.existing_orders = duplicados.map((o) => o.name);

  return {
    message:
      `crear una orden nueva para ${dealer.name}, en etapa New Order, con ${puertas} ` +
      `puerta${puertas === 1 ? "" : "s"}:\n${contacto}\n${detalle}` +
      `\n  Notas: ${orderVals.notes ?? "(vacias)"}` +
      (avisos.length ? `\n${avisos.join("\n")}` : "") +
      `\nRevisa cada dato contra la hoja antes de confirmar: desde aqui no se puede deshacer.`,
    extra,
    execute: async () => {
      // Checked here and not earlier on purpose: buildPlan runs for the
      // preview too, and the preview is exactly where a human needs to SEE
      // the clash. Throwing during buildPlan would hide it behind an error.
      if (duplicados.length && !permitirDuplicado) {
        throw mcpError(
          "ENTRADA_INVALIDA",
          `No se creo nada: ${dealer.name} ya tiene ${duplicados.map((o) => `${o.name} (${o.client_name})`).join(", ")}. Si es el mismo trabajo, ya esta cargado. Si de verdad es otro distinto para el mismo cliente, confirmalo con la persona y vuelve a llamar con allow_duplicate: true.`,
        );
      }
      const newId = await execute<number>(id.uid, id.apiKey, "indigo.order", "create", [orderVals], {});
      extra.order_id = newId;
      const rows = await execute<Array<{ id: number; name: string }>>(
        id.uid,
        id.apiKey,
        "indigo.order",
        "read",
        [[newId], ["name"]],
        {},
      );
      if (rows.length) extra.order = rows[0].name;
    },
  };
}

async function createOrder(args: Record<string, unknown>, id: McpIdentity, now: number) {
  return runWriteTool("create_order", args, id, () => planCreateOrder(args, id), now);
}

// ---------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  id: McpIdentity,
): Promise<unknown> {
  try {
    return await dispatchTool(name, args, id);
  } catch (e) {
    throw toMcpToolError(e);
  }
}

async function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  id: McpIdentity,
): Promise<unknown> {
  // Read-only tools have no clock dependency; write tools need `now` for
  // their confirm-token issue/verify — Date.now() read exactly once here,
  // at the actual dispatch boundary, not inside each tool. Tests reach the
  // token logic deterministically instead via runWriteTool() directly
  // (see tools.test.ts), which takes `now` as an explicit argument.
  const now = Date.now();
  switch (name) {
    case "today_board":
      return todayBoard(args, id);
    case "find_orders":
      return findOrders(args, id);
    case "get_order":
      return getOrder(args, id);
    case "list_stages":
      return listStages(args, id);
    case "list_dealers":
      return listDealers(args, id);
    case "list_designs":
      return listDesigns(args, id);
    case "list_people":
      return listPeople(args, id);
    case "query_data":
      return queryData(args, id);
    case "advance_order":
      return advanceOrder(args, id, now);
    case "assign_order":
      return assignOrder(args, id, now);
    case "schedule_install":
      return scheduleInstall(args, id, now);
    case "schedule_measurement":
      return scheduleMeasurement(args, id, now);
    case "hold_order":
      return holdOrder(args, id, now);
    case "add_note":
      return addNote(args, id, now);
    case "create_order":
      return createOrder(args, id, now);
    default:
      if (PHOTO_NAMES.has(name)) {
        const execute = await getRpc();
        return runPhotoTool(name, args, id, now, (method, values) =>
          execute(id.uid, id.apiKey, "indigo.catalog.draft", method, values, {}));
      }
      if (INVOICE_TOOL_NAMES.has(name)) return runInvoiceTool(name, args, id, now);
      // Unreachable via the MCP transport today (route.ts only ever calls
      // this with a literal def.name from TOOL_DEFS), but runTool is
      // exported and directly testable, so this still honors the same
      // error contract rather than a bare Error.
      throw mcpError("ENTRADA_INVALIDA", `Herramienta no reconocida: '${name}'.`);
  }
}

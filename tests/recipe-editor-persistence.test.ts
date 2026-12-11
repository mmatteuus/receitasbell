import { beforeEach, expect, test, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { RecipeRecord } from "../src/lib/recipes/types";

const { rows, audit, payments } = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  audit: vi.fn(),
  payments: vi.fn(),
}));

vi.mock("../src/server/integrations/supabase/client.js", () => ({
  supabaseAdmin: {
    from(table: string) {
      if (table !== "recipes") throw new Error("Unexpected table: " + table);
      const where: [string, unknown][] = [];
      let patch: Record<string, unknown> | undefined;
      const find = () => rows.find((row) => where.every(([key, value]) => row[key] === value));
      const query = {
        select: () => query,
        eq(key: string, value: unknown) {
          where.push([key, value]);
          return query;
        },
        insert(input: Record<string, unknown>) {
          rows.push({ id: "test-recipe", access_tier: "free", is_active: true, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) });
          return query;
        },
        update(input: Record<string, unknown>) {
          patch = input;
          return query;
        },
        async single() {
          const row = find();
          if (row && patch) Object.assign(row, patch);
          return { data: row, error: row ? null : new Error("Recipe not found") };
        },
        async maybeSingle() {
          return { data: find() ?? null, error: null };
        },
      };
      return query;
    },
  },
}));

vi.mock("../src/server/tenancy/resolver.js", () => ({
  requireTenantFromRequest: async (req: VercelRequest) => ({
    tenant: { id: req.headers["x-test-tenant"] },
  }),
}));
vi.mock("../src/server/admin/guards.js", () => ({
  requireAdminAccess: async () => ({ type: "session", userId: "test-editor" }),
}));
vi.mock("../src/server/security/csrf.js", () => ({ requireCsrf: vi.fn() }));
vi.mock("../src/server/audit/repo.js", () => ({ logAuditEvent: audit }));
vi.mock("../src/server/auth/sessions.js", () => ({ getUserSession: async () => null }));
vi.mock("../src/server/payments/providers/stripe/productSync.js", () => ({
  syncStripeProduct: payments,
}));

import adminRecipes from "../api_handlers/admin/recipes";
import publicRecipe from "../api_handlers/public/recipes/[slug]";

function makeRequest(method: string, url: string, body?: unknown, tenant = "test-bell") {
  return { method, url, query: {}, headers: { "x-test-tenant": tenant }, body } as unknown as VercelRequest;
}

function makeResponse() {
  const headers = new Map<string, unknown>();
  const result: { status?: number; body?: { recipe: RecipeRecord } } = {};
  const res = {
    status(value: number) {
      result.status = value;
      return this;
    },
    json(value: typeof result.body) {
      result.body = value;
      return this;
    },
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
  };
  return { res: res as unknown as VercelResponse, result };
}

beforeEach(() => {
  rows.length = 0;
});

test("persiste ingredientes, passos e rendimento de uma receita editorial gratuita", async () => {
  const recipe = {
    title: "Panqueca de banana e aveia",
    slug: "panqueca-de-banana-e-aveia",
    description: "Uma receita simples de frigideira.",
    status: "published",
    priceBRL: null,
    servings: 2,
    fullIngredients: ["1 banana madura", "1 ovo", "3 colheres de sopa de aveia"],
    fullInstructions: ["Amasse a banana.", "Misture com o ovo e a aveia.", "Doure dos dois lados."],
  };
  const admin = makeResponse();
  await adminRecipes(makeRequest("POST", "/api/admin/recipes", recipe), admin.res);
  expect(admin.result.status).toBe(201);
  expect(rows[0]).toMatchObject({
    tenant_id: "test-bell",
    access_tier: "free",
    ingredients_json: recipe.fullIngredients,
    instructions_text: recipe.fullInstructions.join("\n"),
    servings: 2,
  });
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({
    actorId: "test-editor",
    tenantId: "test-bell",
    action: "create_recipe",
  }));

  const read = makeResponse();
  await publicRecipe(makeRequest("GET", "/api/public/recipes/item?slug=" + recipe.slug), read.res);
  expect(read.result.status).toBe(200);
  expect(read.result.body?.recipe).toMatchObject({
    hasAccess: true,
    fullIngredients: recipe.fullIngredients,
    fullInstructions: recipe.fullInstructions,
    servings: 2,
  });

  const update = makeResponse();
  await adminRecipes(makeRequest("PATCH", "/api/admin/recipes?id=test-recipe", {
    fullInstructions: ["Misture os ingredientes e doure dos dois lados."],
    servings: 3,
  }), update.res);
  expect(update.result.status).toBe(200);
  expect(rows[0]).toMatchObject({
    ingredients_json: recipe.fullIngredients,
    instructions_text: "Misture os ingredientes e doure dos dois lados.",
    servings: 3,
  });

  const otherTenant = makeResponse();
  await publicRecipe(makeRequest("GET", "/api/public/recipes/item?slug=" + recipe.slug, undefined, "test-other"), otherTenant.res);
  expect(otherTenant.result.status).toBe(404);
  expect(payments).not.toHaveBeenCalled();
});

test("novos campos editoriais não sobrescrevem ingredientes ou preparo de item pago", async () => {
  const before = {
    id: "test-paid",
    tenant_id: "test-bell",
    access_tier: "paid",
    slug: "test-paid",
    status: "published",
    ingredients_json: ["ingrediente fictício"],
    instructions_text: "passo fictício",
    servings: 2,
  };
  rows.push({ ...before });

  const admin = makeResponse();
  await adminRecipes(makeRequest("PATCH", "/api/admin/recipes?id=test-paid", {
    fullIngredients: ["não usar"],
    fullInstructions: ["não usar"],
    servings: 4,
  }), admin.res);
  expect(admin.result.status).toBe(200);
  expect(rows[0]).toMatchObject(before);

  const visit = makeResponse();
  await publicRecipe(makeRequest("GET", "/api/public/recipes/item?slug=test-paid"), visit.res);
  expect(visit.result.status).toBe(200);
  expect(visit.result.body?.recipe).toMatchObject({
    hasAccess: false,
    fullIngredients: [],
    fullInstructions: [],
  });
  expect(payments).not.toHaveBeenCalled();
});

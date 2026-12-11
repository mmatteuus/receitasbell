import { expect, test, vi } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import type { RecipeRecord } from "../src/lib/recipes/types";

const { listRecipes, getRecipeBySlug } = vi.hoisted(() => ({
  listRecipes: vi.fn(),
  getRecipeBySlug: vi.fn(),
}));

vi.mock("../src/server/recipes/repo.js", () => ({ listRecipes, getRecipeBySlug }));
vi.mock("../src/server/tenancy/resolver.js", () => ({
  requireTenantFromRequest: async () => ({ tenant: { id: "test-bell" } }),
}));
vi.mock("../src/server/auth/sessions.js", () => ({
  getUserSession: async (req: VercelRequest) => {
    const userId = req.headers["x-test-user"];
    return userId ? { userId } : null;
  },
}));

import catalog from "../api_handlers/public/catalog";
import detail from "../api_handlers/public/recipes/[slug]";

function request(url: string, user?: string) {
  return { method: "GET", url, query: {}, headers: { "x-test-user": user } } as unknown as VercelRequest;
}

function response() {
  const headers = new Map<string, unknown>();
  const state: {
    status: number;
    body?: { recipe?: RecipeRecord; recipes?: RecipeRecord[]; items?: RecipeRecord[] };
  } = { status: 0 };
  const res = {
    status(value: number) {
      state.status = value;
      return this;
    },
    json(value: typeof state.body) {
      state.body = value;
      return this;
    },
    setHeader: (k: string, v: unknown) => headers.set(k.toLowerCase(), v),
    getHeader: (k: string) => headers.get(k.toLowerCase()),
  };
  return { res: res as unknown as VercelResponse, state, headers };
}

const content = {
  fullIngredients: ["ingrediente fictício"],
  fullInstructions: ["modo de preparo fictício"],
  videoUrl: "https://example.com/video-ficticio",
};
const hidden = { fullIngredients: [], fullInstructions: [], videoUrl: null };
const paid = { slug: "test-paid", accessTier: "paid", priceBRL: 12, ...content };
const free = { slug: "test-free", accessTier: "free", ...content };

test("catálogo cacheado mascara conteúdo pago, mantendo os campos e receitas grátis", async () => {
  listRecipes.mockResolvedValue([paid, free]);
  for (const user of [undefined, "test-buyer"]) {
    const visit = response();
    await catalog(request("/api/public/catalog", user), visit.res);
    expect(visit.state.status).toBe(200);
    expect(visit.headers.get("cache-control")).toMatch(/^public/);
    expect(visit.state.body?.items).toEqual(visit.state.body?.recipes);
    expect(visit.state.body?.recipes).toMatchObject([
      { slug: "test-paid", accessTier: "paid", priceBRL: 12, ...hidden },
      free,
    ]);
    expect(paid.fullIngredients).toEqual(content.fullIngredients);
  }
});

test("detalhe pago mantém autorização individual e não entra no cache público", async () => {
  getRecipeBySlug.mockImplementation(async (_tenant, _slug, user) => (
    { ...paid, hasAccess: user === "test-buyer" }
  ));
  for (const [user, hasAccess] of [["test-no-purchase", false], ["test-buyer", true]] as const) {
    const visit = response();
    await detail(request("/api/public/recipes/item?slug=test-paid", user), visit.res);
    expect(getRecipeBySlug).toHaveBeenLastCalledWith("test-bell", "test-paid", user);
    expect(visit.state.status).toBe(200);
    expect(visit.headers.get("cache-control")).toMatch(/^no-store/);
    expect(visit.state.body?.recipe).toMatchObject({ hasAccess, ...(hasAccess ? content : hidden) });
  }
});

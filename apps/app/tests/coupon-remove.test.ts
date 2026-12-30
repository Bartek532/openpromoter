import { apiKey, auditLog, commission, promoCode, referral } from "@openpromoter/db";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET } from "@/app/api/v1/[...path]/route";
import { sha256 } from "@/lib/crypto";
import { createId } from "@/lib/id";
import { SYSTEM } from "@/server/audit";
import { db } from "@/server/db";
import { ingest } from "@/server/ingest";
import { createPromoCode, removePromoCode } from "@/server/partners";
import { addPartner, evt, fixture, payment } from "./helpers";

const stripe = vi.hoisted(() => ({ connected: true, update: vi.fn() }));
vi.mock("@/server/stripe-service", async (orig) => ({
  ...(await orig<typeof import("@/server/stripe-service")>()),
  stripeFor: async () =>
    stripe.connected ? { stripe: { promotionCodes: { update: stripe.update } } } : null,
}));

async function setup(externalId: string | null = null) {
  const f = await fixture();
  const a = await addPartner(f.program.id, f.ws.id);
  const b = await addPartner(f.program.id, f.ws.id);
  const code = (await createPromoCode(f.program.id, a.id, "SAVE20", externalId))!;
  return { ...f, a, b, code };
}
const codeRow = (id: string) => db().select().from(promoCode).where(eq(promoCode.id, id));

beforeEach(() => {
  stripe.connected = true;
  stripe.update.mockReset().mockResolvedValue({});
});

describe("removing a coupon code", () => {
  it("stops crediting new customers, keeps the old ones and frees the code", async () => {
    const s = await setup();
    const pay = (c: string, promo?: string) =>
      ingest(s.ws.id, "stripe", evt([payment(c, { attribution: { promoCode: promo } })]));
    const owner = async (c: string) =>
      (
        await db()
          .select({ id: referral.partnerId })
          .from(referral)
          .where(and(eq(referral.programId, s.program.id), eq(referral.externalCustomerId, c)))
      )[0]?.id;

    await pay("cus_old", "SAVE20");
    await removePromoCode(s.program, s.a.id, s.code.id, SYSTEM);
    await pay("cus_none", "SAVE20");
    expect(await owner("cus_none")).toBeUndefined();

    expect(await createPromoCode(s.program.id, s.b.id, "save20")).not.toBeNull();
    await pay("cus_new", "SAVE20");
    expect(await owner("cus_new")).toBe(s.b.id);

    // a renewal of the first customer still pays the first partner
    await pay("cus_old", "SAVE20");
    expect(await owner("cus_old")).toBe(s.a.id);
    expect(await db().select().from(commission).where(eq(commission.partnerId, s.a.id))).toHaveLength(2);
    const [log] = await db().select().from(auditLog).where(eq(auditLog.workspaceId, s.ws.id));
    expect(log).toMatchObject({ action: "coupon_code.remove", targetId: s.a.id });
  });

  it("leaves the Stripe code active unless asked", async () => {
    const s = await setup("promo_1");
    await removePromoCode(s.program, s.a.id, s.code.id, SYSTEM);
    expect(stripe.update).not.toHaveBeenCalled();
    const again = (await createPromoCode(s.program.id, s.a.id, "SAVE20", "promo_1"))!;
    await removePromoCode(s.program, s.a.id, again.id, SYSTEM, true);
    expect(stripe.update).toHaveBeenCalledWith("promo_1", { active: false });
    expect(await codeRow(again.id)).toHaveLength(0);
  });

  it("keeps the code when Stripe refuses or isn't connected, but not when Stripe no longer has it", async () => {
    const s = await setup("promo_1");
    const remove = () => removePromoCode(s.program, s.a.id, s.code.id, SYSTEM, true);
    stripe.update.mockRejectedValueOnce(new Error("no permission"));
    await expect(remove()).rejects.toThrow(/no permission/);
    stripe.connected = false;
    await expect(remove()).rejects.toThrow(/isn't connected/);
    expect(await codeRow(s.code.id)).toHaveLength(1);
    stripe.connected = true;
    stripe.update.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "resource_missing" }));
    await remove();
    expect(await codeRow(s.code.id)).toHaveLength(0);
  });

  it("lists and removes over the API, only with the scope and only the partner's own codes", async () => {
    const s = await setup("promo_1");
    const other = await setup();
    const key = async (scopes: string[]) => {
      const raw = `op_test_${createId("key")}`;
      await db()
        .insert(apiKey)
        .values({
          id: createId("key"),
          workspaceId: s.ws.id,
          name: "t",
          prefix: raw.slice(0, 12),
          hash: sha256(raw),
          scopes,
        });
      return raw;
    };
    const call = async (fn: typeof GET, k: string, path: string, qs = "") => {
      const r = await fn(
        new Request(`http://x/api/v1/${path}${qs}`, { headers: { authorization: `Bearer ${k}` } }),
        { params: Promise.resolve({ path: path.split("/") }) },
      );
      return { status: r.status, json: await r.json() };
    };
    const read = await key(["read"]);
    const write = await key(["read", "partners:write"]);
    const base = `partners/${s.a.id}/coupon-codes`;
    // DELETE and GET are one handler that routes on req.method
    const del = (k: string, path: string, qs = "") =>
      call(
        ((req: Request, c: Parameters<typeof DELETE>[1]) =>
          DELETE(new Request(req, { method: "DELETE" }), c)) as typeof GET,
        k,
        path,
        qs,
      );

    expect((await call(GET, read, base)).json.data).toMatchObject([
      { id: s.code.id, code: "SAVE20", stripePromotionCodeId: "promo_1" },
    ]);
    expect((await del(read, `${base}/${s.code.id}`)).status).toBe(403);
    expect((await del(write, `partners/${s.b.id}/coupon-codes/${s.code.id}`)).status).toBe(404);
    expect((await del(write, `partners/${other.a.id}/coupon-codes/${other.code.id}`)).status).toBe(404);
    expect((await del(write, `${base}/${s.code.id}`, "?deactivateInStripe=yes")).status).toBe(400);
    stripe.connected = false;
    expect((await del(write, `${base}/${s.code.id}`, "?deactivateInStripe=true")).status).toBe(400);
    stripe.connected = true;
    expect(await del(write, `${base}/${s.code.id}`, "?deactivateInStripe=true")).toEqual({
      status: 200,
      json: { id: s.code.id, code: "SAVE20", deactivatedInStripe: true },
    });
    expect((await call(GET, read, base)).json.data).toEqual([]);
    expect(await codeRow(other.code.id)).toHaveLength(1);
  });
});

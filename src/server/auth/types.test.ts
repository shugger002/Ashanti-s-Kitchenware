import assert from "node:assert/strict";
import test from "node:test";
import { deskHome, hasPermission, isDeveloper, normalizeAdminRoles } from "@/server/auth/types";

test("only the developer role can open operations", () => {
  assert.equal(hasPermission(["developer"], "ops.write"), true);
  assert.equal(hasPermission(["super_admin"], "ops.write"), false);
  assert.equal(hasPermission(["store_admin"], "ops.write"), false);
  assert.equal(hasPermission(["super_admin", "developer"], "ops.write"), true);
});

test("developer can run the shop from the phone desk", () => {
  assert.equal(hasPermission(["developer"], "orders.read"), true);
  assert.equal(hasPermission(["developer"], "products.write"), true);
  assert.equal(hasPermission(["developer"], "inventory.write"), true);
  assert.equal(hasPermission(["developer"], "settings.write"), true);
  assert.equal(hasPermission(["developer"], "users.write"), true);
  assert.equal(hasPermission(["developer"], "payments.capture"), true);
  assert.equal(hasPermission(["store_admin"], "ops.write"), false);
});

test("normalizeAdminRoles keeps developer from a postgres array", () => {
  assert.deepEqual(normalizeAdminRoles(["developer"]), ["developer"]);
  assert.deepEqual(normalizeAdminRoles("{developer}"), ["developer"]);
  assert.deepEqual(normalizeAdminRoles(["{developer}"]), ["developer"]);
  assert.deepEqual(normalizeAdminRoles("developer"), ["developer"]);
  assert.equal(hasPermission("{developer}", "ops.write"), true);
  assert.equal(isDeveloper(["developer"]), true);
});

test("cashiers work the till and nothing else", () => {
  assert.equal(hasPermission(["cashier"], "pos.sell"), true);
  assert.equal(hasPermission(["cashier"], "pos.wholesale"), true);
  assert.equal(hasPermission(["cashier"], "pos.approve"), false);
  assert.equal(hasPermission(["cashier"], "orders.read"), false);
  assert.equal(hasPermission(["cashier"], "reports.read"), false);
  assert.equal(hasPermission(["cashier"], "wholesale.read"), false);
  assert.equal(hasPermission(["cashier"], "products.read"), false);
  assert.equal(hasPermission(["store_admin"], "pos.approve"), true);
  assert.equal(hasPermission(["order_manager"], "pos.approve"), false);
  assert.equal(deskHome(["cashier"]), "/admin/pos");
  assert.equal(deskHome(["store_admin"]), "/admin");
});

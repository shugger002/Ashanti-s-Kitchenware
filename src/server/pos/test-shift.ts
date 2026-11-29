import { query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { getOpenShift, openShift } from "@/server/pos/shifts";

/** For database tests: till sales need an open shift. Only removes a shift the test opened itself. */
export async function ensureTestShift(userId: string): Promise<{ id: string; created: boolean }> {
  const existing = await getOpenShift(userId);
  if (existing) return { id: existing.id, created: false };
  return { id: (await openShift(userId, 0)).id, created: true };
}

export async function dropTestShift(shift: { id: string; created: boolean } | null) {
  if (!shift?.created) return;
  await query(sql`DELETE FROM cash_movements WHERE shift_id = ${shift.id}`);
  await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ${shift.id}`);
  await query(sql`DELETE FROM shifts WHERE id = ${shift.id}`);
}

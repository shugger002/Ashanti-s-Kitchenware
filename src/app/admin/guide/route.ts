import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { requireUser } from "@/server/auth/authorize";

export async function GET() {
  await requireUser();
  const bytes = await readFile(path.join(process.cwd(), "docs", "ashanti-admin-guide.pdf"));
  return new NextResponse(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="ashanti-admin-guide.pdf"',
      "Cache-Control": "private, no-store",
    },
  });
}

import { requirePermission } from "@/server/auth/authorize";
import { createCustomerAction } from "@/app/admin/wholesale/actions";
import { adminButton, AdminPageHeader, AdminSection, BackLink } from "@/components/admin/ui";
import { FormMessage, WholesaleCustomerFields } from "@/components/admin/wholesale-customer-fields";

export default async function NewWholesaleCustomerPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [, params] = await Promise.all([requirePermission("wholesale.write"), searchParams]);
  return (
    <div>
      <BackLink href="/admin/wholesale">← Wholesale customers</BackLink>
      <AdminPageHeader
        title="Add a wholesale customer"
        description="A shop or business that buys in bulk. New customers start with no credit; the owner or a manager sets a credit limit after saving."
      />
      <form action={createCustomerAction} className="mt-8 max-w-2xl">
        <AdminSection title="Business details">
          <FormMessage error={params.error} />
          <WholesaleCustomerFields />
          <button className={adminButton("mt-5")} type="submit">
            Save customer
          </button>
        </AdminSection>
      </form>
    </div>
  );
}

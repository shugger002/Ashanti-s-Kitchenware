type Values = {
  businessName?: string;
  contactName?: string;
  phone?: string;
  email?: string | null;
  taxId?: string | null;
  addressLine1?: string | null;
  city?: string | null;
  region?: string | null;
  notes?: string | null;
};

export function WholesaleCustomerFields({ values = {}, narrow = false }: { values?: Values; narrow?: boolean }) {
  return (
    <div className={narrow ? "flex flex-col gap-3" : "grid gap-3 sm:grid-cols-2"}>
      <label className="block text-sm sm:col-span-2">
        Business name
        <input
          name="businessName"
          required
          minLength={2}
          maxLength={160}
          defaultValue={values.businessName}
          className="input mt-1"
          placeholder="Adjoa's Kitchen Supplies"
        />
      </label>
      <label className="block text-sm">
        Contact person
        <input name="contactName" required minLength={2} maxLength={120} defaultValue={values.contactName} className="input mt-1" />
      </label>
      <label className="block text-sm">
        Phone
        <input
          name="phone"
          required
          inputMode="tel"
          autoComplete="off"
          defaultValue={values.phone}
          className="input mt-1"
          placeholder="024 123 4567"
        />
      </label>
      <label className="block text-sm">
        Email (optional)
        <input name="email" type="email" maxLength={200} defaultValue={values.email ?? ""} className="input mt-1" />
      </label>
      <label className="block text-sm">
        Tax number (optional)
        <input name="taxId" maxLength={40} defaultValue={values.taxId ?? ""} className="input mt-1" />
      </label>
      <label className="block text-sm sm:col-span-2">
        Address (optional)
        <input name="addressLine1" maxLength={200} defaultValue={values.addressLine1 ?? ""} className="input mt-1" />
      </label>
      <label className="block text-sm">
        Town (optional)
        <input name="city" maxLength={80} defaultValue={values.city ?? ""} className="input mt-1" />
      </label>
      <label className="block text-sm">
        Region (optional)
        <input name="region" maxLength={80} defaultValue={values.region ?? ""} className="input mt-1" />
      </label>
      <label className="block text-sm sm:col-span-2">
        Notes for staff (optional)
        <textarea name="notes" maxLength={1000} rows={3} defaultValue={values.notes ?? ""} className="input mt-1 h-auto py-2" />
      </label>
    </div>
  );
}

export function FormMessage({ error, success }: { error?: string; success?: string }) {
  if (error) {
    return (
      <p className="mb-4 border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent" role="alert">
        {error}
      </p>
    );
  }
  if (success) {
    return (
      <p className="mb-4 border border-border bg-surface px-4 py-3 text-sm text-foreground" role="status">
        {success}
      </p>
    );
  }
  return null;
}

import { unstable_cache } from "next/cache";
import { query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { defaultContact } from "@/config/brand";

export type ContactSettings = {
  legalName: string;
  tradingName: string;
  email: string;
  phoneDisplay: string;
  phoneE164: string;
  whatsappE164: string;
  addressLine1: string;
  city: string;
  region: string;
  country: string;
  mapsUrl?: string;
  sourceNote?: string;
};

export type HeroSettings = {
  title: string;
  subtitle: string;
  ctaLabel: string;
  ctaHref: string;
  placeholder?: boolean;
};

export type AnnouncementSettings = {
  enabled: boolean;
  text: string;
};

export type SocialSettings = {
  instagram: string;
  facebook: string;
  twitter: string;
  linkedin: string;
  tiktok: string;
};

export type FulfillmentSettings = {
  coverage: "accra" | "nationwide";
  collectionEnabled: boolean;
  deliveryEnabled: boolean;
  coverageNote: string;
};

export type StorefrontConfig = {
  contact: ContactSettings;
  hero: HeroSettings;
  announcement: AnnouncementSettings;
  social: SocialSettings;
  fulfillment: FulfillmentSettings;
};

export const storefrontFallback: StorefrontConfig = {
  contact: { ...defaultContact },
  hero: {
    title: "Equip Your Kitchen",
    subtitle: "Priced in Ghana Cedis from the Accra shop. Pay with mobile money.",
    ctaLabel: "Shop",
    ctaHref: "/products",
    placeholder: false,
  },
  announcement: {
    enabled: true,
    text: "Collection in Dansoman-Sakaman, Accra. A published delivery rate is added at checkout.",
  },
  social: {
    instagram: "",
    facebook: "",
    twitter: "",
    linkedin: "",
    tiktok: "https://www.tiktok.com/@ashantiskitchenware1",
  },
  fulfillment: {
    coverage: "accra",
    collectionEnabled: true,
    deliveryEnabled: true,
    coverageNote: "Collection at 108 Dansoman-Sakaman, Alui Mahama Street, Blue Lagoon Loop, Accra. A published delivery rate is added at checkout. Otherwise the shop confirms it on WhatsApp.",
  },
};

async function readJson<T>(key: string, fallbackValue: T): Promise<T> {
  try {
    const result = await query<{ value: T }>(sql`SELECT value FROM store_settings WHERE key = ${key}`);
    return result.rows[0]?.value ?? fallbackValue;
  } catch {
    return fallbackValue;
  }
}

async function readStorefrontConfig(): Promise<StorefrontConfig> {
  const [contact, hero, announcement, social, storedFulfillment] = await Promise.all([
    readJson("contact", storefrontFallback.contact),
    readJson("hero", storefrontFallback.hero),
    readJson("announcement", storefrontFallback.announcement),
    readJson("social", storefrontFallback.social),
    readJson("fulfillment", storefrontFallback.fulfillment),
  ]);
  const fulfillment = storedFulfillment;
  const liveAnnouncement = /demo photograph|logo are on this site/i.test(announcement.text)
    ? storefrontFallback.announcement
    : announcement;
  const namedContact =
    contact.legalName === "Ashantis Kitchenware" || contact.tradingName === "Ashantis Kitchenware"
      ? { ...contact, legalName: storefrontFallback.contact.legalName, tradingName: storefrontFallback.contact.tradingName }
      : contact;
  const mallAddress = /accra mall/i.test(namedContact.addressLine1);
  const liveContact = {
    ...namedContact,
    email: /@(ashantiskitchenware|ashantisakitchenware)\.com$/i.test(namedContact.email)
      ? storefrontFallback.contact.email
      : namedContact.email,
    addressLine1: mallAddress ? storefrontFallback.contact.addressLine1 : namedContact.addressLine1,
    mapsUrl: namedContact.mapsUrl || storefrontFallback.contact.mapsUrl,
  };
  const cookingCopy = /what are you cooking|cooking tonight|\bcooking\b|\bcook\b|recipe|kitchen tip|kitchen note/i;
  const strippedSubtitle = /blenders,\s*cookers|accra mall shop, priced/i.test(hero.subtitle) ? "" : hero.subtitle;
  const liveHero = cookingCopy.test(`${hero.title} ${strippedSubtitle}`)
    ? { ...storefrontFallback.hero, title: "Equip Your Kitchen", subtitle: "" }
    : {
        ...hero,
        title: hero.title.replace(/what are you cooking tonight\??/i, "Equip Your Kitchen"),
        subtitle: strippedSubtitle,
      };
  const liveSocial = {
    ...storefrontFallback.social,
    ...social,
    tiktok: social.tiktok?.trim() || storefrontFallback.social.tiktok,
  };
  return { contact: liveContact, hero: liveHero, announcement: liveAnnouncement, social: liveSocial, fulfillment };
}

function outsideNextCache(error: unknown) {
  return error instanceof Error && error.message.includes("incrementalCache");
}

export async function getStorefrontConfig(): Promise<StorefrontConfig> {
  try {
    return await unstable_cache(readStorefrontConfig, ["storefront-config"], {
      revalidate: 60,
      tags: ["storefront"],
    })();
  } catch (error) {
    if (!outsideNextCache(error)) throw error;
    return readStorefrontConfig();
  }
}

export async function updateSetting(key: string, value: unknown): Promise<void> {
  await query(sql`
    INSERT INTO store_settings (key, value, updated_at)
     VALUES (${key}, ${JSON.stringify(value)}::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()
  `);
}

export { listActiveShippingRates as listShippingRates } from "@/server/shipping/service";

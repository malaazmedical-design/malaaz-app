import { trackRegistration, trackSchedule } from "@/lib/analytics";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { CLIENT_GOOGLE_INTENT, GOOGLE_INTENT, PROVIDER_SIGNUP } from "@/lib/providerAuthFlags";
import * as Linking from "expo-linking";
import * as Location from "expo-location";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  ReactNode,
} from "react";
import { Alert, AppState, Platform } from "react-native";

import { registerClientPushToken, unregisterPushToken, notifyProviderCancellation } from "@/lib/push";
import { sendMalaazEmail } from "@/lib/emailjs";
import type { FeaturedPin } from "@/lib/featuredRank";
import { fetchPublicSnapshot } from "@/lib/publicSnapshot";
import {
  supabase,
  DbBooking,
  DbClient,
  DbClientAddress,
  DbCoverageArea,
  DbFamilyMember,
  DbProvider,
  DbProviderService,
  DbSubService,
} from "@/lib/supabase";
import {
  Provider,
  mapDbProviderToProvider,
  serviceTypeToArabic,
  ServiceType,
  PaymentMethod,
} from "@/constants/data";
import { useOnReconnect } from "@/lib/reconnect";

// ─── Types ────────────────────────────────────────────────────────────────────

export type CustomerProfile = {
  name: string;
  phone: string;
  address: string;
  area: string;
  city: string;
  notes: string;
  isGuest: boolean;
  userId?: string;
  // بيانات إضافية اختيارية
  email?: string;
  whatsapp?: string;
  phone2?: string;
  avatarUri?: string;
  termsAccepted?: boolean;
  birthDate?: string; // YYYY-MM-DD
  gender?: "male" | "female";
};

export type Review = {
  rating: number;
  comment: string;
  createdAt: string;
};

export type ProviderReview = {
  clientName: string;
  rating: number;
  text: string | null;
};

export type Booking = DbBooking & {
  review?: Review;
  providerName?: string;
};

export type CreateBookingInput = {
  serviceType: string;
  serviceName: string;
  servicePrice?: number;
  providerId?: string;
  providerName?: string;
  scheduledDate?: string;
  scheduledTime?: string;
  paymentMethod: PaymentMethod;
  notes?: string;
  // الحجز لفرد من العائلة — الاسم بيحل محل اسم صاحب الحساب
  patientName?: string;
  // رقم الموبايل من الفورم مباشرة (يتجاوز تأخير تحديث profile)
  patientPhone?: string;
  // البريد والعنوان والمنطقة من الفورم مباشرة
  patientEmail?: string;
  patientAddress?: string;
  patientArea?: string;
};

export type ClientRegisterInput = {
  name: string;
  phone: string;
  email: string;
  password: string;
};

const PROFILE_KEY = "malaaz.profile.v1";
const BOOKINGS_KEY = "malaaz.bookings.v1";
const PROVIDERS_CACHE_KEY = "malaaz.providers.cache.v1";

// last successful provider lists as received from the server (kept on the device, see loadProviders)
type ProviderReviewRow = { provider_id: string | null; client_name: string | null; rating: number | null; text: string | null };
type ProvidersRaw = {
  providers: DbProvider[];
  reviews: ProviderReviewRow[];
  subs: unknown[];
  areas: unknown[];
  providerServices: unknown[];
  pins: FeaturedPin[];
};

// RLS بيمنع الزائر (anon) من قراءة الحجوزات من السيرفر، فبنحتفظ بنسخة محلية
// من الحجوزات اللي اتعملت من الجهاز ده لحد ما نضيف تسجيل دخول.
function makeLocalId(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// إحداثيات الحجز — لازمة لنظام توزيع الحجوزات على أقرب مقدمي خدمة (create_booking_offers).
// بنجرب موقع الجهاز الحالي الأول (أسرع وأدق)، ولو مش متاح بنحول العنوان المكتوب لإحداثيات.
async function resolveBookingCoords(
  address: string | null
): Promise<{ lat: number; lng: number } | null> {
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status === "granted") {
      const loc = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      if (loc) return { lat: loc.coords.latitude, lng: loc.coords.longitude };
    }
  } catch {
    // تجاهل — هنجرب تحويل العنوان بدل كده
  }

  if (address) {
    try {
      const { data, error } = await supabase.functions.invoke("geocode", {
        body: { address },
      });
      if (!error && typeof data?.lat === "number" && typeof data?.lng === "number") {
        return { lat: data.lat, lng: data.lng };
      }
    } catch {
      // تجاهل — الحجز يكمّل من غير إحداثيات (هيتغطى لاحقاً عن طريق تصعيد الحجوزات)
    }
  }
  return null;
}

const DEFAULT_PROFILE: CustomerProfile = {
  name: "",
  phone: "",
  address: "",
  area: "",
  city: "القاهرة",
  notes: "",
  isGuest: true,
};

// ─── Context ──────────────────────────────────────────────────────────────────

type AppContextValue = {
  // Profile
  profile: CustomerProfile;
  isHydrated: boolean;
  updateProfile: (next: Partial<CustomerProfile>) => Promise<void>;
  logout: () => Promise<void>;

  // Providers
  providers: Provider[];
  loadingProviders: boolean;
  refreshProviders: () => Promise<void>;

  // بيانات الخدمات والمناطق من قاعدة البيانات (زي الموقع)
  subServices: DbSubService[];
  coverageAreas: DbCoverageArea[];
  // آراء العملاء المعتمدة لكل مقدم (لعرضها في بروفايله زي الموقع)
  providerReviews: Record<string, ProviderReview[]>;
  featuredPins: FeaturedPin[];   // providers the admin pinned to the top of the home screen (per area or all areas)

  // Bookings
  bookings: Booking[];
  loadingBookings: boolean;
  createBooking: (input: CreateBookingInput) => Promise<Booking>;
  cancelBooking: (id: string) => Promise<void>;
  addReview: (bookingId: string, providerId: string, review: Review) => Promise<void>;
  refreshBookings: () => Promise<void>;

  // ─── حساب العميل (زي client.html) ─────────────────────────────────────
  client: DbClient | null;
  clientLogin: (email: string, password: string) => Promise<{ needsPhone: boolean }>;
  clientRegister: (input: ClientRegisterInput) => Promise<void>;
  // true when someone is signed in (email / Google) but has no client record yet — the app
  // then asks for a mobile number (see supabase/test-project/07_register_client.sql)
  needsPhone: boolean;
  clientSignInWithGoogle: () => Promise<void>;
  clientCompleteProfile: (phone: string, name?: string) => Promise<void>;
  clientLogout: () => Promise<void>;
  clientResetPassword: (email: string) => Promise<void>;

  // العناوين المحفوظة
  addresses: DbClientAddress[];
  addAddress: (address: string, area: string, isDefault: boolean) => Promise<void>;
  deleteAddress: (id: string) => Promise<void>;
  setDefaultAddress: (id: string) => Promise<void>;

  // أفراد العائلة
  familyMembers: DbFamilyMember[];
  addFamilyMember: (m: { name: string; relation?: string; birthYear?: number; notes?: string }) => Promise<void>;
  deleteFamilyMember: (id: string) => Promise<void>;
  updateFamilyMember: (id: string, m: { name: string; relation?: string; birthYear?: number; notes?: string }) => Promise<void>;
};

const AppContext = createContext<AppContextValue | undefined>(undefined);

// ─── Provider ─────────────────────────────────────────────────────────────────

export function AppProvider({ children }: { children: ReactNode }) {
  const [profile, setProfile] = useState<CustomerProfile>(DEFAULT_PROFILE);
  const [isHydrated, setIsHydrated] = useState(false);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loadingProviders, setLoadingProviders] = useState(true);
  const [subServices, setSubServices] = useState<DbSubService[]>([]);
  const [coverageAreas, setCoverageAreas] = useState<DbCoverageArea[]>([]);
  const [providerReviews, setProviderReviews] = useState<Record<string, ProviderReview[]>>({});
  const [featuredPins, setFeaturedPins] = useState<FeaturedPin[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loadingBookings, setLoadingBookings] = useState(false);
  const [client, setClient] = useState<DbClient | null>(null);
  const [addresses, setAddresses] = useState<DbClientAddress[]>([]);
  const [needsPhone, setNeedsPhone] = useState(false);
  const [familyMembers, setFamilyMembers] = useState<DbFamilyMember[]>([]);

  // الكاش المحلي ممكن يحتوي حجوزات اتعملت من نفس الجهاز بهويات مختلفة (أرقام مختلفة
  // جُرّبت على نفس التليفون)؛ بنعرض بس اللي يطابق الهوية الحالية (رقم الهاتف أو الحساب المسجّل)
  const visibleBookings = useMemo(
    () =>
      bookings.filter(
        (b) =>
          (!!client && b.client_id === client.id) ||
          (!!profile.phone && b.phone === profile.phone)
      ),
    [bookings, profile.phone, client]
  );

  // ─── Hydrate profile + local bookings from AsyncStorage ──────────────────
  useEffect(() => {
    (async () => {
      try {
        const [profileRaw, bookingsRaw] = await Promise.all([
          AsyncStorage.getItem(PROFILE_KEY),
          AsyncStorage.getItem(BOOKINGS_KEY),
        ]);
        if (profileRaw) setProfile(JSON.parse(profileRaw) as CustomerProfile);
        if (bookingsRaw) setBookings(JSON.parse(bookingsRaw) as Booking[]);
      } catch {
        // ignore
      } finally {
        setIsHydrated(true);
      }
    })();
  }, []);

  // ─── حساب العميل: استرجاع الجلسة المحفوظة + أي تسجيل دخول جديد (إيميل / جوجل) ────
  // Loads the client row for the current session; if there is a session but no client yet,
  // flags that the mobile number is still needed.
  const syncClientFromSession = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) { setNeedsPhone(false); return; }

      // الجلسة دي بتاعة مقدم خدمة (دخول جوجل من بوابة المقدم، أو تسجيل مقدم جديد لسه شغّال، أو حسابه فعلاً مقدم):
      // مننزلهاش كحساب عميل ومنطلبش منه رقم موبايل عميل
      const [intent, signup] = await Promise.all([
        AsyncStorage.getItem(GOOGLE_INTENT).catch(() => null),
        AsyncStorage.getItem(PROVIDER_SIGNUP).catch(() => null),
      ]);
      if (intent || signup) { setNeedsPhone(false); return; }
      const { data: prov } = await supabase.from("providers").select("id").eq("user_id", session.user.id).maybeSingle();
      if (prov) {
        setNeedsPhone(false);
        // the person pressed "continue with Google" on the CLIENT screen, but this Google email is a provider account:
        // say so (instead of silently returning to the login screen) and leave the session so it does not linger
        const clientIntent = await AsyncStorage.getItem(CLIENT_GOOGLE_INTENT).catch(() => null);
        // only a fresh tap counts (a cancelled browser trip must not affect a later provider password login)
        if (clientIntent && Date.now() - Number(clientIntent) < 5 * 60 * 1000) {
          await AsyncStorage.removeItem(CLIENT_GOOGLE_INTENT).catch(() => {});
          await supabase.auth.signOut();
          Alert.alert("هذا الحساب لمقدم خدمة", "هذا البريد مسجّل كمقدم خدمة. للدخول بيه استخدم بوابة مقدم الخدمة، أو سجّل حساب عميل ببريد آخر.");
        }
        return;
      }
      AsyncStorage.removeItem(CLIENT_GOOGLE_INTENT).catch(() => {});

      const { data } = await supabase
        .from("clients")
        .select("*")
        .eq("auth_id", session.user.id)
        .maybeSingle();
      if (data) await onClientReady(data as DbClient);
      else setNeedsPhone(true);
    } catch {
      // مفيش جلسة عميل — وضع الزائر عادي
    }
  };

  useEffect(() => {
    syncClientFromSession();
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      // SIGNED_IN also fires after OAuth deep links and password logins
      if (event === "SIGNED_IN") setTimeout(() => { syncClientFromSession(); }, 0);
    });
    return () => sub.subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // بعد تسجيل الدخول/الاسترجاع: مزامنة البروفايل + ربط الحجوزات القديمة + تحميل بياناته
  const onClientReady = async (c: DbClient) => {
    setClient(c);
    setNeedsPhone(false);
    setProfile((prev) => {
      const merged: CustomerProfile = {
        ...prev,
        name: c.name ?? prev.name,
        phone: c.phone ?? prev.phone,
        email: c.email ?? prev.email,
        whatsapp: c.whatsapp ?? prev.whatsapp,
        phone2: c.phone2 ?? prev.phone2,
        // استعادة الصورة من DB لو مش موجودة محلياً (مثلاً بعد إعادة تثبيت التطبيق)
        avatarUri: prev.avatarUri || (c as any).avatar_url || undefined,
        birthDate: c.birth_date ?? prev.birthDate,
        gender: c.gender ?? prev.gender,
        isGuest: false,
      };
      AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(merged)).catch(() => {});
      return merged;
    });
    // تسجيل توكن الإشعارات مباشرة بعد الدخول بدل الانتظار على تغيّر profile.phone
    if (c.phone) registerClientPushToken(c.phone).catch(() => {});
    // ربط أي حجوزات قديمة بنفس رقم الموبايل بالحساب (RPC آمنة على السيرفر)
    supabase.rpc("link_my_bookings").then(() => {}, () => {});
    loadClientData(c.id);
  };

  const loadClientData = async (clientId: string) => {
    const [addr, fam] = await Promise.all([
      supabase
        .from("client_addresses")
        .select("*")
        .eq("client_id", clientId)
        .order("is_default", { ascending: false }),
      supabase
        .from("family_members")
        .select("*")
        .eq("client_id", clientId)
        .order("created_at"),
    ]);
    setAddresses((addr.data ?? []) as DbClientAddress[]);
    setFamilyMembers((fam.data ?? []) as DbFamilyMember[]);
  };

  const clientLogin = async (email: string, password: string) => {
    const { data: authData, error: authErr } =
      await supabase.auth.signInWithPassword({ email, password });
    if (authErr) throw new Error("بيانات الدخول غير صحيحة");
    const { data } = await supabase
      .from("clients")
      .select("*")
      .eq("auth_id", authData.user.id)
      .maybeSingle();
    if (!data) {
      // signed in but never gave a mobile number: keep the session and ask for it
      setNeedsPhone(true);
      return { needsPhone: true };
    }
    await onClientReady(data as DbClient);
    return { needsPhone: false };
  };

  const clientRegister = async (input: ClientRegisterInput) => {
    const { data: authData, error: authErr } = await supabase.auth.signUp({
      email: input.email,
      password: input.password,
    });
    if (authErr) {
      throw new Error(
        authErr.message.includes("already") ? "البريد مسجّل بالفعل — جرّب تسجيل الدخول" : authErr.message
      );
    }
    const userId = authData?.user?.id ?? authData?.session?.user?.id;
    if (!userId || !authData?.session) throw new Error("✅ تم إنشاء الحساب — تحقق من بريدك الإلكتروني لتأكيده ثم سجّل دخول");
    // one client per mobile number, enforced on the server
    await clientCompleteProfile(input.phone, input.name);
    trackRegistration();
  };

  const clientLogout = async () => {
    await unregisterPushToken();
    await supabase.auth.signOut();
    setClient(null);
    setBookings([]);
    AsyncStorage.removeItem(BOOKINGS_KEY).catch(() => {});   // the saved bookings belong to the account that just left
    setNeedsPhone(false);
    setAddresses([]);
    setFamilyMembers([]);
    const cleared: CustomerProfile = { ...DEFAULT_PROFILE };
    setProfile(cleared);
    AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(cleared)).catch(() => {});
  };

  // Creates / links the client record for the signed-in user and the given mobile number.
  // Server rules (07_register_client.sql): one account per number; an unlinked old record with
  // the same number is linked; a number owned by another login is rejected.
  const clientCompleteProfile = async (phone: string, name?: string) => {
    const { data, error } = await supabase.rpc("register_my_client", { p_phone: phone, p_name: name ?? null });
    if (error) {
      const msg = error.message ?? "";
      if (msg.includes("phone_taken")) {
        const hint = msg.split("phone_taken:")[1]?.trim();
        throw new Error(
          hint
            ? `الرقم ده مسجّل بحساب تاني (${hint}). سجّل دخول بنفس الحساب بدل ما تعمل حساب جديد.`
            : "الرقم ده مسجّل بحساب تاني. سجّل دخول بنفس الحساب.",
        );
      }
      if (msg.includes("invalid_phone")) throw new Error("رقم الموبايل غير صحيح (مثال: 01012345678)");
      throw new Error(msg);
    }
    await onClientReady(data as DbClient);
  };

  // Google sign-in through the system browser; the app comes back via the auth-callback deep link
  // handled in app/_layout.tsx (no extra native module needed).
  const clientSignInWithGoogle = async () => {
    await AsyncStorage.setItem(CLIENT_GOOGLE_INTENT, String(Date.now())).catch(() => {});
    const redirectTo = Linking.createURL("auth-callback");
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo, skipBrowserRedirect: true },
    });
    if (error || !data?.url) {
      await AsyncStorage.removeItem(CLIENT_GOOGLE_INTENT).catch(() => {});
      throw new Error(error?.message ?? "تعذّر بدء الدخول بجوجل");
    }
    await Linking.openURL(data.url);
  };

  const clientResetPassword = async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: Linking.createURL("reset-password"),
    });
    if (error) throw new Error(error.message);
  };

  // ─── العناوين المحفوظة ────────────────────────────────────────────────────
  const addAddress = async (address: string, area: string, isDefault: boolean) => {
    if (!client) return;
    if (isDefault) {
      await supabase.from("client_addresses").update({ is_default: false }).eq("client_id", client.id);
    }
    const { error } = await supabase
      .from("client_addresses")
      .insert([{ client_id: client.id, address, area, is_default: isDefault }]);
    if (error) throw new Error(error.message);
    loadClientData(client.id);
  };

  const deleteAddress = async (id: string) => {
    if (!client) return;
    await supabase.from("client_addresses").delete().eq("id", id).eq("client_id", client.id);
    loadClientData(client.id);
  };

  const setDefaultAddress = async (id: string) => {
    if (!client) return;
    await supabase.from("client_addresses").update({ is_default: false }).eq("client_id", client.id);
    await supabase.from("client_addresses").update({ is_default: true }).eq("id", id).eq("client_id", client.id);
    loadClientData(client.id);
  };

  // ─── أفراد العائلة ───────────────────────────────────────────────────────
  const addFamilyMember = async (m: { name: string; relation?: string; birthYear?: number; notes?: string }) => {
    if (!client) return;
    const { error } = await supabase.from("family_members").insert([{
      client_id: client.id,
      name: m.name,
      relation: m.relation ?? null,
      birth_year: m.birthYear ?? null,
      notes: m.notes ?? null,
    }]);
    if (error) throw new Error(error.message);
    loadClientData(client.id);
  };

  const deleteFamilyMember = async (id: string) => {
    if (!client) return;
    await supabase.from("family_members").delete().eq("id", id).eq("client_id", client.id);
    loadClientData(client.id);
  };

  const updateFamilyMember = async (id: string, m: { name: string; relation?: string; birthYear?: number; notes?: string }) => {
    if (!client) return;
    const { error } = await supabase.from("family_members").update({
      name: m.name,
      relation: m.relation ?? null,
      birth_year: m.birthYear ?? null,
      notes: m.notes ?? null,
    }).eq("id", id);
    if (error) throw new Error(error.message);
    loadClientData(client.id);
  };

  const persistBookings = async (next: Booking[]) => {
    setBookings(next);
    try {
      await AsyncStorage.setItem(BOOKINGS_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  // ─── Load providers from Supabase ───────────────────────────────────────
  // The lists are public data: the last successful response is kept on the device and shown immediately on the next
  // start while the fresh copy loads in the background (the screen no longer waits for the network).
  const hasProviderDataRef = useRef(false);

  const applyProviderData = useCallback((raw: ProvidersRaw) => {
    setFeaturedPins(raw.pins);

    // متوسط التقييم + العدد + آخر 5 آراء لكل مقدم
    const stats: Record<string, { sum: number; count: number }> = {};
    const reviewsMap: Record<string, ProviderReview[]> = {};
    for (const r of raw.reviews) {
      if (!r.provider_id) continue;
      (stats[r.provider_id] ??= { sum: 0, count: 0 });
      stats[r.provider_id].sum += r.rating ?? 5;
      stats[r.provider_id].count += 1;
      (reviewsMap[r.provider_id] ??= []);
      if (reviewsMap[r.provider_id].length < 5) {
        reviewsMap[r.provider_id].push({
          clientName: r.client_name || "عميل",
          rating: r.rating ?? 5,
          text: r.text ?? null,
        });
      }
    }
    setProviderReviews(reviewsMap);

    const subs = raw.subs as DbSubService[];
    const subsById = new Map(subs.map((s) => [s.id, s]));
    setSubServices(subs);
    setCoverageAreas(raw.areas as DbCoverageArea[]);

    // الخدمات والأسعار الحقيقية اللي كل مقدم حددها من بوابته
    const servicesByProvider: Record<string, DbProviderService[]> = {};
    for (const ps of raw.providerServices as DbProviderService[]) {
      (servicesByProvider[ps.provider_id] ??= []).push(ps);
    }

    const mapped = raw.providers.map((db) => {
      const p = mapDbProviderToProvider(db);
      const own = servicesByProvider[p.id] ?? [];
      const consultant = db.grade === "استشاري";
      const realServices = own
        .map((ps) => {
          const sub = subsById.get(ps.sub_service_id);
          if (!sub || sub.group_name === "online") return null;
          const fallbackPrice =
            (consultant ? sub.price_min_consultant : sub.price_min_specialist) ??
            sub.price_min ?? 0;
          return {
            id: ps.id,
            name: sub.name,
            description: sub.service_name,
            price: ps.custom_price ?? fallbackPrice,
            durationLabel: sub.duration ?? "",
          };
        })
        .filter((s): s is NonNullable<typeof s> => s !== null);

      const st = stats[p.id];
      return {
        ...p,
        // التقييم الحقيقي = متوسط آراء العملاء المعتمدة (زي الموقع)
        rating: st ? st.sum / st.count : 0,
        reviewsCount: st?.count ?? 0,
        services: realServices,
      };
    });

    // الترتيب زي الموقع: الأعلى تقييماً ثم الأكثر مراجعات
    mapped.sort(
      (a, b) =>
        (b.reviewsCount ? b.rating : 0) - (a.reviewsCount ? a.rating : 0) ||
        b.reviewsCount - a.reviewsCount
    );
    setProviders(mapped);
    hasProviderDataRef.current = true;
  }, []);

  // silent = start-up refresh behind already-shown cached data (no spinner)
  const loadProviders = useCallback(async (silent: boolean) => {
    if (!silent || !hasProviderDataRef.current) setLoadingProviders(true);
    try {
      // 1) the CDN snapshot (no load on the database); 2) falls back to reading the database directly
      const snap = await fetchPublicSnapshot();
      if (snap) {
        const raw = snap as unknown as ProvidersRaw;
        applyProviderData(raw);
        AsyncStorage.setItem(PROVIDERS_CACHE_KEY, JSON.stringify(raw)).catch(() => {});
        return;
      }
      const [provRes, reviewsRes, subsRes, areasRes, provSvcRes, pinsRes] = await Promise.all([
        supabase
          .from("public_providers")
          .select("*")
          .eq("status", "active")
          .order("created_at", { ascending: false }),
        // التقييمات المعتمدة — بنحسب منها المتوسط والعدد ونعرض آراء العملاء (زي الموقع)
        supabase
          .from("reviews")
          .select("provider_id,client_name,rating,text,created_at")
          .eq("is_approved", true)
          .order("created_at", { ascending: false }),
        supabase.from("sub_services").select("*").eq("is_active", true).order("name"),
        supabase.from("coverage_areas").select("*").eq("is_active", true).order("name"),
        supabase.from("provider_services").select("*").eq("is_active", true),
        // the original project may not have the featured table yet: an error here just means "no pins"
        supabase.from("featured_providers").select("area,provider_id,position"),
      ]);

      if (provRes.error) throw provRes.error;
      const raw: ProvidersRaw = {
        providers: provRes.data ?? [],
        reviews: (reviewsRes.data ?? []) as ProviderReviewRow[],
        subs: subsRes.data ?? [],
        areas: areasRes.data ?? [],
        providerServices: provSvcRes.data ?? [],
        pins: pinsRes.error ? [] : ((pinsRes.data ?? []) as FeaturedPin[]),
      };
      applyProviderData(raw);
      AsyncStorage.setItem(PROVIDERS_CACHE_KEY, JSON.stringify(raw)).catch(() => {});
    } catch (err) {
      console.error("Error loading providers:", err);
      // keep what is already on screen (cached data) when the network fails; only empty out if there is nothing
      if (!hasProviderDataRef.current) setProviders([]);
    } finally {
      setLoadingProviders(false);
    }
  }, [applyProviderData]);

  const refreshProviders = useCallback(() => loadProviders(false), [loadProviders]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // show the last saved lists right away, then refresh from the network
      try {
        const cached = await AsyncStorage.getItem(PROVIDERS_CACHE_KEY);
        if (cached && !cancelled) {
          const raw = JSON.parse(cached) as ProvidersRaw;
          if (Array.isArray(raw.providers) && raw.providers.length) {
            applyProviderData(raw);
            setLoadingProviders(false);
          }
        }
      } catch {
        // a broken cache is ignored: the normal load below runs anyway
      }
      if (!cancelled) loadProviders(true);
    })();
    return () => { cancelled = true; };
  }, [applyProviderData, loadProviders]);

  // connection came back: reload the lists without restarting the app
  useOnReconnect(refreshProviders);

  // Realtime: تحديث مناطق التغطية فور تغييرها من الأدمن (بدون إعادة تشغيل التطبيق)
  useEffect(() => {
    const channel = supabase
      .channel(`coverage_areas_realtime_${Date.now()}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "coverage_areas" },
        async () => {
          const { data } = await supabase
            .from("coverage_areas")
            .select("*")
            .eq("is_active", true)
            .order("name");
          if (data) setCoverageAreas(data as DbCoverageArea[]);
        }
      )
      .subscribe();
    return () => { channel.unsubscribe(); supabase.removeChannel(channel); };
  }, []);

  // ─── Load bookings (by phone) ───────────────────────────────────────────
  // ملحوظة: RLS بيرجّع قائمة فاضية للزائر، فبندمج نتيجة السيرفر مع الكاش المحلي
  const refreshBookings = useCallback(async () => {
    if (!profile.phone && !client) return;
    setLoadingBookings(true);
    try {
      // العميل المسجّل بيشوف حجوزاته من السيرفر مباشرة (RLS بتسمح له) + أي حجز قديم
      // اتعمل كزائر بنفس رقم هاتفه (قبل ما يربط حسابه عن طريق link_my_bookings)
      const query = client
        ? supabase
            .from("bookings")
            .select("*")
            .or(`client_id.eq.${client.id}${profile.phone ? `,phone.eq.${profile.phone}` : ""}`)
        : supabase.from("bookings").select("*").eq("phone", profile.phone);
      const { data, error } = await query.order("created_at", { ascending: false });

      if (error) throw error;

      const remote: Booking[] = (data ?? []).map((b: DbBooking) => ({
        ...b,
        providerName:
          providers.find((p) => p.id === b.provider_id)?.name ?? undefined,
      }));

      setBookings((local) => {
        const remoteIds = new Set(remote.map((b) => b.id));
        const merged = [...remote, ...local.filter((b) => !remoteIds.has(b.id))];
        merged.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
        AsyncStorage.setItem(BOOKINGS_KEY, JSON.stringify(merged)).catch(() => {});
        return merged;
      });
    } catch (err) {
      console.error("Error loading bookings:", err);
    } finally {
      setLoadingBookings(false);
    }
  }, [profile.phone, providers, client?.id]);

  useEffect(() => {
    if (profile.phone || client) {
      refreshBookings();
      // notifications only for a signed-in account — a guest's saved phone number never registers the device
      if (client && profile.phone) registerClientPushToken(profile.phone).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.phone, client?.id]);

  // إعادة تسجيل push token عند كل عودة للتطبيق (foreground) لضمان التوكن محدّث دايماً
  useEffect(() => {
    if (!client || !profile.phone || Platform.OS === "web") return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") registerClientPushToken(profile.phone).catch(() => {});
    });
    return () => sub.remove();
  }, [profile.phone, client?.id]);

  // ref يضمن أن Realtime دايماً بيستدعي آخر نسخة من refreshBookings (تجنب stale closure)
  const refreshBookingsRef = useRef(refreshBookings);
  useEffect(() => { refreshBookingsRef.current = refreshBookings; }, [refreshBookings]);

  // Realtime: تحديث حجوزات العميل تلقائياً بدون refresh يدوي
  useEffect(() => {
    if (!client?.id) return;
    const channel = supabase
      .channel(`client_bookings_${client.id}_${Date.now()}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bookings", filter: `client_id=eq.${client.id}` },
        () => { refreshBookingsRef.current(); }
      )
      .subscribe();
    return () => { channel.unsubscribe(); supabase.removeChannel(channel); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client?.id]);

  // ─── Profile actions ─────────────────────────────────────────────────────
  const updateProfile = async (next: Partial<CustomerProfile>) => {
    const merged = { ...profile, ...next };
    setProfile(merged);
    await AsyncStorage.setItem(PROFILE_KEY, JSON.stringify(merged));
    // العميل المسجّل: مزامنة بياناته مع السيرفر
    if (client) {
      supabase
        .from("clients")
        .update({
          name: merged.name || client.name,
          phone: merged.phone || client.phone || null,
          email: merged.email || null,
          phone2: merged.phone2 || null,
          whatsapp: merged.whatsapp || null,
          avatar_url: merged.avatarUri || null,
        })
        .eq("id", client.id)
        .then(() => {});
      // Optional columns that only exist where 05_new_columns.sql was applied.
      // Kept in a separate call so a missing column can never break the main sync.
      supabase
        .from("clients")
        .update({ birth_date: merged.birthDate || null, gender: merged.gender || null })
        .eq("id", client.id)
        .then(() => {}, () => {});
    }
  };

  const logout = async () => {
    setProfile(DEFAULT_PROFILE);
    setBookings([]);
    await AsyncStorage.multiRemove([PROFILE_KEY, BOOKINGS_KEY]);
  };

  // ─── Create booking ───────────────────────────────────────────────────────
  const createBooking = async (input: CreateBookingInput): Promise<Booking> => {
    // input.patientPhone/patientName يأتيان من الفورم مباشرة (قبل تحديث profile state)
    // client بيوفر fallback لو profile لسه ما اتحدثش (race condition بعد اللوجين)
    const resolvedName = input.patientName || profile.name || client?.name || "";
    const resolvedPhone = input.patientPhone || profile.phone || client?.phone || "";
    if (!resolvedName || !resolvedPhone) {
      throw new Error("يرجى إدخال بياناتك أولاً");
    }

    // بنولّد الـ id محلياً لأن RLS بيمنع قراءة الصف بعد الإدراج
    const id = makeLocalId();
    const appointmentTime =
      [input.scheduledDate, input.scheduledTime].filter(Boolean).join(" ") || null;

    const resolvedAddress = input.patientAddress || profile.address || null;
    const resolvedArea =
      input.patientArea ||
      profile.area ||
      resolvedAddress?.split(/[،,]/)[0]?.trim().slice(0, 40) ||
      profile.city ||
      null;

    const coords = await resolveBookingCoords(resolvedAddress);

    const bookingData = {
      id,
      patient_name: resolvedName,
      phone: resolvedPhone,
      client_id: client?.id ?? null,
      patient_email: input.patientEmail || profile.email || null,
      address: resolvedAddress,
      area: resolvedArea,
      service_type: serviceTypeToArabic(input.serviceType as ServiceType),
      sub_option: input.serviceName,
      price: input.servicePrice ?? null,
      provider_id: input.providerId ?? null,
      status: "pending" as const,
      payment_method: input.paymentMethod,
      payment_status: "pending",
      notes: input.notes ?? null,
      appointment_time: appointmentTime,
      lat: coords?.lat ?? null,
      lng: coords?.lng ?? null,
    };

    const { error } = await supabase.from("bookings").insert(bookingData);

    if (error) throw error;
    trackSchedule(bookingData.provider_id ? "home_visit" : "quick_request");

    // الرقم التسلسلي بيتحط من قاعدة البيانات؛ لو القراءة فشلت (زائر) بنعرض الشكل القديم لحد التحديث الجاي
    let bookingNumber: string | null = null;
    try {
      const { data: bn } = await supabase.from("bookings").select("booking_number").eq("id", id).maybeSingle();
      bookingNumber = (bn as { booking_number?: string | null } | null)?.booking_number ?? null;
    } catch {}

    // لو الحجز من غير مقدم محدد: ابعت عروض لكل مقدمي الخدمة النشطين
    // (fire-and-forget — الحجز نفسه ينجح بغض النظر عن نتيجة ده)
    if (!bookingData.provider_id) {
      supabase.rpc("create_booking_offers", { p_booking_id: id }).then(
        () => {},
        () => {}
      );
    }

    const booking: Booking = {
      ...bookingData,
      booking_number: bookingNumber,
      provider_phone: null,
      on_way_at: null,
      created_at: new Date().toISOString(),
      providerName: input.providerName,
    };

    await persistBookings([booking, ...bookings]);
    return booking;
  };

  // ─── Cancel booking ───────────────────────────────────────────────────────
  const cancelBooking = async (id: string) => {
    const booking = bookings.find((b) => b.id === id);

    if (!booking) return;

    if (client) {
      // العميل المسجّل: نستخدم RPC تشتغل بـ SECURITY DEFINER لتجاوز قيود RLS
      const { error } = await supabase.rpc("cancel_booking", { p_booking_id: id });
      if (error) throw new Error(error.message);
    } else {
      // الزائر: لا يوجد auth session، نحاول مباشرة (بدون ضمان)
      await supabase.from("bookings").update({ status: "cancelled", cancelled_by: "client" }).eq("id", id).eq("phone", booking.phone);
    }

    await persistBookings(
      bookings.map((b) => (b.id === id ? { ...b, status: "cancelled" as const } : b))
    );

    // إشعار المقدم لو الحجز كان مخصصاً له — fire and forget
    if (booking?.provider_id) {
      notifyProviderCancellation(
        booking.provider_id,
        booking.patient_name,
        booking.service_type,
        booking.area ?? null
      ).catch(() => {});
    }

    // إشعار الأدمن بالإلغاء — fire and forget
    sendMalaazEmail({
      to_email: "malaaz.medical@gmail.com",
      subject: `❌ إلغاء حجز من العميل — ${booking?.patient_name ?? id}`,
      title: "❌ إلغاء حجز",
      title_color: "#CC2200",
      message: "قام العميل بإلغاء الحجز من التطبيق أو الموقع.",
      details:
        `👤 الاسم: ${booking?.patient_name ?? "—"}<br>` +
        `📱 الهاتف: ${booking?.phone ?? "—"}<br>` +
        `⚕️ الخدمة: ${booking?.service_type ?? "—"}<br>` +
        `📍 المنطقة: ${booking?.area ?? "—"}<br>` +
        `🕐 الموعد: ${booking?.appointment_time ?? "—"}<br>` +
        `🔖 رقم الحجز: ${booking?.booking_number ?? id}`,
      button_text: "عرض لوحة التحكم",
      button_link: "https://malaaz-plum.vercel.app",
      button_color: "#CC2200",
    }).catch(() => {});
  };

  // ─── Add review ───────────────────────────────────────────────────────────
  const addReview = async (
    bookingId: string,
    providerId: string,
    review: Review
  ) => {
    const booking = bookings.find((b) => b.id === bookingId);
    // لا يُسمح بالتقييم إلا لو الحجز كان مؤكداً أو مكتملاً بالفعل
    // (من الإشعار التطبيق بيفتح على نسخة محفوظة قديمة من الحجز، فنتأكد من حالته على السيرفر قبل الرفض)
    if (booking && booking.status !== "confirmed" && booking.status !== "completed") {
      const { data: fresh } = await supabase.from("bookings").select("status").eq("id", bookingId).maybeSingle();
      if (fresh?.status !== "confirmed" && fresh?.status !== "completed") {
        throw new Error("لا يمكن تقييم هذا الحجز");
      }
    }

    // حفظ الريفيو في Supabase (بيظهر للعامة بعد موافقة الأدمن)
    const { error: reviewError } = await supabase.from("reviews").insert({
      provider_id: providerId || null,
      booking_id: bookingId,
      client_name: profile.name,
      service_type: booking?.service_type ?? null,
      rating: review.rating,
      text: review.comment || null,
    });
    if (reviewError) throw new Error(reviewError.message);

    // تحديث الـ booking محلياً
    await persistBookings(
      bookings.map((b) =>
        b.id === bookingId ? { ...b, status: "completed" as const, review } : b
      )
    );
  };

  // ─── Context value ────────────────────────────────────────────────────────
  const value = useMemo<AppContextValue>(
    () => ({
      profile,
      isHydrated,
      updateProfile,
      logout,
      providers,
      loadingProviders,
      refreshProviders,
      subServices,
      coverageAreas,
      providerReviews,
      featuredPins,
      bookings: visibleBookings,
      loadingBookings,
      createBooking,
      cancelBooking,
      addReview,
      refreshBookings,
      client,
      clientLogin,
      clientRegister,
      needsPhone,
      clientSignInWithGoogle,
      clientCompleteProfile,
      clientLogout,
      clientResetPassword,
      addresses,
      addAddress,
      deleteAddress,
      setDefaultAddress,
      familyMembers,
      addFamilyMember,
      deleteFamilyMember,
      updateFamilyMember,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile, isHydrated, providers, loadingProviders, subServices, coverageAreas, providerReviews, featuredPins, visibleBookings, loadingBookings, client, addresses, familyMembers, needsPhone]
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used within AppProvider");
  return ctx;
}

import "react-native-url-polyfill/auto";
let AppEventsLogger: { logEvent: (e: string) => void } | null = null;
let Settings: { initializeSDK: () => void } | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fbsdk = require("react-native-fbsdk-next");
  AppEventsLogger = fbsdk.AppEventsLogger;
  Settings = fbsdk.Settings;
} catch {}
import {
  Cairo_400Regular,
  Cairo_500Medium,
  Cairo_600SemiBold,
  Cairo_700Bold,
} from "@expo-google-fonts/cairo";
import {
  Tajawal_500Medium,
  Tajawal_700Bold,
  Tajawal_800ExtraBold,
} from "@expo-google-fonts/tajawal";
import {
  Inter_400Regular,
  Inter_600SemiBold,
  Inter_700Bold,
  useFonts,
} from "@expo-google-fonts/inter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Linking from "expo-linking";
import { applyStoredTheme } from "@/constants/malazTheme";
import { loadEnglishNames, loadLang, patchAlert } from "@/lib/i18n";
import { captureInstallAttribution, syncAttribution } from "@/lib/attribution";
import { useOnReconnect } from "@/lib/reconnect";
import { routeForNotification } from "@/lib/notificationRoute";
import * as Notifications from "expo-notifications";
import { router, Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import * as Updates from "expo-updates";
import React, { useEffect, useRef, useState } from "react";
import { Alert, AppState, Platform, TouchableOpacity, View } from "react-native";
import { Text } from "@/components/i18n";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LogoIntro } from "@/components/LogoIntro";
import { IS_PROVIDER_APP } from "@/lib/appVariant";
import { OfflineBanner } from "@/components/OfflineBanner";
import { AppProvider } from "@/contexts/AppContext";
import { supabase } from "@/lib/supabase";
import { trackAppOpen } from "@/lib/analytics";
import { applyOrientationPolicy } from "@/lib/orientation";

SplashScreen.preventAutoHideAsync();
const queryClient = new QueryClient();

// عرض الإشعارات حتى والتطبيق مفتوح
if (Platform.OS !== "web") {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: true,
    }),
  });
}

function RootLayoutNav() {
  return (
    <Stack screenOptions={{ headerBackTitle: "رجوع" }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen
        name="mizo"
        options={{
          headerTintColor: "#C9A84C",
          headerStyle: { backgroundColor: "#1C2B2A" },
          headerTitle: () => (
            <Text style={{ fontFamily: "Cairo_700Bold", fontSize: 22, color: "#C9A84C", letterSpacing: 1 }}>
              Malaaz
            </Text>
          ),
        }}
      />
      <Stack.Screen
        name="provider/[id]"
        options={{ headerShown: false, presentation: "card", animation: "slide_from_right" }}
      />
      <Stack.Screen
        name="auth-callback"
        options={{ headerShown: false, animation: "none" }}
      />
      <Stack.Screen
        name="edit-profile"
        options={{ headerShown: false, presentation: "card", animation: "slide_from_right" }}
      />
      <Stack.Screen
        name="quick-request"
        options={{ headerShown: false, presentation: "card", animation: "slide_from_bottom" }}
      />
      <Stack.Screen
        name="booking-success"
        options={{ headerShown: false, presentation: "modal", gestureEnabled: false }}
      />
      <Stack.Screen
        name="rate/[bookingId]"
        options={{ headerShown: false, presentation: "modal", animation: "slide_from_bottom" }}
      />
      <Stack.Screen
        name="provider-portal"
        options={{ headerShown: false, animation: "slide_from_left" }}
      />
      <Stack.Screen name="legal" options={{ headerShown: false, animation: "slide_from_left" }} />
      <Stack.Screen
        name="client-auth"
        options={{ headerShown: false, presentation: "modal", animation: "slide_from_bottom" }}
      />
      <Stack.Screen
        name="medicines"
        options={{ headerShown: false, animation: "slide_from_left" }}
      />
      <Stack.Screen
        name="family/[id]"
        options={{ headerShown: false, animation: "slide_from_left" }}
      />
      <Stack.Screen
        name="reset-password"
        options={{ headerShown: false, presentation: "modal", animation: "slide_from_bottom" }}
      />
      <Stack.Screen
        name="ask-doctor"
        options={{ headerShown: false }}
      />
      <Stack.Screen name="consult" options={{ headerShown: false }} />
    </Stack>
  );
}

export default function RootLayout() {
  // the first screen waits only for the Arabic fonts (Cairo, Tajawal)
  const [fontsLoaded, fontError] = useFonts({
    Cairo_400Regular, Cairo_500Medium, Cairo_600SemiBold, Cairo_700Bold,
    Tajawal_500Medium, Tajawal_700Bold, Tajawal_800ExtraBold,
  });
  // Inter (buttons / fields in components/ui.tsx) loads in the background, it does not hold the first screen
  useFonts({ Inter_400Regular, Inter_600SemiBold, Inter_700Bold });
  // الافتتاحية المتحركة — على الموبايل بس (الويب بيفتح مباشرة)
  const [introDone, setIntroDone] = useState(Platform.OS === "web");
  useEffect(() => { applyStoredTheme(); patchAlert(); loadLang(); loadEnglishNames(); }, []);
  useOnReconnect(loadEnglishNames);
  // مصدر التثبيت: نقراه أول فتح، ونبعته أول ما يبقى فيه مستخدم مسجّل دخول
  useEffect(() => {
    captureInstallAttribution().then(() => supabase.auth.getSession()).then(({ data }) => { if (data.session) syncAttribution(); }).catch(() => {});
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => { if (session) syncAttribution(); });
    return () => sub.subscription.unsubscribe();
  }, []);
  const [updateReady, setUpdateReady] = useState(false);
  const updateReadyRef = useRef(false);

  useEffect(() => {
    if (Platform.OS === "web") return;
    applyOrientationPolicy();
    Settings?.initializeSDK();
    AppEventsLogger?.logEvent("fb_mobile_activate_app");
    trackAppOpen();
  }, []);

  useEffect(() => {
    if (fontsLoaded || fontError) {
      SplashScreen.hideAsync();
      return;
    }
    // إذا الـ fonts اتعلقت (بيئة اختبار أو مشكلة شبكة)، نخفي الـ splash بعد 4 ثوان على الأقصى
    const fallback = setTimeout(() => SplashScreen.hideAsync(), 4000);
    return () => clearTimeout(fallback);
  }, [fontsLoaded, fontError]);

  // فتح الشاشة المناسبة لما المستخدم يضغط على إشعار (والتطبيق شغّال، أو كان مقفول وفتحه الإشعار)
  // على الويب الإشعارات المحلية مش مدعومة (الدالة بترمي خطأ) — Platform.OS ثابت طول عمر التطبيق فمفيش مشكلة في ترتيب الـ hooks
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const lastResponse = Platform.OS === "web" ? null : Notifications.useLastNotificationResponse();
  const handledResponseId = useRef<string | null>(null);
  useEffect(() => {
    if (Platform.OS === "web" || !lastResponse) return;
    const id = lastResponse.notification.request.identifier + ":" + lastResponse.notification.date;
    if (handledResponseId.current === id) return;
    handledResponseId.current = id;
    const data = lastResponse.notification.request.content.data as Record<string, unknown> | undefined;
    // مهلة صغيرة عشان الـ navigation يكون جاهز لو التطبيق لسه بيفتح
    const t = setTimeout(() => routeForNotification(data), 600);
    return () => clearTimeout(t);
  }, [lastResponse]);

  // فحص OTA تلقائي — ينزّل التحديث ويتطبّق عند أول فتح بعد قفل التطبيق خالص.
  // مفيش reloadAsync() وإحنا شغّالين: على الأندرويد (New Architecture) بيسيب شاشة بيضا.
  useEffect(() => {
    if (Platform.OS === "web" || !Updates.isEnabled) return;

    const checkUpdate = async () => {
      try {
        const check = await Updates.checkForUpdateAsync();
        if (!check.isAvailable) return;
        await Updates.fetchUpdateAsync();
        updateReadyRef.current = true;
        setUpdateReady(true);
      } catch {}
    };

    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active" && !updateReadyRef.current) {
        checkUpdate();
      }
    });

    checkUpdate();
    return () => sub.remove();
  }, []);

  // معالجة deep link لإعادة تعيين كلمة المرور
  useEffect(() => {
    const handleUrl = async (url: string) => {
      // Google sign-in comes back here with the session tokens in the URL fragment
      if (url.includes("auth-callback")) {
        try {
          const fragment = new URLSearchParams(url.split("#")[1] ?? "");
          const query = new URLSearchParams(url.split("?")[1]?.split("#")[0] ?? "");
          const accessToken = fragment.get("access_token");
          const refreshToken = fragment.get("refresh_token");
          if (accessToken && refreshToken) {
            await supabase.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
          } else {
            const reason = fragment.get("error_description") ?? query.get("error_description");
            if (reason) Alert.alert("تعذّر الدخول بجوجل", reason.replace(/\+/g, " "));
          }
        } catch {}
        return;
      }
      if (!url.includes("reset-password")) return;
      try {
        // PKCE flow (Supabase v2 default): ?code=XXX in query string
        const queryString = url.split("?")[1]?.split("#")[0] ?? "";
        const qp = new URLSearchParams(queryString);
        const code = qp.get("code");
        if (code) {
          await supabase.auth.exchangeCodeForSession(code);
          router.replace("/reset-password");
          return;
        }
        // Implicit flow fallback: #access_token=XXX in fragment
        const fragment = url.split("#")[1] ?? "";
        const params = new URLSearchParams(fragment);
        const accessToken = params.get("access_token");
        const refreshToken = params.get("refresh_token");
        const type = params.get("type");
        if (type === "recovery" && accessToken && refreshToken) {
          await supabase.auth.setSession({ access_token: accessToken, refresh_token: refreshToken });
         router.replace("/reset-password");
        }
      } catch {}
    };

    Linking.getInitialURL().then((url) => { if (url) handleUrl(url); });
    const sub = Linking.addEventListener("url", ({ url }) => handleUrl(url));
    return () => sub.remove();
  }, []);

  if (!fontsLoaded && !fontError) return null;

  return (
    <SafeAreaProvider>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <GestureHandlerRootView style={{ flex: 1 }}>
            <KeyboardProvider>
              <AppProvider>
                <OfflineBanner />
                <RootLayoutNav />
                {!introDone ? <LogoIntro provider={IS_PROVIDER_APP} onDone={() => setIntroDone(true)} /> : null}
                {updateReady && introDone ? (
                  <TouchableOpacity
                    onPress={() => setUpdateReady(false)}
                    style={{
                      position: "absolute",
                      bottom: 90,
                      left: 16,
                      right: 16,
                      backgroundColor: "#C9A84C",
                      borderRadius: 14,
                      paddingVertical: 13,
                      alignItems: "center",
                      zIndex: 9999,
                      elevation: 6,
                      shadowColor: "#000",
                      shadowOffset: { width: 0, height: 3 },
                      shadowOpacity: 0.25,
                      shadowRadius: 6,
                    }}
                  >
                    <Text style={{ color: "#1C2B2A", fontFamily: "Cairo_700Bold", fontSize: 15 }}>
                      ✦ نزل تحديث جديد — هيتفعّل لما تقفل التطبيق وتفتحه
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </AppProvider>
            </KeyboardProvider>
          </GestureHandlerRootView>
        </QueryClientProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}

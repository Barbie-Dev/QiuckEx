import { StrKey } from "@stellar/stellar-base";
import * as Clipboard from "expo-clipboard";
import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
    AccessibilityInfo,
    ActivityIndicator,
    Alert,
    ScrollView,
    Share,
    StyleSheet,
    Text,
    TextInput,
    TouchableOpacity,
    View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { QRPreviewModal } from "../components/QRPreviewModal";
import { API_URL } from "../src/config/build";
import { useTheme } from "../src/theme/ThemeContext";
import { useNetworkStatus } from "../hooks/use-network-status";

type VerifiedAsset = {
  code: string;
  type: string;
  issuer: string | null;
  verified: boolean;
  decimals: number;
};

type LinkMetadataSuccess = {
  success: true;
  data: {
    canonical: string;
    amount: string;
    asset: string;
    destination?: string | null;
    memo: string | null;
    metadata?: Record<string, unknown>;
  };
};

export default function LinkGeneratorScreen() {
  const { theme } = useTheme();
  const { t } = useTranslation();

  const [form, setForm] = useState({
    amount: "",
    destination: "",
    memo: "",
  });

  const [recipientAssetCode, setRecipientAssetCode] = useState("USDC");
  const [verifiedAssets, setVerifiedAssets] = useState<VerifiedAsset[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(true);
  const [merchantAcceptedAssets, setMerchantAcceptedAssets] = useState<string[] | null>(null);

  const [loading, setLoading] = useState(false);
  const [canonicalData, setCanonicalData] = useState<string | null>(null);

  const [qrModalVisible, setQrModalVisible] = useState(false);
  const generationGuardRef = useRef(createSubmissionGuard<string>());
  const submissionScopeRef = useRef(
    `mobile-${Math.random().toString(36).slice(2)}`,
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setAssetsLoading(true);
      try {
        const res = await fetch(`${API_URL}/stellar/verified-assets`);
        if (!res.ok) throw new Error("HTTP " + res.status);
        const json = await res.json();
        if (!cancelled) {
          setVerifiedAssets(json.assets ?? []);
          if (json.assets?.length > 0) {
            const hasUSDC = json.assets.find((a: any) => a.code === "USDC");
            setRecipientAssetCode(hasUSDC ? "USDC" : json.assets[0].code);
          }
        }
      } catch (e) {
        console.warn("Could not load verified assets", e);
      } finally {
        if (!cancelled) setAssetsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!StrKey.isValidEd25519PublicKey(form.destination)) {
      setMerchantAcceptedAssets(null);
      return;
    }
    let cancelled = false;
    setMerchantAcceptedAssets(null);
    setRecipientAssetCode("USDC");
    const url = new URL(`${API_BASE_URL}/merchant/payment-preferences`);
    url.searchParams.set("publicKey", form.destination);
    void fetch(url.toString(), { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json();
      })
      .then((result) => {
        const preferences = result?.preferences;
        if (cancelled || !preferences || preferences.version < 1) return;
        setMerchantAcceptedAssets(preferences.acceptedAssets);
        setRecipientAssetCode(preferences.settlementAsset);
      })
      .catch(() => {
        if (!cancelled) setMerchantAcceptedAssets(null);
      });
    return () => {
      cancelled = true;
    };
  }, [form.destination]);

  const isValidDestination = useMemo(() => {
    if (!form.destination) return false;
    return StrKey.isValidEd25519PublicKey(form.destination);
  }, [form.destination]);

  const isValidAmount = useMemo(() => {
    const num = Number(form.amount);
    return form.amount !== "" && !Number.isNaN(num) && num > 0;
  }, [form.amount]);

  const rawLinkDataString = useMemo(() => {
    return JSON.stringify({
      amount: form.amount,
      asset: recipientAssetCode,
      destination: form.destination,
      memo: form.memo,
    });
  }, [form.amount, recipientAssetCode, form.destination, form.memo]);

  const { isConnected } = useNetworkStatus();

  const submissionKey = useMemo(
    () =>
      createSubmissionKey(
        {
          amount: Number(form.amount),
          asset: recipientAssetCode,
          destination: form.destination,
          memo: form.memo,
          acceptedAssets: merchantAcceptedAssets ?? [],
        },
        submissionScopeRef.current,
      ),
    [form.amount, recipientAssetCode, form.destination, form.memo, merchantAcceptedAssets],
  );

  const handleGenerate = async () => {
    if (isConnected === false) {
      const message = "Offline mode: you cannot generate payment links while offline.";
      AccessibilityInfo.announceForAccessibility(message);
      Alert.alert("Offline Mode", "You cannot generate payment links while offline.");
      return;
    }
    if (!isValidAmount || !isValidDestination) {
      const message = "Invalid input: please check your amount and destination.";
      AccessibilityInfo.announceForAccessibility(message);
      Alert.alert("Invalid Input", "Please check your amount and destination.");
      return;
    }

    const attempt = generationGuardRef.current.begin(submissionKey);
    if (attempt.status === "duplicate") return;
    if (attempt.status === "replay") {
      setCanonicalData(attempt.value);
      AccessibilityInfo.announceForAccessibility("Payment link generated successfully");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/links/metadata`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": submissionKey,
        },
        body: JSON.stringify({
          amount: Number(form.amount),
          asset: recipientAssetCode,
          destination: form.destination,
          memo: form.memo || undefined,
          acceptedAssets: merchantAcceptedAssets ?? undefined,
        }),
      });

      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.message || "Generation failed.");
      }

      const result = json as LinkMetadataSuccess;
      if (!result.success) {
        throw new Error("Generation failed.");
      }
      attempt.settle({ ok: true, value: result.data.canonical });
      setCanonicalData(result.data.canonical);
      AccessibilityInfo.announceForAccessibility("Payment link generated successfully");
    } catch (e: any) {
      attempt.settle({ ok: false });
      AccessibilityInfo.announceForAccessibility(`Error generating payment link: ${e.message}`);
      Alert.alert("Error", e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleShare = async () => {
    const url =
      canonicalData ||
      `https://quickex.to/${form.destination}/${form.amount}?asset=${recipientAssetCode}${form.memo ? `&memo=${encodeURIComponent(form.memo)}` : ""}`;
    try {
      AccessibilityInfo.announceForAccessibility("Opening share sheet for payment link");
      await Share.share({
        message: `Pay me via QuickEx:\n${url}`,
      });
    } catch (error: any) {
      AccessibilityInfo.announceForAccessibility(`Error sharing payment link: ${error.message}`);
      Alert.alert("Error sharing", error.message);
    }
  };

  const handleCopy = async () => {
    const url =
      canonicalData ||
      `https://quickex.to/${form.destination}/${form.amount}?asset=${recipientAssetCode}${form.memo ? `&memo=${encodeURIComponent(form.memo)}` : ""}`;
    await Clipboard.setStringAsync(url);
    AccessibilityInfo.announceForAccessibility("Payment link copied to clipboard");
    Alert.alert("Copied", "Payment link copied to clipboard");
  };

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: theme.background }]}
    >
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={[styles.title, { color: theme.textPrimary }]}>
          {t("createPayment")} {t("requestInstantly")}
        </Text>
        <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
          {t("advancedModeDescription")}
        </Text>

        {/* Amount Input */}
        <View style={styles.inputGroup}>
          <Text style={[styles.label, { color: theme.textPrimary }]}>
            {t("amountLabel")}
          </Text>
          <View style={[styles.rowInput, { backgroundColor: theme.inputBg }]}>
            <TextInput
              style={[styles.inputLarge, { color: theme.inputText }]}
              placeholder={t("amountPlaceholder")}
              placeholderTextColor={theme.inputPlaceholder}
              keyboardType="numeric"
              value={form.amount}
              onChangeText={(val) => setForm({ ...form, amount: val })}
              accessibilityLabel="Payment amount"
              accessibilityHint="Enter the amount to request from the recipient"
              allowFontScaling
            />
            {assetsLoading ? (
              <ActivityIndicator
                size="small"
                color={theme.primary}
                style={{ padding: 10 }}
              />
            ) : (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.assetScroll}
              >
                {verifiedAssets.map((a) => (
                  <TouchableOpacity
                    key={a.code}
                    style={[
                      styles.assetPill,
                      { backgroundColor: theme.chipBg },
                      recipientAssetCode === a.code && {
                        backgroundColor: theme.chipActiveBg,
                      },
                    ]}
                    onPress={() => setRecipientAssetCode(a.code)}
                    accessibilityRole="button"
                    accessibilityLabel={recipientAssetCode === a.code ? `${a.code} asset selected` : `Select ${a.code} asset`}
                    accessibilityHint={`Switches the payment asset to ${a.code}`}
                    accessibilityState={{ selected: recipientAssetCode === a.code }}
                  >
                    <Text
                      style={[
                        styles.assetPillText,
                        { color: theme.chipText },
                        recipientAssetCode === a.code && {
                          color: theme.chipActiveText,
                        },
                      ]}
                    >
                      {a.code}
                    </Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            )}
          </View>
        </View>

        {/* Destination Address */}
        <View style={styles.inputGroup}>
          <Text style={[styles.label, { color: theme.textPrimary }]}>
            {t("destinationLabel")}
          </Text>
          <TextInput
            style={[
              styles.input,
              { backgroundColor: theme.inputBg, color: theme.inputText },
            ]}
            placeholder={t("destinationPlaceholder")}
            placeholderTextColor={theme.inputPlaceholder}
            value={form.destination}
            onChangeText={(val) => setForm({ ...form, destination: val })}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="Destination wallet address"
            accessibilityHint="Enter the Stellar public key of the recipient"
            allowFontScaling
          />
          {form.destination !== "" && !isValidDestination && (
            <Text style={[styles.errorText, { color: theme.status.error }]}>
              {t("invalidPublicKey")}
            </Text>
          )}
        </View>

        {/* Memo */}
        <View style={styles.inputGroup}>
          <Text style={[styles.label, { color: theme.textPrimary }]}>
            {t("memoLabel")}
          </Text>
          <TextInput
            style={[
              styles.input,
              { backgroundColor: theme.inputBg, color: theme.inputText },
            ]}
            placeholder={t("memoPlaceholder")}
            placeholderTextColor={theme.inputPlaceholder}
            value={form.memo}
            onChangeText={(val) => setForm({ ...form, memo: val })}
            accessibilityLabel="Memo"
            accessibilityHint="Optional payment memo for the recipient"
            allowFontScaling
          />
        </View>

        <TouchableOpacity
          style={[
            styles.generateButton,
            { backgroundColor: theme.status.info },
            (!isValidAmount || !isValidDestination) && { opacity: 0.5 },
          ]}
          onPress={handleGenerate}
          disabled={loading || !isValidAmount || !isValidDestination}
          accessibilityRole="button"
          accessibilityLabel="Generate payment link"
          accessibilityHint="Creates a shareable payment link for the entered amount and destination"
        >
          {loading ? (
            <ActivityIndicator color={theme.primaryForeground} />
          ) : (
            <Text
              style={[
                styles.generateButtonText,
                { color: theme.buttonPrimaryText },
              ]}
            >
              {t("linkGenerator")}
            </Text>
          )}
        </TouchableOpacity>

        {canonicalData && (
          <View
            style={[
              styles.resultCard,
              { backgroundColor: theme.surface, borderColor: theme.border },
            ]}
          >
            <Text style={[styles.resultTitle, { color: theme.textPrimary }]}>
              {t("linkReady")}
            </Text>

            <View style={styles.actionRow}>
              <TouchableOpacity
                style={[
                  styles.actionButton,
                  { backgroundColor: theme.status.success },
                ]}
                onPress={handleShare}
                accessibilityRole="button"
                accessibilityLabel="Share payment link"
                accessibilityHint="Shares the generated payment link using an available app"
              >
                <Text
                  style={[
                    styles.actionButtonText,
                    { color: theme.buttonPrimaryText },
                  ]}
                >
                  {t("shareLink")}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[
                  styles.actionButtonSecondary,
                  { backgroundColor: theme.chipBg },
                ]}
                onPress={handleCopy}
                accessibilityRole="button"
                accessibilityLabel="Copy payment link"
                accessibilityHint="Copies the generated payment link to the clipboard"
              >
                <Text
                  style={[
                    styles.actionButtonTextSecondary,
                    { color: theme.textPrimary },
                  ]}
                >
                  {t("copyLink")}
                </Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[
                styles.previewButton,
                { borderColor: theme.buttonSecondaryBorder },
              ]}
              onPress={() => setQrModalVisible(true)}
              accessibilityRole="button"
              accessibilityLabel="Preview QR code"
              accessibilityHint="Opens the QR code preview for the generated payment link"
            >
              <Text
                style={[
                  styles.previewButtonText,
                  { color: theme.buttonSecondaryText },
                ]}
              >
                {t("previewQR")}
              </Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      {/* QR Preview Modal Full Screen */}
      <QRPreviewModal
        visible={qrModalVisible}
        value={rawLinkDataString}
        onClose={() => setQrModalVisible(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 24,
  },
  title: {
    fontSize: 32,
    fontWeight: "bold",
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 16,
    marginBottom: 32,
  },
  inputGroup: {
    marginBottom: 24,
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
    marginBottom: 8,
    textTransform: "uppercase",
  },
  rowInput: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 16,
    paddingRight: 8,
  },
  inputLarge: {
    flex: 1,
    fontSize: 32,
    fontWeight: "bold",
    paddingVertical: 16,
    paddingHorizontal: 16,
  },
  assetScroll: {
    flexDirection: "row",
    maxWidth: "50%",
  },
  assetPill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    marginRight: 8,
    justifyContent: "center",
  },
  assetPillText: {
    fontSize: 14,
    fontWeight: "600",
  },
  input: {
    borderRadius: 16,
    padding: 16,
    fontSize: 16,
  },
  errorText: {
    fontSize: 12,
    marginTop: 8,
  },
  generateButton: {
    padding: 18,
    borderRadius: 16,
    alignItems: "center",
    marginTop: 16,
    marginBottom: 32,
  },
  generateButtonText: {
    fontSize: 18,
    fontWeight: "bold",
  },
  resultCard: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 20,
    marginTop: 10,
  },
  resultTitle: {
    fontSize: 20,
    fontWeight: "bold",
    marginBottom: 20,
    textAlign: "center",
  },
  actionRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  actionButton: {
    flex: 1,
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginRight: 8,
  },
  actionButtonText: {
    fontWeight: "bold",
    fontSize: 16,
  },
  actionButtonSecondary: {
    flex: 1,
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    marginLeft: 8,
  },
  actionButtonTextSecondary: {
    fontWeight: "bold",
    fontSize: 16,
  },
  previewButton: {
    width: "100%",
    padding: 16,
    borderWidth: 2,
    borderRadius: 12,
    alignItems: "center",
  },
  previewButtonText: {
    fontWeight: "bold",
    fontSize: 16,
  },
});

'use client';

import { useEffect, useState } from 'react';
import {
  fetchMerchantPaymentPreferences,
  isMerchantPreferencesConflict,
  isMerchantPreferencesExpired,
  isMerchantPreferencesUnavailable,
  MERCHANT_PREFERENCE_ASSETS,
  MerchantPaymentPreferences,
  MerchantPreferenceAsset,
  saveMerchantPaymentPreferences,
  signableMerchantPreferencesMessage,
  validateMerchantPreferenceSelection,
} from '@/hooks/merchantPaymentPreferencesApi';
import { detectWallets } from '@/lib/wallet/detectWallets';
import { connectWallet, signMessage } from '@/lib/wallet/walletSigning';

type Props = { initialPublicKey: string | null };

type Conflict = {
  remote: MerchantPaymentPreferences;
  localAcceptedAssets: MerchantPreferenceAsset[];
  localSettlementAsset: MerchantPreferenceAsset;
};

function formatAssets(assets: readonly string[]) {
  return assets.length > 0 ? [...assets].sort().join(', ') : '—';
}

export function MerchantPaymentPreferencesPanel({ initialPublicKey }: Props) {
  const [publicKey, setPublicKey] = useState(initialPublicKey);
  const [preferences, setPreferences] = useState<MerchantPaymentPreferences | null>(null);
  const [acceptedAssets, setAcceptedAssets] = useState<MerchantPreferenceAsset[]>(['XLM']);
  const [settlementAsset, setSettlementAsset] = useState<MerchantPreferenceAsset>('XLM');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (initialPublicKey) setPublicKey(initialPublicKey);
  }, [initialPublicKey]);

  useEffect(() => {
    if (!publicKey) return;
    let active = true;
    setLoading(true);
    setError(null);
    void fetchMerchantPaymentPreferences(publicKey)
      .then((current) => {
        if (!active) return;
        setPreferences(current);
        setAcceptedAssets(current.acceptedAssets);
        setSettlementAsset(current.settlementAsset);
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : 'Unable to load payment preferences.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [publicKey]);

  const toggleAsset = (asset: MerchantPreferenceAsset, checked: boolean) => {
    const next = checked
      ? [...acceptedAssets, asset]
      : acceptedAssets.filter((current) => current !== asset);
    if (next.length === 0) return;
    setAcceptedAssets(next);
    if (!next.includes(settlementAsset)) setSettlementAsset(next[0]);
  };

  /**
   * Signs and submits the current form values against `expectedVersion`.
   * Each call uses a fresh signedAt and a fresh Idempotency-Key. It is only
   * ever invoked from an explicit user click, never from a retry loop.
   */
  const submit = async (expectedVersion: number, accepted: MerchantPreferenceAsset[], settlement: MerchantPreferenceAsset) => {
    if (!publicKey) return;
    const wallet = detectWallets().find((candidate) => candidate.available);
    if (!wallet) {
      setError('Install a supported Stellar wallet to authorize these preferences.');
      return;
    }

    setSaving(true);
    try {
      const connectedKey = await connectWallet(wallet.id);
      if (connectedKey !== publicKey) {
        setPublicKey(connectedKey);
        throw new Error('The connected wallet changed. Reload its preferences before saving.');
      }
      const unsigned = {
        publicKey,
        expectedVersion,
        signedAt: Date.now(),
        acceptedAssets: [...accepted].sort() as MerchantPreferenceAsset[],
        settlementAsset: settlement,
      };
      const signature = await signMessage(
        wallet.id,
        await signableMerchantPreferencesMessage(unsigned),
      );
      const saved = await saveMerchantPaymentPreferences(
        { ...unsigned, signature },
        crypto.randomUUID(),
      );
      setPreferences(saved);
      setAcceptedAssets(saved.acceptedAssets);
      setSettlementAsset(saved.settlementAsset);
      setConflict(null);
      setMessage('Payment preferences saved for new links.');
    } catch (cause: unknown) {
      if (isMerchantPreferencesConflict(cause)) {
        await handleConflict(accepted, settlement);
      } else if (isMerchantPreferencesUnavailable(cause)) {
        setError('Payment preferences are temporarily unavailable. Your changes are still here; try again later.');
      } else if (isMerchantPreferencesExpired(cause)) {
        setError('The wallet authorization expired before it was submitted. Save again to re-sign.');
      } else {
        setError(cause instanceof Error ? cause.message : 'Unable to save payment preferences.');
      }
    } finally {
      setSaving(false);
    }
  };

  /**
   * On 409 we never re-sign automatically. We refetch the server snapshot and
   * keep the merchant's local selection so they can compare and confirm.
   */
  const handleConflict = async (accepted: MerchantPreferenceAsset[], settlement: MerchantPreferenceAsset) => {
    if (!publicKey) return;
    try {
      const remote = await fetchMerchantPaymentPreferences(publicKey);
      setPreferences(remote);
      setConflict({ remote, localAcceptedAssets: accepted, localSettlementAsset: settlement });
      setError('These preferences were changed elsewhere. Review the server version below before saving again.');
    } catch {
      setError('Preferences changed elsewhere, and the latest version could not be loaded. Your changes are still here.');
    }
  };

  const handleSave = () => {
    setError(null);
    setMessage(null);
    if (!publicKey || !preferences) {
      setError('Connect a wallet and select at least one accepted asset.');
      return;
    }
    const validationError = validateMerchantPreferenceSelection({ acceptedAssets, settlementAsset });
    if (validationError) {
      setError(validationError);
      return;
    }
    void submit(preferences.version, acceptedAssets, settlementAsset);
  };

  const handleConfirmOverwrite = () => {
    if (!conflict) return;
    setError(null);
    setMessage(null);
    const validationError = validateMerchantPreferenceSelection({
      acceptedAssets: conflict.localAcceptedAssets,
      settlementAsset: conflict.localSettlementAsset,
    });
    if (validationError) {
      setError(validationError);
      return;
    }
    // Explicit merchant confirmation: re-sign against the server's current version.
    void submit(conflict.remote.version, conflict.localAcceptedAssets, conflict.localSettlementAsset);
  };

  const handleDiscardLocal = () => {
    if (!conflict) return;
    setAcceptedAssets(conflict.remote.acceptedAssets);
    setSettlementAsset(conflict.remote.settlementAsset);
    setConflict(null);
    setError(null);
    setMessage('Loaded the saved preferences. Your unsaved changes were discarded.');
  };

  return (
    <section className="mt-8 rounded-2xl border border-border bg-card p-5 sm:p-6" aria-labelledby="merchant-payment-preferences-title">
      <div className="mb-5">
        <h2 id="merchant-payment-preferences-title" className="text-lg font-bold">Payment preferences</h2>
        <p className="mt-1 max-w-3xl text-sm text-subtle">
          Choose the assets shown on new payment links and your preferred requested asset. These preferences only apply to new links. They do not authorize a payment, sign a transaction, or convert funds automatically. Every payment still needs the payer’s wallet approval.
        </p>
      </div>

      {!publicKey ? (
        <button
          type="button"
          onClick={() => {
            const wallet = detectWallets().find((candidate) => candidate.available);
            if (!wallet) setError('Install a supported Stellar wallet to continue.');
            else void connectWallet(wallet.id).then(setPublicKey).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'Wallet connection failed.'));
          }}
          className="rounded-lg bg-indigo-500 px-4 py-2.5 text-sm font-semibold text-white"
        >
          Connect wallet
        </button>
      ) : (
        <>
          <fieldset disabled={loading || saving}>
            <legend className="mb-3 text-sm font-semibold">Accepted assets</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-3">
              {MERCHANT_PREFERENCE_ASSETS.map((asset) => (
                <label key={asset} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={acceptedAssets.includes(asset)}
                    onChange={(event) => toggleAsset(asset, event.target.checked)}
                  />
                  {asset}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="mt-5 max-w-sm">
            <label htmlFor="merchant-settlement-asset" className="mb-2 block text-sm font-semibold">Preferred requested asset</label>
            <select
              id="merchant-settlement-asset"
              value={settlementAsset}
              disabled={loading || saving}
              onChange={(event) => setSettlementAsset(event.target.value as MerchantPreferenceAsset)}
              className="w-full rounded-lg border border-border-strong bg-surface px-3 py-2.5 text-sm text-foreground"
            >
              {acceptedAssets.map((asset) => <option key={asset} value={asset}>{asset}</option>)}
            </select>
          </div>

          {conflict ? (
            <div className="mt-5 rounded-lg border border-amber-500 p-4" role="region" aria-labelledby="merchant-preferences-conflict-title">
              <h3 id="merchant-preferences-conflict-title" className="text-sm font-semibold">Preferences changed elsewhere</h3>
              <p className="mt-1 text-sm text-subtle">
                Compare your changes with the saved version. Nothing is re-signed until you confirm.
              </p>
              <table className="mt-3 w-full text-left text-sm">
                <caption className="sr-only">Your changes compared with the saved version</caption>
                <thead>
                  <tr>
                    <th scope="col" className="py-1 pr-3 font-semibold">Setting</th>
                    <th scope="col" className="py-1 pr-3 font-semibold">Your changes</th>
                    <th scope="col" className="py-1 font-semibold">Saved version (v{conflict.remote.version})</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row" className="py-1 pr-3 font-normal">Accepted assets</th>
                    <td className="py-1 pr-3">{formatAssets(conflict.localAcceptedAssets)}</td>
                    <td className="py-1">{formatAssets(conflict.remote.acceptedAssets)}</td>
                  </tr>
                  <tr>
                    <th scope="row" className="py-1 pr-3 font-normal">Requested asset</th>
                    <td className="py-1 pr-3">{conflict.localSettlementAsset}</td>
                    <td className="py-1">{conflict.remote.settlementAsset}</td>
                  </tr>
                </tbody>
              </table>
              <div className="mt-4 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={handleConfirmOverwrite}
                  disabled={saving}
                  className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  Save my changes over the saved version
                </button>
                <button
                  type="button"
                  onClick={handleDiscardLocal}
                  disabled={saving}
                  className="rounded-lg border border-border-strong px-4 py-2 text-sm font-semibold disabled:opacity-50"
                >
                  Discard my changes
                </button>
              </div>
            </div>
          ) : null}

          {error ? <p role="alert" className="mt-4 text-sm text-red-500">{error}</p> : null}
          {message ? <p role="status" className="mt-4 text-sm text-success">{message}</p> : null}
          {!conflict ? (
            <button
              type="button"
              onClick={handleSave}
              disabled={loading || saving || acceptedAssets.length === 0}
              className="mt-5 rounded-lg bg-indigo-500 px-4 py-2.5 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? 'Loading...' : saving ? 'Authorizing...' : 'Save payment preferences'}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { STELLAR_NETWORK } from '../../src/config/build';
import {
  deriveEscrowState,
  escrowWritesAllowed,
  formatCountdown,
  type EscrowView,
} from '../../services/escrow-state';

interface Props {
  escrow: EscrowView;
  now?: number;
  network?: string;
  flags?: Record<string, boolean>;
  degraded?: boolean;
}

export function EscrowStatePanel({ escrow, now, network = STELLAR_NETWORK, flags, degraded }: Props) {
  const v = deriveEscrowState(escrow, now);
  const writes = escrowWritesAllowed(network, flags);
  return (
    <View testID="escrow-state-panel" style={styles.box}>
      <Text testID="escrow-badge" style={styles.badge}>{v.badge}</Text>
      {degraded ? (
        <Text testID="escrow-degraded">Live chain state unavailable; showing last backend data.</Text>
      ) : null}
      {v.msRemaining !== null ? <Text testID="escrow-countdown">Expires in {formatCountdown(v.msRemaining)}</Text> : null}
      {v.refundEligible ? (
        <Text testID="escrow-refund-banner">
          This escrow has expired and is eligible for a refund. Sign the refund from your own wallet; QuickEx never moves funds for you.
        </Text>
      ) : null}
      {!writes ? (
        <Text testID="escrow-write-gated">Escrow actions are disabled on mainnet until the feature is enabled.</Text>
      ) : null}
      {v.timeline.map(t => (
        <Text key={t.key} testID={`timeline-${t.key}`}>{t.done ? '[x]' : '[ ]'} {t.label}</Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 6 },
  badge: { fontSize: 16, fontWeight: '700' },
});

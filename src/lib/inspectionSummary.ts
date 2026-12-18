import type { Translations } from './i18n'
import type { InspectionFinding, TlcInspection } from './tlcInspection'

export type NoticeLevel = 'loss' | 'risk' | 'review' | 'clear' | 'error'

export function inspectionNotes(counts: TlcInspection['counts'], labels: Translations['inspection']) {
  const note = (count: number, format: (n: number) => string) =>
    Number.isSafeInteger(count) && count > 0 ? format(count) : ''
  const processed = [
    note(counts.endsRefundedPayments, labels.endsRefunded),
    note(counts.offchainCompletedPayments, labels.offchainCompleted),
    note(counts.emptyTlcPayments, labels.emptyTlc),
  ].filter(Boolean)
  const monitoring = [
    note(counts.upstreamRefundRemovedPayments, labels.upstreamRefundRemoved),
    note(counts.distantInboundDisconnects, labels.distantInboundDisconnects),
    note(counts.possibleTlcWaits, labels.possibleTlcWaits),
    note(counts.awaitingHtlcs, labels.awaiting),
  ].filter(Boolean)
  return { processed, monitoring }
}

export function summarizeInspection(
  counts: { paidAtRisk: number; possibleLoss: number },
  findings: InspectionFinding[],
  complete: boolean,
) {
  const loss = counts.possibleLoss > 0 || findings.some(f => f.reason === 'mismatch')
  const risk = counts.paidAtRisk > 0 || findings.some(f =>
    f.level === 'danger' || f.level === 'warning' || f.reason === 'paidUnverified')
  const reviews = findings.filter(f => f.level === 'review')
  const level: NoticeLevel = loss ? 'loss' : risk ? 'risk' : !complete ? 'error' : reviews.length ? 'review' : 'clear'
  return {
    level, reviews: reviews.length,
    reviewPayments: new Set(reviews.map(f => f.paymentHash?.toLowerCase()).filter(Boolean)).size,
  }
}

import type { InspectionFinding } from './tlcInspection'

export type NoticeLevel = 'loss' | 'risk' | 'review' | 'clear' | 'error'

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

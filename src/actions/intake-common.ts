// The feed port both intakes read through (design: VerdictIntake, ApprovalIntake).
export interface FeedPort<R> {
  /** registers the consumer from the newest record on first use (Req 4.2); returns the position */
  register(): number
  read(limit: number): { readonly records: readonly R[]; readonly ackId: number | null }
  ack(id: number): number
}

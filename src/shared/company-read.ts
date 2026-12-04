export function isCompanyRead(
  lastReadAt: number | null,
  validityMonths: number,
  now: number,
): boolean {
  if (lastReadAt === null) return false
  const validUntil = new Date(lastReadAt)
  validUntil.setMonth(validUntil.getMonth() + validityMonths)
  return now < validUntil.getTime()
}

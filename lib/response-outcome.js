export function isFailedResponse(data) {
  const status = data.status;
  if (data.error) return true;
  if (status === 'TRANSPORT' || status === 0) return true;
  return Number.isFinite(Number(status)) && Number(status) >= 500;
}

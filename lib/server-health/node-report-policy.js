/**
 * Node resolves peer names synchronously while collecting network handles for
 * diagnostic reports. A stalled resolver can therefore block the event loop.
 */
export function excludeNetworkFromDiagnosticReports(report = process.report) {
  if (!report || !('excludeNetwork' in report)) return false;
  try {
    report.excludeNetwork = true;
    return report.excludeNetwork === true;
  } catch {
    return false;
  }
}

excludeNetworkFromDiagnosticReports();

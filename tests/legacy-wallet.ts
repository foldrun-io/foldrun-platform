// Keep protocol and tool fixtures on their original fake credentials.
// Call only after installing the fixture's private data directory.
export async function useLegacyWalletRouting() {
  const { writeSettingsFile, loadSettings } = await import("../src/settings.ts");
  writeSettingsFile([{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
  await loadSettings();
}

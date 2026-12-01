// The tournament's markets, in one place. Plain data (no zod, no I/O) so the backend, client, agent, web and TUI can all import it.

export const ASSET_IDS = ["xyz:SP500", "xyz:XYZ100", "xyz:GOLD", "xyz:CL", "xyz:BRENTOIL"] as const;
export type AssetId = (typeof ASSET_IDS)[number];

export interface AssetInfo {
  /** Short name used in the UI and in prompts. */
  label: string;
  /** Hyperliquid size decimals: a quantity must be a whole number of 10^-szDecimals. */
  szDecimals: number;
  /** The tournament's leverage cap for this market. */
  maxLeverage: number;
  /** The tournament's cap on the notional of one position (USD). */
  capNotional: number;
  /** What drives it: scheduled events and the news digest name these groups. */
  group: "indices" | "gold" | "oil";
}

export const ASSETS: Record<AssetId, AssetInfo> = {
  "xyz:SP500": { label: "SP500", szDecimals: 3, maxLeverage: 40, capNotional: 1_000_000, group: "indices" },
  "xyz:XYZ100": { label: "NASDAQ", szDecimals: 4, maxLeverage: 40, capNotional: 1_000_000, group: "indices" },
  "xyz:GOLD": { label: "GOLD", szDecimals: 4, maxLeverage: 20, capNotional: 770_000, group: "gold" },
  "xyz:CL": { label: "WTI", szDecimals: 3, maxLeverage: 10, capNotional: 1_000_000, group: "oil" },
  "xyz:BRENTOIL": { label: "BRENT", szDecimals: 2, maxLeverage: 10, capNotional: 680_000, group: "oil" },
};

export const ASSET_LIST = ASSET_IDS.map((id) => ({ id, ...ASSETS[id] }));
export type AssetLabel = (typeof ASSETS)[AssetId]["label"];
export const ASSET_BY_LABEL = Object.fromEntries(ASSET_LIST.map((a) => [a.label, a.id])) as Record<string, AssetId>;
/** The asset a display label stands for (the first market for an unknown label). */
export const idOf = (label: string): AssetId => ASSET_BY_LABEL[label] ?? ASSET_IDS[0];
export const isAsset = (s: string): s is AssetId => (ASSET_IDS as readonly string[]).includes(s);
/** Display name; an unknown id is shown as it is. */
export const labelOf = (id: string): string => (isAsset(id) ? ASSETS[id].label : id);
/** The leverage the agent aims for on one asset: its target, never above the tournament cap for that market. */
export const targetFor = (id: AssetId, target: number): number => Math.min(target, ASSETS[id].maxLeverage);

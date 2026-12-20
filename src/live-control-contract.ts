// Shared by the live controller, HTTP API, dashboard and report live --control.
// Absolute times are ISO-8601 strings. Coordinates are pixels in the original JPEG, before CSS scaling.
export const LIVE_WARNING = "The agent uses this same browser. It can see the page and use your signed-in session. Other Project members watching live can see what you type if it appears on screen. The sandbox keeps billing while you take control.";
export const LIVE_KEY = /^(?:[^\p{C}]|Enter|Backspace|Tab|Escape|Arrow(?:Up|Down|Left|Right)|Delete|Home|End|PageUp|PageDown|Shift|Control|Alt|Meta)$/u;
export const LIVE_RENEW_MS = 5000;
export type LiveScope = { tenant: string; project: string; runId: string; sessionId: string };
// frameId = first 16 hex digits of SHA-256(JPEG) + "." + capture sequence, including static stills.
export type LiveFrame = {
  sessionId: string; generation: number; pageEpoch: number; frameId: string;
  viewport: { width: number; height: number };
  contentRect: { x: number; y: number; width: number; height: number };
};
export type LiveEvent =
  | { type: "pointer"; action: "move" | "down" | "up"; x: number; y: number; button?: "left" | "middle" | "right" }
  | { type: "wheel"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "key"; action: "down" | "up"; key: string; code?: string; modifiers?: number }
  | { type: "text"; text: string }
  | { type: "navigate"; url: string };
type Binding = { sessionId: string; generation: number; clientId: string; epoch: number };
export type LiveControl = Binding & ({ action: "take"; acknowledged: true } | { action: "renew"; controlId: string } | { action: "release"; controlId: string; mode?: "handback" | "discard" });
export type LiveInput = Binding & { controlId: string; pageEpoch: number; frameId: string; firstSeq: number; events: LiveEvent[] };
export type LiveStatus = {
  sessionId: string; generation: number; epoch: number; state: "idle" | "busy" | "claiming" | "held" | "releasing" | "closed";
  mine: boolean; controlId?: string; lastAck?: number; nextSeq?: number; outcome?: "pending" | "applied" | "outcome_unknown";
  expiresAt?: string; deadlineAt?: string; remainingSec: number; creditsPerSec: number; maxAdditionalCredits: number;
  warning: string; renewMs: number;
};
export type LiveReason = "busy" | "stale" | "expired" | "gap" | "not_holder" | "outcome_unknown" | "disabled";
export type LiveControlResponse = { control: LiveStatus } | { sessions: LiveStatus[] };
export type LiveInputResponse = { input: { batchId: string; accepted: number; status: "queued" } };
export type LiveControlEvent = Pick<LiveStatus, "sessionId" | "generation" | "epoch" | "state" | "lastAck" | "nextSeq" | "outcome" | "expiresAt" | "deadlineAt"> & { agent: string };
export type ControllerReply = Pick<LiveStatus, "sessionId" | "generation" | "epoch" | "state" | "expiresAt" | "deadlineAt"> & {
  resync?: true;
  batch?: { batchId: string; firstSeq: number; count: number; frameId: string; pageEpoch: number; expiresAt: string; ciphertext: string };
};

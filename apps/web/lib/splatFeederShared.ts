// User intent: the shape of "passive splatting also takes this PC's runs", shared by the server feeder and the
// Eval Lab switch (client-safe: no node imports).
export type SplatFeedRunner = {
  runner_id: string;
  enabled: boolean;
  /** off | sending | waiting (passive splatting off or unreachable there) | done (nothing left to send) */
  state: "off" | "sending" | "waiting" | "done";
  /** This PC's runs that could still be sent. */
  left: number;
  /** Runs sent since this server started. */
  sent: number;
  sending: string | null;
  /** Why nothing is being sent, or the last failure. */
  note: string | null;
};

export type SplatFeedStatus = { runners: SplatFeedRunner[]; left: number };

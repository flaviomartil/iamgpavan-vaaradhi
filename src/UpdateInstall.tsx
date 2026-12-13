import { Channel } from "@tauri-apps/api/core";
import { Download, Loader2 } from "lucide-react";
import { useState } from "react";
import { api, asApiError, type DownloadProgress, type Downloaded } from "./api";

const mb = (b: number) => `${(b / (1 << 20)).toFixed(1)} MB`;

/**
 * "Download and install": fetch this platform's installer for `version`, check it
 * against the release's SHA256SUMS and open it. The user clicks through the installer.
 */
export function UpdateInstall({ version }: { version: string }) {
  const [state, setState] = useState<{ kind: "idle" } | { kind: "running"; p: DownloadProgress } | { kind: "done"; r: Downloaded } | { kind: "error"; message: string }>({ kind: "idle" });
  const start = async () => {
    setState({ kind: "running", p: { bytes: 0, total: 0 } });
    const channel = new Channel<DownloadProgress>();
    channel.onmessage = (p) => setState({ kind: "running", p });
    try {
      setState({ kind: "done", r: await api.downloadUpdate(version, channel) });
    } catch (e) {
      setState({ kind: "error", message: asApiError(e).message });
    }
  };
  if (state.kind === "running")
    return (
      <span className="update-install" role="status">
        <Loader2 size={12} className="spin" /> Downloading{state.p.total ? ` ${mb(state.p.bytes)} of ${mb(state.p.total)}` : "…"}
      </span>
    );
  if (state.kind === "done")
    return (
      <span className="update-install" role="status" title={state.r.path}>
        {state.r.opened ? "Verified and opened the installer. Quit Vaaradhi before installing." : `Verified and saved to ${state.r.path}.`}
      </span>
    );
  return (
    <>
      {state.kind === "error" && (
        <span className="update-install err" role="status" title={state.message}>
          {state.message}
        </span>
      )}
      <button className="btn primary sm" onClick={() => void start()} title="Download the installer from the GitHub release, check its SHA-256 and open it">
        <Download size={12} /> {state.kind === "error" ? "Try again" : "Download and install"}
      </button>
    </>
  );
}

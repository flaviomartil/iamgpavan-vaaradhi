// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
const channels: { onmessage?: (e: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  Channel: class {
    onmessage?: (e: unknown) => void;
    constructor() {
      channels.push(this);
    }
  },
}));

import { UpdateBanner } from "../UpdateBanner";
import { About } from "../About";
import { dueForCheck, loadUpdatePrefs, saveUpdatePrefs } from "../updates";

const release = { version: "0.1.0-beta.7", url: "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.7", upgradeCommand: "brew upgrade --cask vaaradhi" };
const calls = (cmd: string) => invoke.mock.calls.filter((c) => c[0] === cmd).length;

beforeEach(() => {
  cleanup();
  localStorage.clear();
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string) => (cmd === "check_update" ? { current: "0.1.0-beta.6", available: release } : cmd === "app_version" ? "0.1.0-beta.6" : undefined));
});

describe("update checks", () => {
  it("asks once and makes no network call until the user says yes", async () => {
    const v = render(<UpdateBanner />);
    expect(v.getByRole("region", { name: "Update checks" })).toBeTruthy();
    expect(calls("check_update")).toBe(0);
    await act(async () => fireEvent.click(v.getByRole("button", { name: "No" })));
    expect(loadUpdatePrefs().enabled).toBe(false);
    expect(calls("check_update")).toBe(0);
    cleanup();
    // Next launch: not asked again, still no call.
    const again = render(<UpdateBanner />);
    await act(async () => {});
    expect(again.queryByRole("region")).toBeNull();
    expect(calls("check_update")).toBe(0);
  });

  it("after yes, checks and shows a newer release; Later hides that version", async () => {
    const v = render(<UpdateBanner />);
    await act(async () => fireEvent.click(v.getByRole("button", { name: "Yes, check" })));
    await vi.waitFor(() => expect(v.getByRole("region", { name: "Update available" }).textContent).toContain("0.1.0-beta.7"));
    expect(v.getByText("brew upgrade --cask vaaradhi")).toBeTruthy();
    fireEvent.click(v.getByRole("button", { name: "Release notes" }));
    expect(invoke).toHaveBeenCalledWith("open_release", { url: release.url });
    fireEvent.click(v.getByRole("button", { name: "Later" }));
    expect(v.queryByRole("region")).toBeNull();
    expect(loadUpdatePrefs().dismissed).toBe("0.1.0-beta.7");
    // Checked today: the next launch doesn't call again.
    cleanup();
    render(<UpdateBanner />);
    await act(async () => {});
    expect(calls("check_update")).toBe(1);
  });

  it("checks at most once a day, only when turned on", () => {
    const now = 10 * 86_400_000;
    expect(dueForCheck({ enabled: null, lastCheck: 0, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: false, lastCheck: 0, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: true, lastCheck: now - 1000, dismissed: null }, now)).toBe(false);
    expect(dueForCheck({ enabled: true, lastCheck: now - 86_400_000, dismissed: null }, now)).toBe(true);
  });

  it("About shows the version, changes the choice, and checks on demand", async () => {
    saveUpdatePrefs({ enabled: false, lastCheck: 0, dismissed: null });
    const v = render(<About onClose={() => {}} />);
    await vi.waitFor(() => expect(v.getByRole("heading").textContent).toBe("Vaaradhi 0.1.0-beta.6"));
    fireEvent.click(v.getByRole("checkbox"));
    expect(loadUpdatePrefs().enabled).toBe(true);
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Check now/ })));
    expect(v.getByRole("status").textContent).toContain("0.1.0-beta.7 is available");
  });
});

describe("download and install", () => {
  const downloadable = { ...release, canDownload: true };
  const mount = async () => {
    saveUpdatePrefs({ enabled: true, lastCheck: 0, dismissed: null });
    let v!: ReturnType<typeof render>;
    await act(async () => {
      v = render(<UpdateBanner />);
    });
    return v;
  };

  it("downloads on click with progress, then says the installer opened", async () => {
    let finish!: (v: unknown) => void;
    invoke.mockImplementation((cmd: string) =>
      cmd === "check_update" ? Promise.resolve({ current: "0.1.0-beta.6", available: downloadable }) : cmd === "download_update" ? new Promise((r) => (finish = r)) : Promise.resolve(undefined),
    );
    const v = await mount();
    // A download install shows no package-manager command.
    expect(v.container.querySelector(".update-banner code")).toBeNull();
    expect(calls("download_update")).toBe(0);
    fireEvent.click(v.getByRole("button", { name: /Download and install/ }));
    expect(invoke.mock.calls.find((c) => c[0] === "download_update")![1]).toMatchObject({ version: "0.1.0-beta.7" });
    act(() => channels[channels.length - 1].onmessage?.({ bytes: 5 << 20, total: 20 << 20 }));
    expect(v.getByRole("status").textContent).toContain("5.0 MB of 20.0 MB");
    await act(async () => finish({ path: "/Users/me/Downloads/Vaaradhi_0.1.0-beta.7_universal.dmg", opened: true }));
    expect(v.getByRole("status").textContent).toContain("Verified and opened the installer");
  });

  it("shows a failed check and offers to try again", async () => {
    invoke.mockImplementation((cmd: string) =>
      cmd === "check_update"
        ? Promise.resolve({ current: "0.1.0-beta.6", available: downloadable })
        : cmd === "download_update"
          ? Promise.reject({ code: "connection", message: "the download does not match the release checksum; it was deleted" })
          : Promise.resolve(undefined),
    );
    const v = await mount();
    await act(async () => fireEvent.click(v.getByRole("button", { name: /Download and install/ })));
    expect(v.getByRole("status").textContent).toContain("does not match the release checksum");
    expect(v.getByRole("button", { name: /Try again/ })).toBeTruthy();
  });

  it("package-manager installs keep the command and get no download button", async () => {
    const v = await mount();
    expect(v.container.querySelector(".update-banner code")?.textContent).toBe("brew upgrade --cask vaaradhi");
    expect(v.queryByRole("button", { name: /Download and install/ })).toBeNull();
  });
});

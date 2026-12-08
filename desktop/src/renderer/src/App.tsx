import { ReactNode, createContext, useContext, useEffect, useState } from "react";
import type { AppInfoDto, BoxAction, SettingsDto } from "../../shared/types";
import { api } from "./api";
import { ErrorBox } from "./ui";
import { FirstRun } from "./screens/FirstRun";
import { Boxes, ImportBox } from "./screens/Boxes";
import { BoxDetail } from "./screens/BoxDetail";
import { ActionFlow } from "./screens/ActionFlow";
import { BackupFlow, Receive } from "./screens/BackupFlow";
import { Ledger } from "./screens/Ledger";
import { SettingsScreen } from "./screens/SettingsScreen";

export type Screen =
  | { name: "boxes" }
  | { name: "import" }
  | { name: "box"; boxId: string }
  | { name: "action"; boxId: string; action: BoxAction }
  | { name: "backup"; boxId: string }
  | { name: "receive" }
  | { name: "ledger" }
  | { name: "settings" };

interface Ctx {
  go: (screen: Screen) => void;
  settings: SettingsDto | null;
  reloadSettings: () => void;
  refreshBoxes: () => void;
  boxesTick: number;
}

const Nav = createContext<Ctx>({ go: () => {}, settings: null, reloadSettings: () => {}, refreshBoxes: () => {}, boxesTick: 0 });
export const useNav = (): Ctx => useContext(Nav);

export function App() {
  const [info, setInfo] = useState<AppInfoDto | null>(null);
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [fatal, setFatal] = useState<unknown>(null);
  const [screen, setScreen] = useState<Screen>({ name: "boxes" });
  const [boxesTick, setBoxesTick] = useState(0);

  const loadSettings = () => api.invoke("settings", undefined).then(setSettings, setFatal);
  useEffect(() => {
    api.invoke("info", undefined).then(setInfo, setFatal);
    loadSettings();
  }, []);

  if (fatal) return <div className="center"><ErrorBox error={fatal} /></div>;
  if (!settings || !info) return <div className="center muted">Opening the wallet…</div>;

  const nav = info.collection.kind === "fixture" ? "Fixture collection (network 0): these are not real, saleable Boxes." : `Collection ${info.collection.collectionId.slice(0, 8)}…`;
  const tabs: [string, Screen][] = [["Boxes", { name: "boxes" }], ["Receive", { name: "receive" }], ["Ledger", { name: "ledger" }], ["Settings", { name: "settings" }]];
  const active = (s: Screen) => (s.name === "boxes" ? screen.name === "boxes" || screen.name === "box" || screen.name === "action" || screen.name === "backup" || screen.name === "import" : screen.name === s.name);

  return (
    <Nav.Provider value={{ go: setScreen, settings, reloadSettings: loadSettings, refreshBoxes: () => setBoxesTick((t) => t + 1), boxesTick }}>
      <div className={`app ${!settings.firstRunAcknowledgedAt || screen.name === "boxes" || screen.name === "box" ? "collection-shell" : ""}`}>
        <div className="topbar">
          <span className="brand">Dogfood BoxSV Wallet</span>
          <nav aria-label="Wallet" hidden={!settings.firstRunAcknowledgedAt}>
            {tabs.map(([label, s]) => (
              <button key={s.name} className={active(s) ? "active" : ""} onClick={() => setScreen(s)}>
                {label}
              </button>
            ))}
          </nav>
          <span className="grow" />
          {settings.allowBroadcast ? (
            <span className="badge warn">broadcast to BSV testnet: switched ON by you</span>
          ) : (
            <span className="badge info">signs only · never broadcasts</span>
          )}
        </div>
        <div className="banner">
          {nav} Keys are yours alone: created on this device, no server, no account. Data directory: this device only.
        </div>
        <div className="content">
          {!settings.firstRunAcknowledgedAt ? (
            <FirstRun />
          ) : screen.name === "boxes" ? (
            <Boxes />
          ) : screen.name === "import" ? (
            <ImportBox />
          ) : screen.name === "box" ? (
            <BoxDetail boxId={screen.boxId} />
          ) : screen.name === "action" ? (
            <ActionFlow key={`${screen.boxId}-${screen.action}`} boxId={screen.boxId} action={screen.action} />
          ) : screen.name === "backup" ? (
            <BackupFlow boxId={screen.boxId} />
          ) : screen.name === "receive" ? (
            <Receive />
          ) : screen.name === "settings" ? (
            <SettingsScreen />
          ) : (
            <Ledger />
          )}
        </div>
      </div>
    </Nav.Provider>
  );
}

export function Back({ to, label = "Back" }: { to: Screen; label?: string }) {
  const { go } = useNav();
  return (
    <button className="link" onClick={() => go(to)}>
      ← {label}
    </button>
  );
}

export function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <h1>{children}</h1>
      {sub ? <div className="muted small">{sub}</div> : null}
    </div>
  );
}
